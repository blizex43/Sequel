--!nocheck
-- Sequel's test suite, written in plain Luau against the built model. Runs in Lune (`npm test`) or in Studio.
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local SequelModule = require(ReplicatedStorage:WaitForChild("Sequel"))

local Sequel = SequelModule.Sequel
local MemoryAdapter = SequelModule.MemoryAdapter
local TableFormatter = SequelModule.TableFormatter
local raw = SequelModule.raw

local summary = { passed = 0, failed = 0 }

local function describeValue(value)
	if type(value) == "string" then
		return string.format("%q", value)
	end
	return tostring(value)
end

local function test(name, callback)
	local ok, err = pcall(callback)
	if ok then
		summary.passed += 1
	else
		summary.failed += 1
		print(string.format("FAIL  %s\n      %s", name, tostring(err)))
	end
end

local function equal(actual, expected, label)
	if actual ~= expected then
		error(string.format("%s: expected %s, got %s", label or "value", describeValue(expected), describeValue(actual)), 2)
	end
end

local function throws(callback, code)
	local ok, err = pcall(callback)
	if ok then
		error("expected an error containing " .. code, 2)
	end
	if not string.find(tostring(err), code, 1, true) then
		error(string.format("expected an error containing %s, got %s", code, tostring(err)), 2)
	end
end

local function newDb(options)
	options = options or {}
	options.adapter = options.adapter or MemoryAdapter.new()
	return Sequel.new(options)
end

local function seed(db)
	db:exec([[
		CREATE TABLE players (
			id INT AUTO_INCREMENT PRIMARY KEY,
			name VARCHAR(20) NOT NULL,
			team VARCHAR(10),
			coins INT DEFAULT 0,
			level INT DEFAULT 1
		);
		INSERT INTO players (name, team, coins, level) VALUES
			('Alice', 'red', 250, 5),
			('Bob', 'blue', 100, 3),
			('Cara', 'red', 400, 7),
			('Dan', 'blue', 50, 1),
			('Eve', NULL, 300, 4);
	]]):expect()
end

test("create, insert and select", function()
	local db = newDb()
	local created = db:query("CREATE TABLE users (id INT AUTO_INCREMENT PRIMARY KEY, name TEXT)"):expect()
	equal(created.kind, "CREATE_TABLE", "kind")
	local inserted = db:query("INSERT INTO users (name) VALUES ('a'), ('b'), ('c')"):expect()
	equal(inserted.affectedRows, 3, "affectedRows")
	equal(inserted.insertId, 1, "insertId")
	local result = db:query("SELECT * FROM users ORDER BY id"):expect()
	equal(#result.rows, 3, "row count")
	equal(result.rows[3].name, "c", "third name")
	equal(result.rows[3].id, 3, "third id")
	equal(table.concat(result.columns, ","), "id,name", "columns")
end)

test("parameters: positional, named, and a single value", function()
	local db = newDb()
	seed(db)
	equal(db:query("SELECT name FROM players WHERE coins > ? AND team = ? ORDER BY name", { 200, "red" }):expect().rows[1].name, "Alice", "positional")
	equal(db:query("SELECT name FROM players WHERE name = :name", { name = "Bob" }):expect().rows[1].name, "Bob", "named")
	equal(db:first("SELECT name FROM players WHERE id = ?", 3):expect().name, "Cara", "single value")
	throws(function()
		db:query("SELECT * FROM players WHERE name = :missing", { other = 1 }):expect()
	end, "ER_PARAMETER_MISSING")
end)

test("ORDER BY, LIMIT and OFFSET", function()
	local db = newDb()
	seed(db)
	local rows = db:rows("SELECT name FROM players ORDER BY coins DESC LIMIT 2"):expect()
	equal(rows[1].name, "Cara", "first")
	equal(rows[2].name, "Eve", "second")
	rows = db:rows("SELECT name FROM players ORDER BY coins DESC LIMIT 1, 2"):expect()
	equal(rows[1].name, "Eve", "LIMIT offset, count")
	rows = db:rows("SELECT name FROM players ORDER BY team, name LIMIT 2 OFFSET 0"):expect()
	equal(rows[1].name, "Eve", "NULL sorts first")
	rows = db:rows("SELECT name, coins FROM players ORDER BY 2 LIMIT 1"):expect()
	equal(rows[1].name, "Dan", "ORDER BY column number")
end)

test("aggregates, GROUP BY and HAVING", function()
	local db = newDb()
	seed(db)
	local totals = db:first("SELECT COUNT(*) AS n, SUM(coins) AS total, AVG(level) AS avgLevel, MIN(coins), MAX(name) FROM players"):expect()
	equal(totals.n, 5, "COUNT")
	equal(totals.total, 1100, "SUM")
	equal(totals.avgLevel, 4, "AVG")
	equal(totals["MIN(coins)"], 50, "MIN column name")
	equal(totals["MAX(name)"], "Eve", "MAX")
	local groups = db:rows("SELECT team, COUNT(*) AS players, SUM(coins) AS coins FROM players WHERE team IS NOT NULL GROUP BY team ORDER BY coins DESC"):expect()
	equal(#groups, 2, "group count")
	equal(groups[1].team, "red", "top team")
	equal(groups[1].coins, 650, "red coins")
	local having = db:rows("SELECT team FROM players GROUP BY team HAVING COUNT(*) > 1 ORDER BY team"):expect()
	equal(#having, 2, "HAVING")
	equal(db:first("SELECT COUNT(DISTINCT team) AS teams FROM players"):expect().teams, 2, "COUNT DISTINCT")
	equal(db:first("SELECT COUNT(*) AS n FROM players WHERE coins > 9999"):expect().n, 0, "COUNT of nothing")
end)

test("LIKE, IN, BETWEEN, IS NULL and NOT", function()
	local db = newDb()
	seed(db)
	equal(#db:rows("SELECT * FROM players WHERE name LIKE 'a%'"):expect(), 1, "LIKE ignores case")
	equal(#db:rows("SELECT * FROM players WHERE name LIKE '_a%'"):expect(), 2, "LIKE _")
	equal(#db:rows("SELECT * FROM players WHERE id IN (1, 3, 99)"):expect(), 2, "IN")
	equal(#db:rows("SELECT * FROM players WHERE id NOT IN (1, 3)"):expect(), 3, "NOT IN")
	equal(#db:rows("SELECT * FROM players WHERE coins BETWEEN 100 AND 300"):expect(), 3, "BETWEEN")
	equal(#db:rows("SELECT * FROM players WHERE team IS NULL"):expect(), 1, "IS NULL")
	equal(#db:rows("SELECT * FROM players WHERE NOT (team = 'red' OR team = 'blue')"):expect(), 0, "NOT with NULL stays unknown")
	equal(#db:rows("SELECT * FROM players WHERE coins >= 100 AND (level < 4 OR name = 'Cara')"):expect(), 2, "AND/OR precedence")
end)

test("expressions and functions", function()
	local db = newDb()
	local row = db:first([[SELECT 1 + 2 * 3 AS a, (1 + 2) * 3 AS b, 7 % 3 AS c, 10 / 4 AS d, 1 / 0 AS e,
		UPPER('abc') AS f, CONCAT('a', 1, true) AS g, ROUND(2.5) AS h, COALESCE(NULL, 'x') AS i,
		LENGTH('hello') AS j, IF(1 > 2, 'yes', 'no') AS k, SUBSTRING('roblox', 2, 3) AS l]]):expect()
	equal(row.a, 7, "precedence")
	equal(row.b, 9, "parentheses")
	equal(row.c, 1, "modulo")
	equal(row.d, 2.5, "division")
	equal(row.e, nil, "divide by zero is NULL")
	equal(row.f, "ABC", "UPPER")
	equal(row.g, "a1true", "CONCAT")
	equal(row.h, 3, "ROUND half away from zero")
	equal(row.i, "x", "COALESCE")
	equal(row.j, 5, "LENGTH")
	equal(row.k, "no", "IF")
	equal(row.l, "obl", "SUBSTRING")
end)

test("UPDATE counts matched and changed rows", function()
	local db = newDb()
	seed(db)
	local result = db:query("UPDATE players SET coins = coins + 10 WHERE team = 'red'"):expect()
	equal(result.affectedRows, 2, "changed")
	equal(result.matchedRows, 2, "matched")
	equal(db:first("SELECT coins FROM players WHERE name = 'Alice'"):expect().coins, 260, "new value")
	local same = db:query("UPDATE players SET level = 5 WHERE name = 'Alice'"):expect()
	equal(same.affectedRows, 0, "no change")
	equal(same.matchedRows, 1, "still matched")
	local limited = db:query("UPDATE players SET level = 99 ORDER BY coins DESC LIMIT 1"):expect()
	equal(limited.affectedRows, 1, "LIMIT")
	equal(db:first("SELECT name FROM players WHERE level = 99"):expect().name, "Cara", "ORDER BY in UPDATE")
	throws(function()
		db:query("UPDATE players SET id = 50 WHERE id = 1"):expect()
	end, "ER_NOT_SUPPORTED_YET")
end)

test("DELETE with WHERE, ORDER BY and LIMIT", function()
	local db = newDb()
	seed(db)
	equal(db:query("DELETE FROM players WHERE coins < 100"):expect().affectedRows, 1, "WHERE")
	equal(db:query("DELETE FROM players ORDER BY coins DESC LIMIT 2"):expect().affectedRows, 2, "LIMIT")
	local left = db:rows("SELECT name FROM players ORDER BY name"):expect()
	equal(#left, 2, "remaining")
	equal(left[1].name, "Alice", "kept Alice")
	equal(db:query("DELETE FROM players"):expect().affectedRows, 2, "everything")
end)

test("duplicate keys, upserts and INSERT IGNORE", function()
	local db = newDb()
	db:query("CREATE TABLE stats (userId INT PRIMARY KEY, wins INT DEFAULT 0)"):expect()
	db:query("INSERT INTO stats (userId, wins) VALUES (1, 1)"):expect()
	throws(function()
		db:query("INSERT INTO stats (userId, wins) VALUES (1, 5)"):expect()
	end, "ER_DUP_ENTRY")
	local upsert = db:query("INSERT INTO stats (userId, wins) VALUES (1, 1) ON DUPLICATE KEY UPDATE wins = wins + VALUES(wins)"):expect()
	equal(upsert.affectedRows, 2, "upsert counts 2")
	equal(db:first("SELECT wins FROM stats WHERE userId = 1"):expect().wins, 2, "upserted value")
	local ignored = db:query("INSERT IGNORE INTO stats (userId) VALUES (1), (2)"):expect()
	equal(ignored.affectedRows, 1, "IGNORE skips the duplicate")
	db:query("INSERT INTO stats SET userId = 3, wins = 9"):expect()
	equal(db:first("SELECT wins FROM stats WHERE userId = 3"):expect().wins, 9, "INSERT ... SET")
end)

test("constraints and errors", function()
	local db = newDb()
	db:query("CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(5) NOT NULL, email VARCHAR(50) UNIQUE)"):expect()
	throws(function()
		db:query("INSERT INTO t (id) VALUES (1)"):expect()
	end, "ER_BAD_NULL_ERROR")
	throws(function()
		db:query("INSERT INTO t (id, name) VALUES (1, 'toolong')"):expect()
	end, "ER_DATA_TOO_LONG")
	throws(function()
		db:query("SELECT nope FROM t"):expect()
	end, "ER_BAD_FIELD_ERROR")
	throws(function()
		db:query("SELECT * FROM missing"):expect()
	end, "ER_NO_SUCH_TABLE")
	throws(function()
		db:query("CREATE TABLE t (id INT)"):expect()
	end, "ER_TABLE_EXISTS_ERROR")
	throws(function()
		db:query("SELEC * FROM t"):expect()
	end, "ER_PARSE_ERROR")
	throws(function()
		db:query("INSERT INTO t (id, name) VALUES (1)"):expect()
	end, "ER_WRONG_VALUE_COUNT_ON_ROW")
	db:query("INSERT INTO t (id, name, email) VALUES (1, 'a', 'x@y.z')"):expect()
	throws(function()
		db:query("INSERT INTO t (id, name, email) VALUES (2, 'b', 'x@y.z')"):expect()
	end, "ER_DUP_ENTRY")
	local ok, err = pcall(function()
		db:query("SELECT * FROM missing"):expect()
	end)
	equal(ok, false, "pcall fails")
	equal(Sequel.isError(err, "ER_NO_SUCH_TABLE"), true, "Sequel.isError with code")
end)

test("non-strict mode converts and warns", function()
	local db = newDb({ strict = false })
	db:query("CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(3), n INT)"):expect()
	local result = db:query("INSERT INTO t VALUES (1, 'abcdef', 'x')"):expect()
	equal(#result.warnings, 2, "warnings")
	local row = db:first("SELECT * FROM t"):expect()
	equal(row.name, "abc", "truncated")
	equal(row.n, 0, "bad integer becomes 0")
end)

test("Roblox types round trip", function()
	local db = newDb()
	db:query("CREATE TABLE spawns (id INT PRIMARY KEY, position VECTOR3, flat VECTOR2, color COLOR3, frame CFRAME, data JSON)"):expect()
	db:query("INSERT INTO spawns VALUES (?, ?, ?, ?, ?, ?)", {
		1,
		Vector3.new(1, 2, 3),
		Vector2.new(4, 5),
		Color3.new(1, 0, 0.5),
		CFrame.new(1, 2, 3),
		{ tags = { "a", "b" }, nested = { at = Vector3.new(7, 8, 9) } },
	}):expect()
	db:query("INSERT INTO spawns (id, position, color) VALUES (2, VECTOR3(0, 10, 0), COLOR3RGB(255, 0, 0))"):expect()
	local row = db:first("SELECT * FROM spawns WHERE id = 1"):expect()
	equal(typeof(row.position), "Vector3", "Vector3 type")
	equal(row.position, Vector3.new(1, 2, 3), "Vector3 value")
	equal(row.flat, Vector2.new(4, 5), "Vector2")
	equal(row.color, Color3.new(1, 0, 0.5), "Color3")
	equal(row.frame.Position, Vector3.new(1, 2, 3), "CFrame")
	equal(row.data.tags[2], "b", "JSON array")
	equal(row.data.nested.at, Vector3.new(7, 8, 9), "Roblox type inside JSON")
	equal(db:first("SELECT MAGNITUDE(position) AS m FROM spawns WHERE id = 2"):expect().m, 10, "MAGNITUDE")
	equal(db:first("SELECT color FROM spawns WHERE id = 2"):expect().color, Color3.fromRGB(255, 0, 0), "COLOR3RGB")
	db:query("INSERT INTO spawns (id, position) VALUES (3, ?)", { { X = 1, Y = 1, Z = 1 } }):expect()
	equal(db:first("SELECT position FROM spawns WHERE id = 3"):expect().position, Vector3.one, "plain table into VECTOR3")
end)

test("BEGIN, COMMIT and ROLLBACK", function()
	local db = newDb()
	db:query("CREATE TABLE t (id INT PRIMARY KEY, v INT)"):expect()
	db:exec("BEGIN; INSERT INTO t VALUES (1, 1); INSERT INTO t VALUES (2, 2);"):expect()
	equal(#db:rows("SELECT * FROM t"):expect(), 2, "transaction sees its own writes")
	db:query("ROLLBACK"):expect()
	equal(#db:rows("SELECT * FROM t"):expect(), 0, "rolled back")
	db:exec("START TRANSACTION; INSERT INTO t VALUES (1, 1); UPDATE t SET v = 5 WHERE id = 1; COMMIT;"):expect()
	equal(db:first("SELECT v FROM t WHERE id = 1"):expect().v, 5, "committed")
end)

test("db:transaction commits, and rolls back on error", function()
	local adapter = MemoryAdapter.new()
	local db = newDb({ adapter = adapter })
	local other = newDb({ adapter = adapter })
	db:query("CREATE TABLE bank (id INT PRIMARY KEY, balance INT)"):expect()
	db:query("INSERT INTO bank VALUES (1, 100), (2, 0)"):expect()
	db:transaction(function(trx)
		trx:query("UPDATE bank SET balance = balance - 30 WHERE id = 1"):expect()
		equal(other:first("SELECT balance FROM bank WHERE id = 1"):expect().balance, 100, "not visible before commit")
		trx:query("UPDATE bank SET balance = balance + 30 WHERE id = 2"):expect()
	end):expect()
	equal(other:first("SELECT balance FROM bank WHERE id = 2"):expect().balance, 30, "visible after commit")
	local ok = pcall(function()
		db:transaction(function(trx)
			trx:query("UPDATE bank SET balance = 0 WHERE id = 1"):expect()
			error("cancel")
		end):expect()
	end)
	equal(ok, false, "error passes through")
	equal(db:first("SELECT balance FROM bank WHERE id = 1"):expect().balance, 70, "rolled back")
end)

test("ALTER TABLE", function()
	local db = newDb()
	seed(db)
	db:query("ALTER TABLE players ADD COLUMN gems INT NOT NULL DEFAULT 5, ADD title TEXT"):expect()
	local row = db:first("SELECT gems, title FROM players WHERE id = 1"):expect()
	equal(row.gems, 5, "existing rows read the default")
	equal(row.title, nil, "nullable column is NULL")
	db:query("ALTER TABLE players RENAME COLUMN coins TO gold"):expect()
	equal(db:first("SELECT gold FROM players WHERE id = 1"):expect().gold, 250, "renamed column keeps data")
	db:query("ALTER TABLE players DROP COLUMN level"):expect()
	throws(function()
		db:query("SELECT level FROM players"):expect()
	end, "ER_BAD_FIELD_ERROR")
	db:query("ALTER TABLE players MODIFY name VARCHAR(3) NOT NULL"):expect()
	throws(function()
		db:query("INSERT INTO players (name) VALUES ('toolong')"):expect()
	end, "ER_DATA_TOO_LONG")
	db:query("ALTER TABLE players RENAME TO people"):expect()
	equal(#db:rows("SELECT * FROM people"):expect(), 5, "renamed table keeps rows")
	throws(function()
		db:query("SELECT * FROM players"):expect()
	end, "ER_NO_SUCH_TABLE")
	throws(function()
		db:query("ALTER TABLE people DROP COLUMN id"):expect()
	end, "ER_CANT_DROP_FIELD_OR_KEY")
end)

test("SHOW TABLES, DESCRIBE and SHOW CREATE TABLE", function()
	local db = newDb({ name = "game" })
	seed(db)
	db:query("CREATE TABLE zones (name TEXT)"):expect()
	local tables = db:query("SHOW TABLES"):expect()
	equal(tables.columns[1], "Tables_in_game", "column name")
	equal(tables.rows[1].Tables_in_game, "players", "sorted")
	equal(#db:rows("SHOW TABLES LIKE 'z%'"):expect(), 1, "LIKE")
	local described = db:rows("DESCRIBE players"):expect()
	equal(described[1].Key, "PRI", "PRI")
	equal(described[1].Extra, "auto_increment", "auto_increment")
	equal(described[4].Default, "0", "Default")
	equal(#db:rows("DESCRIBE zones"):expect(), 1, "hidden row id isn't listed")
	local create = db:first("SHOW CREATE TABLE players"):expect()["Create Table"]
	equal(string.find(create, "name VARCHAR(20) NOT NULL", 1, true) ~= nil, true, "SHOW CREATE TABLE")
end)

test("tables without a primary key get a hidden one", function()
	local db = newDb()
	db:query("CREATE TABLE log (message TEXT)"):expect()
	db:query("INSERT INTO log VALUES ('a'), ('a')"):expect()
	local result = db:query("SELECT * FROM log"):expect()
	equal(#result.rows, 2, "duplicates allowed")
	equal(#result.columns, 1, "row id hidden from *")
	equal(result.rows[1].__rowid, nil, "row id not returned")
end)

test("names ignore case", function()
	local db = newDb()
	seed(db)
	equal(db:first("select NAME from PLAYERS where Coins = 400"):expect().name, "Cara", "case-insensitive")
end)

test("formatter prints MySQL-style tables", function()
	local db = newDb()
	seed(db)
	local result = db:query("SELECT id, name, coins FROM players WHERE id <= 2 ORDER BY id"):expect()
	result.elapsed = 0
	local expected = table.concat({
		"+----+-------+-------+",
		"| id | name  | coins |",
		"+----+-------+-------+",
		"|  1 | Alice |   250 |",
		"|  2 | Bob   |   100 |",
		"+----+-------+-------+",
		"2 rows in set (0.00 sec)",
	}, "\n")
	equal(Sequel.formatResult(result), expected, "mysql style")
	local vertical = Sequel.formatResult(result, "\\G")
	equal(string.find(vertical, "*************************** 1. row ***************************", 1, true) ~= nil, true, "vertical")
	equal(string.find(vertical, "name: Alice", 1, true) ~= nil, true, "vertical label")
	local markdown = Sequel.formatResult(result, { style = "MARKDOWN", footer = false })
	equal(string.sub(markdown, 1, 21), "| id  | name  | coins", "markdown")
	local empty = db:query("SELECT * FROM players WHERE id = 99"):expect()
	empty.elapsed = 0
	equal(Sequel.formatResult(empty), "Empty set (0.00 sec)", "empty set")
	local update = db:query("UPDATE players SET coins = 1 WHERE id = 1"):expect()
	update.elapsed = 0
	equal(Sequel.formatResult(update), "Query OK, 1 row affected\nRows matched: 1  Changed: 1  Warnings: 0 (0.00 sec)", "update summary")
	local built = TableFormatter.new():setColumns({ "k", "v" }):addRow({ k = "a" }):setStyle("compact"):showFooter(false):build()
	equal(built, "k  v   \na  NULL", "builder with NULL")
	equal(type(db:format("SELECT * FROM players"):expect()), "string", "db:format runs SQL")
end)

test("query builder", function()
	local db = newDb()
	seed(db)
	local players = db:table("players")
	local rich = players:where("coins", ">=", 250):orderBy("coins", "desc"):limit(2):run():expect()
	equal(#rich, 2, "where + limit")
	equal(rich[1].name, "Cara", "orderBy desc")
	equal(players:where({ team = "blue", level = 3 }):first():expect().name, "Bob", "where table")
	equal(#players:where("team", "red"):orWhere("coins", "<", 60):run():expect(), 3, "orWhere")
	equal(#players:where(function(group)
		group:where("team", "red"):orWhere("team", "blue")
	end):where("level", ">", 2):run():expect(), 3, "grouped where")
	equal(#players:select("name"):whereIn("id", { 1, 2 }):run():expect(), 2, "whereIn")
	equal(#players:select():whereIn("id", {}):run():expect(), 0, "empty whereIn")
	equal(#players:select():whereNull("team"):run():expect(), 1, "whereNull")
	equal(#players:select():where("team", "~=", "red"):run():expect(), 2, "Luau ~= operator")
	equal(#players:select():where("team", nil):run():expect(), 1, "nil means IS NULL")
	equal(players:count():expect(), 5, "count")
	equal(players:select():where("team", "red"):sum("coins"):expect(), 650, "sum")
	equal(players:select("COUNT(*) AS n"):first():expect().n, 5, "SQL in select")
	local page = players:select("name"):orderBy("id"):page(2, 2):run():expect()
	equal(page[1].name, "Cara", "page")
	equal(
		players:select("name", "coins"):where("coins", ">", 10):orderBy("name"):limit(5):toSQL(),
		"SELECT name, coins FROM players WHERE coins > 10 ORDER BY name LIMIT 5",
		"toSQL"
	)
	equal(players:where("name", "like", "%a%"):toSQL(), "SELECT * FROM players WHERE name LIKE '%a%'", "like toSQL")
end)

test("insert, update and delete builders", function()
	local db = newDb()
	seed(db)
	local players = db:table("players")
	local inserted = players:insert({ name = "Finn", team = "green" }):run():expect()
	equal(inserted.insertId, 6, "insertId")
	equal(players:first({ name = "Finn" }):expect().coins, 0, "default applied")
	players:insert({ { name = "Gus" }, { name = "Hal", coins = 10 } }):run():expect()
	equal(players:count():expect(), 8, "several rows")
	local updated = players:update({ team = "gold" }):where("name", "Gus"):run():expect()
	equal(updated.affectedRows, 1, "update")
	players:update():increment("coins", 5):where("name", "Hal"):run():expect()
	equal(players:first({ name = "Hal" }):expect().coins, 15, "increment")
	players:update({ coins = raw("coins * ?", 2) }):where("name", "Hal"):run():expect()
	equal(players:first({ name = "Hal" }):expect().coins, 30, "raw expression")
	equal(players:delete():where("team", "gold"):run():expect().affectedRows, 1, "delete")
	players:upsert({ id = 1, name = "Alice", coins = 999 }):expect()
	equal(players:first({ id = 1 }):expect().coins, 999, "upsert")
	equal(
		players:insert({ name = "Ivy", coins = 1 }):onDuplicateKeyUpdate({ "coins" }):toSQL(),
		"INSERT INTO players (coins, name) VALUES (1, 'Ivy') ON DUPLICATE KEY UPDATE coins = VALUES(coins)",
		"insert toSQL"
	)
end)

test("schema builder", function()
	local db = newDb()
	db.schema:createTable("pets", function(columns)
		columns:increments("id")
		columns:varchar("name", 16):notNull()
		columns:string("species"):defaultTo("cat")
		columns:vector3("home"):defaultTo(Vector3.new(0, 5, 0))
		columns:boolean("adopted"):defaultTo(false)
	end):ifNotExists():run():expect()
	db:table("pets"):insert({ name = "Mochi" }):run():expect()
	local pet = db:table("pets"):first():expect()
	equal(pet.species, "cat", "string default")
	equal(pet.home, Vector3.new(0, 5, 0), "Vector3 default")
	equal(pet.adopted, false, "boolean default")
	db.schema:alterTable("pets", function(alter)
		alter:int("age"):defaultTo(1)
		alter:renameColumn("species", "kind")
	end):run():expect()
	equal(db:table("pets"):first():expect().kind, "cat", "alter rename")
	equal(db:table("pets"):first():expect().age, 1, "alter add")
	local sqlText = db.schema:createTable("x", function(columns)
		columns:int("id"):primaryKey()
		columns:column("label", "string", 8):unique()
	end):toSQL()
	equal(sqlText, "CREATE TABLE x (\n  id INT PRIMARY KEY,\n  label VARCHAR(8) UNIQUE\n)", "createTable toSQL")
end)

test(".sql modules, comments and several statements", function()
	local db = newDb()
	local results = db:exec(script.Parent["schema.sql"]):expect()
	equal(#results, 2, "two statements")
	equal(#db:rows("SELECT * FROM items"):expect(), 2, "rows inserted")
	equal(db:first("SELECT rarity FROM items WHERE name = 'Shield'"):expect().rarity, "common", "data")
	db:exec("/* block */ INSERT INTO items (name) VALUES ('it''s'); # hash comment\n-- dash comment"):expect()
	equal(db:first("SELECT name FROM items WHERE id = 3"):expect().name, "it's", "escaped quote")
end)

test("dumpSQL restores into another database", function()
	local db = newDb()
	seed(db)
	db:query("CREATE TABLE places (id INT PRIMARY KEY, spot VECTOR3, note TEXT)"):expect()
	db:query("INSERT INTO places VALUES (1, ?, 'line\none')", { Vector3.new(1.5, -2, 3) }):expect()
	local dump = db:dumpSQL():expect()
	local copy = newDb()
	copy:exec(dump):expect()
	equal(#copy:rows("SELECT * FROM players"):expect(), 5, "rows restored")
	local place = copy:first("SELECT * FROM places"):expect()
	equal(place.spot, Vector3.new(1.5, -2, 3), "Vector3 restored")
	equal(place.note, "line\none", "newline restored")
	local nextInsert = copy:query("INSERT INTO players (name) VALUES ('New')"):expect()
	equal(nextInsert.insertId, 6, "AUTO_INCREMENT continues")
	equal(type(db:dump():expect()), "string", "readable dump")
end)

test("servers sharing storage see each other's writes", function()
	local adapter = MemoryAdapter.new()
	local serverA = newDb({ adapter = adapter })
	local serverB = newDb({ adapter = adapter })
	serverA:query("CREATE TABLE counters (name TEXT PRIMARY KEY, value INT DEFAULT 0)"):expect()
	serverA:query("INSERT INTO counters (name) VALUES ('visits')"):expect()
	for _ = 1, 3 do
		serverA:query("UPDATE counters SET value = value + 1 WHERE name = 'visits'"):expect()
		serverB:query("UPDATE counters SET value = value + 1 WHERE name = 'visits'"):expect()
	end
	equal(serverB:first("SELECT value FROM counters"):expect().value, 6, "no lost updates")
	local ids = {}
	for _, db in { serverA, serverB, serverA } do
		db:query("CREATE TABLE IF NOT EXISTS orders (id INT AUTO_INCREMENT PRIMARY KEY, item TEXT)"):expect()
		table.insert(ids, db:query("INSERT INTO orders (item) VALUES ('x')"):expect().insertId)
	end
	equal(table.concat(ids, ","), "1,2,3", "AUTO_INCREMENT shared across servers")
end)

test("shard counts give the same results", function()
	for _, shards in { 1, 3, 16 } do
		local db = newDb({ shards = shards })
		seed(db)
		equal(db:first("SELECT SUM(coins) AS total FROM players"):expect().total, 1100, "sum with " .. shards .. " shards")
		equal(db:first("SELECT name FROM players WHERE id = 4"):expect().name, "Dan", "key lookup with " .. shards .. " shards")
	end
end)

test("migrations run once", function()
	local adapter = MemoryAdapter.new()
	local db = newDb({ adapter = adapter })
	equal(db:migrate("001_items", script.Parent["schema.sql"]):expect(), true, "first run")
	equal(newDb({ adapter = adapter }):migrate("001_items", script.Parent["schema.sql"]):expect(), false, "skipped after")
	equal(#db:rows("SELECT * FROM items"):expect(), 2, "ran once")
end)

test("prepared statements, changed signal and forgiving constructors", function()
	local db = Sequel.new(MemoryAdapter.new())
	seed(db)
	local byId = db:prepare("SELECT name FROM players WHERE id = ?")
	equal(byId:rows(2):expect()[1].name, "Bob", "prepared 1")
	equal(byId:rows({ 5 }):expect()[1].name, "Eve", "prepared 2")
	local fired = {}
	db.changed:Connect(function(tableName, kind)
		table.insert(fired, tableName .. ":" .. kind)
	end)
	db:query("UPDATE players SET coins = 0 WHERE id = 1"):expect()
	db:query("UPDATE players SET coins = 0 WHERE id = 999"):expect()
	equal(table.concat(fired, ","), "players:UPDATE", "changed fires only when rows change")
	throws(function()
		Sequel.new({ adapter = {} })
	end, "ER_INVALID_OPTIONS")
end)

test("CREATE TABLE ... LIKE builds columns from a data template", function()
	local db = newDb()
	db:exec(script.Parent:FindFirstChild("player.sql")):expect()

	local columns = {}
	for _, row in db:rows("DESCRIBE players"):expect() do
		columns[row.Field] = row
	end
	equal(columns.userId.Key, "PRI", "explicit primary key kept")
	equal(columns.coins.Type, "INT", "whole number is INT")
	equal(columns.experience.Type, "NUMBER", "fraction is NUMBER")
	equal(columns.tutorialDone.Type, "BOOLEAN", "boolean")
	equal(columns.nickname.Type, "TEXT", "string")
	equal(columns.spawnPoint.Type, "VECTOR3", "Vector3 keeps its type")
	equal(columns.favoriteColor.Type, "COLOR3", "Color3 keeps its type")
	equal(columns.inventory.Type, "JSON", "table is JSON")
	equal(columns.gems.Type, "NUMBER", "explicit column overrides the template")
	equal(columns.onLoad, nil, "functions are skipped")

	db:query("INSERT INTO players (userId, coins) VALUES (?, ?)", { 101, 250 }):expect()
	local player = db:first("SELECT * FROM players WHERE userId = ?", 101):expect()
	equal(player.coins, 250, "inserted value")
	equal(player.level, 1, "template default")
	equal(player.gems, 5, "overridden column keeps template default")
	equal(player.tutorialDone, false, "boolean default")
	equal(player.spawnPoint, Vector3.new(0, 10, 0), "Vector3 default")
	equal(player.settings.volume, 0.8, "JSON default")
	equal(#player.inventory, 0, "empty JSON array default")

	-- Running the file again changes nothing.
	db:exec(script.Parent:FindFirstChild("player.sql")):expect()
	equal(#db:rows("SELECT * FROM players"):expect(), 1, "IF NOT EXISTS")
end)

test("templates from define, parameters, builders and ADD COLUMNS LIKE", function()
	local db = newDb()
	db:define("stats", { kills = 0, deaths = 0 })
	db:query("CREATE TABLE stats LIKE stats (userId INT PRIMARY KEY)"):expect()
	db:query("INSERT INTO stats (userId) VALUES (1)"):expect()
	equal(db:first("SELECT kills FROM stats"):expect().kills, 0, "define")

	db:query("CREATE TABLE quests LIKE ? (id INT PRIMARY KEY)", { { stage = 1, done = false } }):expect()
	equal(#db:rows("DESCRIBE quests"):expect(), 3, "parameter template")

	db:query("IMPORT * AS data FROM :module", { module = script.Parent:FindFirstChild("player-data") }):expect()
	equal(db:inferColumns("data")[1].name, "defaultData", "IMPORT * uses the whole module")

	db.schema:createTable("pets")
		:like({ name = "", hunger = 100 })
		:columns(function(c)
			c:int("id"):autoIncrement():primaryKey()
		end)
		:run()
		:expect()
	db:query("INSERT INTO pets (name) VALUES ('Rex')"):expect()
	equal(db:first("SELECT hunger FROM pets"):expect().hunger, 100, "builder like()")

	-- New keys in the data get columns; old ones are left alone. Safe to run every start.
	local result = db:query("ALTER TABLE stats ADD COLUMNS LIKE ?", { { kills = 0, deaths = 0, assists = 0 } }):expect()
	equal(result.affectedRows, 1, "only the new key")
	equal(db:first("SELECT assists FROM stats WHERE userId = 1"):expect().assists, 0, "existing row gets the default")
	result = db:query("ALTER TABLE stats ADD COLUMNS LIKE ?", { { kills = 0, assists = 0 } }):expect()
	equal(result.affectedRows, 0, "nothing new")

	throws(function()
		db:query("CREATE TABLE nope LIKE missing (id INT PRIMARY KEY)"):expect()
	end, "ER_WRONG_ARGUMENTS")
end)

test("session locks keep a row to one server", function()
	local adapter = MemoryAdapter.new()
	local options = { adapter = adapter, lockWait = 0, lockRetryInterval = 0.05, lockHeartbeat = 0.1, lockLifetime = 2 }
	local serverA = Sequel.new(options)
	local serverB = Sequel.new(options)
	serverA:exec([[
		CREATE TABLE players (userId BIGINT PRIMARY KEY, coins INT DEFAULT 0) SESSION_LOCK;
		LOCK players KEY 1;
		INSERT INTO players (userId) VALUES (1);
	]]):expect()
	equal(serverA:query("SHOW CREATE TABLE players"):expect().rows[1]["Create Table"]:find("SESSION_LOCK") ~= nil, true, "SHOW CREATE TABLE keeps SESSION_LOCK")

	-- Server B can read, but not write or lock, while A holds the lock.
	equal(serverB:first("SELECT coins FROM players WHERE userId = 1"):expect().coins, 0, "reads are allowed")
	throws(function()
		serverB:query("UPDATE players SET coins = 5 WHERE userId = 1"):expect()
	end, "ER_LOCK_NOT_HELD")
	throws(function()
		serverB:query("LOCK players KEY ? NOWAIT", 1):expect()
	end, "ER_LOCK_WAIT_TIMEOUT")
	local owner = serverB:lockOwner("players", 1):expect()
	equal(owner ~= nil, true, "owner readable")
	equal(serverB:lockOwner("players", "1"):expect(), owner, "string key coerced to the primary key type")

	serverA:query("UPDATE players SET coins = 50 WHERE userId = 1"):expect()
	equal(serverA:query("LOCK players KEY 1"):expect().affectedRows, 0, "locking again is a no-op")
	equal(serverA:heldLocks()[1], "players:1", "heldLocks")

	-- B waits while A finishes and releases.
	task.delay(0.2, function()
		serverA:query("UNLOCK players KEY 1"):expect()
	end)
	equal(serverB:lock("players", 1, 2):expect(), true, "lock acquired after release")
	serverB:query("UPDATE players SET coins = coins + 1 WHERE userId = 1"):expect()
	equal(serverB:first("SELECT coins FROM players WHERE userId = 1"):expect().coins, 51, "B wrote")
	throws(function()
		serverA:query("DELETE FROM players WHERE userId = 1"):expect()
	end, "ER_LOCK_NOT_HELD")

	-- Heartbeats keep the lock alive past its lifetime.
	task.wait(2.5)
	equal(serverB:isLocked("players", 1):expect(), true, "heartbeat refreshed the lock")

	equal(serverB:query("UNLOCK ALL"):expect().affectedRows, 1, "UNLOCK ALL")
	equal(serverB:isLocked("players", 1):expect(), false, "released")

	-- A crashed server's lock expires and can be taken.
	adapter:set("default/l/players/_2", { owner = "dead-server", expires = os.time() - 1, acquiredAt = 0 })
	equal(serverA:lock("players", 2):expect(), true, "expired lock taken")

	-- Tables without SESSION_LOCK don't need locks; it can be turned on later.
	serverA:query("CREATE TABLE free (id INT PRIMARY KEY)"):expect()
	serverB:query("INSERT INTO free VALUES (1)"):expect()
	serverA:query("ALTER TABLE free SESSION_LOCK = ON"):expect()
	serverB:clearCache() -- other servers see schema changes once their schema cache (schemaCacheLifetime) runs out
	throws(function()
		serverB:query("INSERT INTO free VALUES (2)"):expect()
	end, "ER_LOCK_NOT_HELD")
	serverA:unlockAll():expect()
end)

test("buffers in BLOB columns", function()
	for _, supportsBuffers in { true, false } do
		local db = Sequel.new(MemoryAdapter.new({ supportsBuffers = supportsBuffers }))
		db:query("CREATE TABLE plots (id INT PRIMARY KEY, layout BLOB, flags VARBINARY(2) DEFAULT X'00FF', extra JSON)"):expect()

		local layout = buffer.create(6)
		buffer.writeu16(layout, 0, 513)
		buffer.writef32(layout, 2, 1.5)
		db:query("INSERT INTO plots (id, layout, extra) VALUES (1, ?, ?)", { layout, { tag = buffer.fromstring("hi") } }):expect()
		buffer.writeu16(layout, 0, 0) -- changing the original must not change what was saved

		local plot = db:first("SELECT * FROM plots WHERE id = 1"):expect()
		equal(typeof(plot.layout), "buffer", "comes back as a buffer")
		equal(buffer.readu16(plot.layout, 0), 513, "bytes kept")
		equal(buffer.readf32(plot.layout, 2), 1.5, "float kept")
		equal(buffer.tostring(plot.flags), string.char(0, 255), "X'' default")
		equal(buffer.tostring(plot.extra.tag), "hi", "buffer inside JSON")
		buffer.writeu16(plot.layout, 0, 0) -- changing a result must not change stored data
		equal(buffer.readu16(db:first("SELECT layout FROM plots"):expect().layout, 0), 513, "results are copies")

		local info = db:first("SELECT LENGTH(layout) AS size, HEX(flags) AS hex, TO_BASE64(flags) AS b64 FROM plots"):expect()
		equal(info.size, 6, "LENGTH counts bytes")
		equal(info.hex, "00FF", "HEX")
		equal(info.b64, "AP8=", "TO_BASE64")
		equal(#db:rows("SELECT id FROM plots WHERE flags = 0x00FF"):expect(), 1, "0x literal equality")
		equal(#db:rows("SELECT id FROM plots WHERE flags = UNHEX('00ff')"):expect(), 1, "UNHEX")
		equal(#db:rows("SELECT id FROM plots WHERE FROM_BASE64('AP8=') = flags"):expect(), 1, "FROM_BASE64")

		throws(function()
			db:query("UPDATE plots SET flags = X'010203' WHERE id = 1"):expect()
		end, "ER_DATA_TOO_LONG")
		db:query("UPDATE plots SET flags = 'ab' WHERE id = 1"):expect()
		equal(buffer.tostring(db:first("SELECT flags FROM plots"):expect().flags), "ab", "strings become bytes")

		local text = db:format("SELECT id, flags FROM plots"):expect()
		equal(text:find("0x6162", 1, true) ~= nil, true, "formatter shows hex")
		local dump = db:dumpSQL():expect()
		equal(dump:find("X'6162'", 1, true) ~= nil, true, "dumpSQL writes X'' literals")
	end

	local db = newDb()
	db:query("CREATE TABLE saves LIKE ? (id INT PRIMARY KEY)", { { data = buffer.create(4) } }):expect()
	equal(db:rows("DESCRIBE saves"):expect()[2].Type, "BLOB", "template buffer becomes BLOB")
end)

test("storage formats JSON, COMPACT and PACKED", function()
	local function roundTrip(db, format)
		db:query("CREATE TABLE things (id INT PRIMARY KEY, name TEXT, score NUMBER, alive BOOLEAN, at VECTOR3, pose CFRAME, tint COLOR3, data JSON, blob BLOB) SHARDS = 1 STORAGE = " .. format):expect()
		local pose = CFrame.new(1, 2, 3) * CFrame.Angles(0, math.rad(90), 0)
		db:table("things"):insert({
			{ id = 1, name = "", score = -12345678901, alive = false, at = Vector3.new(1.5, -2, 3), pose = pose, tint = Color3.new(1, 0.5, 0), data = { list = { 1, 2, 3 }, nested = { ok = true, bytes = buffer.fromstring("hey") } }, blob = buffer.fromstring(string.char(0, 1)) },
			{ id = 2, name = "nulls", score = 0.1 },
			{ id = -3, name = "neg", score = 2 ^ 60, alive = true },
		}):run():expect()
		local one = db:first("SELECT * FROM things WHERE id = 1"):expect()
		equal(one.name, "", format .. " empty string")
		equal(one.score, -12345678901, format .. " big negative int")
		equal(one.alive, false, format .. " false")
		equal(one.at, Vector3.new(1.5, -2, 3), format .. " Vector3")
		equal(one.pose, pose, format .. " CFrame")
		equal(one.tint, Color3.new(1, 0.5, 0), format .. " Color3")
		equal(one.data.list[3], 3, format .. " JSON list")
		equal(buffer.tostring(one.data.nested.bytes), "hey", format .. " buffer in JSON")
		equal(buffer.tostring(one.blob), string.char(0, 1), format .. " BLOB")
		local two = db:first("SELECT * FROM things WHERE id = 2"):expect()
		equal(two.score, 0.1, format .. " float")
		equal(two.alive, nil, format .. " NULL boolean")
		equal(two.at, nil, format .. " NULL vector")
		equal(db:first("SELECT score FROM things WHERE id = -3"):expect().score, 2 ^ 60, format .. " huge number")
		db:query("UPDATE things SET name = 'changed', at = NULL WHERE id = 1"):expect()
		db:transaction(function(trx)
			trx:query("DELETE FROM things WHERE id = 2"):expect()
			trx:query("INSERT INTO things (id, name) VALUES (4, 'four')"):expect()
		end):expect()
		local names = {}
		for _, row in db:rows("SELECT name FROM things ORDER BY id"):expect() do
			table.insert(names, row.name)
		end
		equal(table.concat(names, ","), "neg,changed,four", format .. " after writes")
	end

	for _, supportsBuffers in { true, false } do
		for _, format in { "JSON", "COMPACT", "PACKED" } do
			local adapter = MemoryAdapter.new({ supportsBuffers = supportsBuffers })
			local db = Sequel.new(adapter)
			roundTrip(db, format)
			local raw = adapter:get("default/r/things/0")
			local kind = if typeof(raw) == "buffer" then "PACKED" elseif raw.format == "compact" then "COMPACT" elseif raw.format == "packed" then "PACKED" else "JSON"
			equal(kind, format, "saved as " .. format)
			if format == "PACKED" then
				equal(typeof(raw) == "buffer", supportsBuffers, "PACKED is a buffer only when the adapter supports them")
			end
			equal(db:query("SHOW CREATE TABLE things"):expect().rows[1]["Create Table"]:find("STORAGE=" .. format, 1, true) ~= nil, true, "SHOW CREATE TABLE " .. format)
		end
	end

	-- Switching formats rewrites every shard and keeps the data.
	local adapter = MemoryAdapter.new()
	local db = Sequel.new(adapter)
	db:query("CREATE TABLE swap (id INT PRIMARY KEY, v VECTOR3) SHARDS = 1 STORAGE = JSON"):expect()
	db:query("INSERT INTO swap VALUES (1, VECTOR3(1, 2, 3)), (2, NULL)"):expect()
	for _, format in { "PACKED", "COMPACT", "JSON", "PACKED" } do
		db:query("ALTER TABLE swap STORAGE = " .. format):expect()
		equal(db:first("SELECT v FROM swap WHERE id = 1"):expect().v, Vector3.new(1, 2, 3), "data kept through " .. format)
	end
	equal(typeof(adapter:get("default/r/swap/0")), "buffer", "converted to PACKED")

	-- A damaged packed shard is reported, not misread.
	local raw = adapter:get("default/r/swap/0")
	buffer.writeu8(raw, 6, (buffer.readu8(raw, 6) + 1) % 256)
	db:clearCache()
	throws(function()
		db:rows("SELECT * FROM swap"):expect()
	end, "ER_CORRUPT_SHARD")

	-- Over 52 columns, COMPACT lists missing positions instead of a bit mask.
	local columns, values = {}, {}
	for index = 1, 60 do
		table.insert(columns, "c" .. index .. " INT")
	end
	db:query("CREATE TABLE wide (id INT PRIMARY KEY, " .. table.concat(columns, ", ") .. ") STORAGE = COMPACT"):expect()
	db:query("INSERT INTO wide (id, c1, c55, c60) VALUES (1, 1, 55, 60)"):expect()
	local wide = db:first("SELECT * FROM wide"):expect()
	equal(wide.c55, 55, "column 55")
	equal(wide.c60, 60, "column 60")
	equal(wide.c30, nil, "missing column")

	-- storageSize compares the formats on real rows.
	local sizeDb = Sequel.new(MemoryAdapter.new())
	sizeDb:query("CREATE TABLE players (userId INT PRIMARY KEY, coins INT, level INT, spawn VECTOR3, done BOOLEAN)"):expect()
	local rows = {}
	for index = 1, 200 do
		table.insert(rows, { userId = index, coins = index * 3, level = index % 50, spawn = Vector3.new(index, 5, -index), done = index % 2 == 0 })
	end
	sizeDb:table("players"):insert(rows):run():expect()
	local size = sizeDb:storageSize("players"):expect()
	equal(size.format, "COMPACT", "new tables default to COMPACT")
	equal(size.compact < size.json and size.packed < size.compact, true, "PACKED < COMPACT < JSON")
	print(string.format("      size of 200 player rows: JSON %d B | COMPACT %d B | PACKED %d B", size.json, size.compact, size.packed))
end)

test("performance", function()
	local db = newDb({ shards = 16 })
	db:query("CREATE TABLE bench (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16), score INT, team INT)"):expect()
	local rows = {}
	for index = 1, 5000 do
		table.insert(rows, { name = "player" .. index, score = (index * 7919) % 10000, team = index % 10 })
	end
	local started = os.clock()
	db:table("bench"):insert(rows):run():expect()
	local insertTime = os.clock() - started
	started = os.clock()
	local top = db:rows("SELECT name, score FROM bench WHERE team = 3 ORDER BY score DESC LIMIT 10"):expect()
	local selectTime = os.clock() - started
	started = os.clock()
	for id = 1, 500 do
		db:first("SELECT * FROM bench WHERE id = ?", id):expect()
	end
	local lookupTime = os.clock() - started
	started = os.clock()
	local groups = db:rows("SELECT team, COUNT(*) AS n, AVG(score) AS average FROM bench GROUP BY team"):expect()
	local groupTime = os.clock() - started
	equal(#top, 10, "top 10")
	equal(#groups, 10, "groups")
	print(string.format(
		"      perf: insert 5000 rows %.3fs | filtered sort %.3fs | 500 key lookups %.3fs (%.2fms each) | GROUP BY %.3fs",
		insertTime,
		selectTime,
		lookupTime,
		lookupTime * 2,
		groupTime
	))
end)

print(string.format("%d passed, %d failed", summary.passed, summary.failed))
return summary
