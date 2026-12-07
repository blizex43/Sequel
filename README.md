# Sequel

A SQL database for Roblox. Write MySQL-style queries or use the TypeScript/Luau builder API, and store the data in DataStores, Firebase, memory, or your own storage.

```ts
const db = new Sequel({ adapter: new DataStoreAdapter("GameData") });

await db.query(`
	CREATE TABLE IF NOT EXISTS players (
		userId INT PRIMARY KEY,
		name VARCHAR(20) NOT NULL,
		coins INT DEFAULT 0,
		spawn VECTOR3
	)
`);

await db.table("players").upsert({ userId: player.UserId, name: player.Name, coins: 100 });

await db.print("SELECT name, coins FROM players ORDER BY coins DESC LIMIT 3");
```

```
+-------+-------+
| name  | coins |
+-------+-------+
| Cara  |   400 |
| Eve   |   300 |
| Alice |   250 |
+-------+-------+
3 rows in set (0.01 sec)
```

## Features

- **SQL**: `SELECT` with `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT`/`OFFSET`, `DISTINCT` and aggregates; `INSERT` (multi-row, `IGNORE`, `ON DUPLICATE KEY UPDATE`, `SET`), `UPDATE` and `DELETE` (with `ORDER BY` and `LIMIT`), `CREATE`/`DROP`/`TRUNCATE`/`ALTER TABLE`, `SHOW TABLES`, `DESCRIBE`, `SHOW CREATE TABLE`, and transactions.
- **Promises everywhere**: every query returns a Promise. Use `await` in TypeScript, or `:andThen()` and `:expect()` in Luau.
- **Two ways to write queries**: SQL text (inline, `sql` template literals, or `.sql.ts` files) or the chainable builder API. Builders can also give you their SQL with `toSQL()`.
- **Safe data across servers**: rows are spread over sharded keys. Every write is an atomic read-modify-write (`UpdateAsync` on DataStores, ETag compare-and-swap on Firebase), so servers merge their changes instead of overwriting each other.
- **Roblox types**: `VECTOR3`, `VECTOR2`, `COLOR3` and `CFRAME` columns, plus `JSON` columns that can hold Roblox values too.
- **Buffers**: `BLOB` columns store Luau buffers for compact, packed data.
- **Storage formats**: each table is saved as `JSON`, `COMPACT` (the default, about a third smaller) or `PACKED` (binary, about 4× smaller). See [Storage formats](#storage-formats).
- **Readable output**: format any result or the whole database as MySQL-style tables, Markdown, compact text or vertical (`\G`) blocks. `dumpSQL()` gives a `mysqldump`-style backup that restores with `exec`.
- **Forgiving API**: names ignore case, one parameter doesn't need an array, `where` takes Luau's `~=`, `nil` means `IS NULL`, and Luau tables like `{ X = 1, Y = 2, Z = 3 }` fill vector columns.

## Install

### roblox-ts

```sh
npm install @rbxts/sequel
```

or from GitHub:

```sh
npm install github:blizex43/Sequel
```

### Luau

Build the model with `npm run build:model` (needs [Rokit](https://github.com/rojo-rbx/rokit): `rokit install`), then put `Sequel.rbxm` in `ServerStorage` or `ReplicatedStorage`. It bundles the roblox-ts runtime and its dependencies, so it works in any project.

```lua
local SequelModule = require(game.ServerStorage.Sequel)
local Sequel, DataStoreAdapter = SequelModule.Sequel, SequelModule.DataStoreAdapter

local db = Sequel.new({ adapter = DataStoreAdapter.new("GameData") })

local result = db:query("SELECT * FROM players WHERE userId = ?", player.UserId):expect()
print(Sequel.formatResult(result))

db:table("players"):where("coins", ">", 100):orderBy("coins", "desc"):run():andThen(function(rows)
	print(#rows)
end)
```

## Connecting

```ts
// A DataStore by name, or one you already have
new Sequel({ adapter: new DataStoreAdapter("GameData") });
new Sequel({ adapter: new DataStoreAdapter(DataStoreService.GetDataStore("GameData")) });

// Firebase Realtime Database: the URL and a database secret or ID token
new Sequel({ adapter: new FirebaseAdapter("https://my-game-default-rtdb.firebaseio.com", secret) });

// Memory only: for tests and Studio work without API access
new Sequel({ adapter: new MemoryAdapter() });

// Shortcuts
new Sequel("GameData"); // a DataStore named GameData
new Sequel(new MemoryAdapter());
```

| Option | Default | What it does |
| --- | --- | --- |
| `adapter` | required | Where the data lives. |
| `name` | `"default"` | The database name. Every key starts with it, so one DataStore can hold several databases. |
| `shards` | `8` | How many keys each table's rows are spread across. Override per table with `SHARDS = n`. |
| `cacheLifetime` | `0` | Seconds to reuse rows this server read. `0` always reads fresh. |
| `schemaCacheLifetime` | `5` | Seconds to reuse table schemas. |
| `strict` | `true` | Reject values that don't fit a column. When `false`, values are converted and `result.warnings` says what changed. |
| `verbose` | `false` | Print every statement and how long it took. |

## Queries

```ts
// Parameters: an array, named values, or a single value
await db.query("SELECT * FROM players WHERE coins > ? AND level < ?", [100, 10]);
await db.query("SELECT * FROM players WHERE name = :name", { name: "Alice" });
await db.query("SELECT * FROM players WHERE userId = ?", player.UserId);

// Template literals: values become parameters, never part of the SQL text
await db.query(sql`SELECT * FROM players WHERE userId = ${player.UserId}`);

// Shortcuts for rows
const rows = await db.rows("SELECT * FROM players");
const one = await db.first("SELECT * FROM players WHERE userId = ?", id);

// Several statements at once
const results = await db.exec("INSERT INTO a VALUES (1); INSERT INTO b VALUES (2);");

// Parse once, run many times
const byId = db.prepare("SELECT * FROM players WHERE userId = ?");
const player = (await byId.rows(id))[0];
```

Every result has `rows`, `columns`, `affectedRows`, `matchedRows` (UPDATE), `insertId` (INSERT), `elapsed` and `warnings`.

### .sql.ts files

Keep SQL in its own file. It compiles to a ModuleScript that returns the text:

```ts
// schema.sql.ts
export = `
	CREATE TABLE IF NOT EXISTS players (
		userId INT PRIMARY KEY,
		coins INT DEFAULT 0
	);
	CREATE TABLE IF NOT EXISTS purchases (
		id INT AUTO_INCREMENT PRIMARY KEY,
		userId INT NOT NULL,
		productId INT NOT NULL,
		boughtAt DATETIME
	);
`;
```

```ts
import schema from "./schema.sql";
await db.exec(schema);
```

From Luau, pass the ModuleScript: `db:exec(script.Parent["schema.sql"])`.

### Tables from your data

Already have default player data in a table? `CREATE TABLE ... LIKE` makes one column per key. Each column's type comes from its value, and the value becomes the column's default. You don't write any column out by hand.

```ts
// shared/player-data.ts
export const defaultData = {
	coins: 0,
	level: 1,
	experience: 0.5,
	tutorialDone: false,
	spawnPoint: new Vector3(0, 10, 0),
	inventory: new Array<string>(),
};
```

```ts
// server/player.sql.ts
export = `
	IMPORT defaultData AS playerData FROM 'ReplicatedStorage/TS/player-data';

	CREATE TABLE IF NOT EXISTS players LIKE playerData (
		userId BIGINT PRIMARY KEY
	);

	-- New keys added to defaultData later become columns; existing ones are left alone.
	ALTER TABLE players ADD COLUMNS LIKE playerData;
`;
```

| Value | Column |
| --- | --- |
| whole number | `INT` |
| other number | `NUMBER` |
| string | `TEXT` |
| boolean | `BOOLEAN` |
| `Vector3`, `Vector2`, `Color3`, `CFrame` | same type |
| `DateTime` | `DATETIME` |
| table | `JSON` |

- **Keys skipped:** functions, Instances and non-string keys don't become columns. Each skipped key adds a warning to the result.
- **Your columns win:** a column in the parentheses replaces the template's column of the same name. It keeps the template value as its default.
- **Column order:** columns are sorted by name, so every server builds the same schema.
- **`IMPORT` forms:**
  - `IMPORT name [AS alias] FROM 'path'` takes one export of a ModuleScript.
  - `IMPORT * AS alias FROM 'path'` uses the whole module.
  - A path is separated by `/` or `.` and starts at a service.
  - `FROM ?` takes a ModuleScript or table passed as a parameter.
- **Without `IMPORT`:**
  - `db.define("playerData", defaultData)` registers a template from code.
  - `CREATE TABLE players LIKE ?` takes the data as a parameter.
  - In the schema builder, use `.like(defaultData)` and `.addColumnsLike(defaultData)`.
- **Preview:** `db.inferColumns(defaultData)` returns the columns without creating anything.

### Buffers

`BLOB` columns hold Luau buffers. Use them to save packed data, such as an inventory or a build plot, in far fewer bytes than JSON.

```ts
await db.query("CREATE TABLE IF NOT EXISTS plots (userId BIGINT PRIMARY KEY, layout BLOB, flags VARBINARY(8) DEFAULT X'00')");

const layout = buffer.create(4);
buffer.writeu16(layout, 0, 513);
await db.query("INSERT INTO plots (userId, layout) VALUES (?, ?)", [player.UserId, layout]);

const plot = await db.first<{ layout: buffer }>("SELECT layout FROM plots WHERE userId = ?", player.UserId);
buffer.readu16(plot!.layout, 0); // 513
```

- **Copies:** buffers are copied on the way in and out. Changing a buffer after saving it, or changing one from a result, never changes the stored data.
- **Storage:**
  - `DataStoreAdapter` and `MemoryAdapter` keep buffers as they are.
  - `FirebaseAdapter` and any adapter without `supportsBuffers` save them as base64 text, about a third bigger.
  - Pass `supportsBuffers: false` to `DataStoreAdapter` to use base64 there too.
- **Comparing:** buffers compare byte by byte, and a string compares against its bytes. `HEX`, `UNHEX`, `TO_BASE64` and `FROM_BASE64` convert both ways. `LENGTH` counts bytes.
- **Output:** the formatter shows buffers as hex (`0x00FF…`), and `dumpSQL` writes them as `X'..'` literals.
- **Templates:** a buffer value in a `LIKE` template becomes a `BLOB` column.
- **Keys:** don't use a `BLOB` as a primary key. Keep blobs small: one shard has to fit in a single DataStore key (4 MB).


### Session locking

Session locking stops two servers from writing the same player's row. That happens when a player rejoins a new server before the old one finishes saving. Mark the table with `SESSION_LOCK`, and every write to a row needs that row's lock.

```ts
// server/player.sql.ts
export = `
	CREATE TABLE IF NOT EXISTS players LIKE playerData (
		userId BIGINT PRIMARY KEY
	) SESSION_LOCK;
`;
```

```ts
const join = db.prepare("LOCK players KEY ? WAIT 10");
const leave = db.prepare("UNLOCK players KEY ?");

Players.PlayerAdded.Connect(async (player) => {
	try {
		await join.run(player.UserId);
	} catch {
		return player.Kick("Your data is still saving on another server. Rejoin in a moment.");
	}
	await db.query("INSERT IGNORE INTO players (userId) VALUES (?)", player.UserId);
});

Players.PlayerRemoving.Connect(async (player) => {
	await db.query("UPDATE players SET coins = ? WHERE userId = ?", [getCoins(player), player.UserId]);
	await leave.run(player.UserId);
});

db.lockLost.Connect((name) => warn(`Lost ${name}; stop saving it`));
```

| SQL | Does |
| --- | --- |
| `LOCK players KEY ?` | Takes the row's lock. Waits `lockWait` seconds (default 10), then fails with `ER_LOCK_WAIT_TIMEOUT`. |
| `... WAIT 30`, `NOWAIT`, `WAIT FOREVER` | Sets how long to wait. |
| `UNLOCK players KEY ?` | Releases the row's lock. |
| `UNLOCK ALL` (or `UNLOCK TABLES`) | Releases every lock this server holds. |
| `CREATE TABLE ... SESSION_LOCK` | Turns on enforcement for a new table. |
| `ALTER TABLE players SESSION_LOCK = ON / OFF` | Turns enforcement on or off for an existing table. |

The same functions in code: `db.lock(table, key, wait?)`, `db.unlock`, `db.unlockAll`, `db.isLocked`, `db.lockOwner` and `db.heldLocks`. The schema builder has `.sessionLock()`. A `Player` passed as the key locks by `UserId`.

How it works:
- **Storage:** each lock is a record `{ owner, expires }` at `<db>/l/<table>/<key>`. It's taken with the adapter's atomic `update` (`UpdateAsync`, or the Firebase ETag swap), so two servers can't both take it.
- **Heartbeat:** the owner refreshes its locks every `lockHeartbeat` seconds (default 30). A server that crashes stops refreshing, so its locks expire after `lockLifetime` seconds (default 120) and another server can take them.
- **Lost locks:** a server stops trusting a lock once refreshes have failed for `lockLifetime - lockHeartbeat` seconds. That is before any other server can take it. It then fires `lockLost`.
- **Write checks:** writes to `SESSION_LOCK` tables check the lock in memory, so the check costs nothing. Rows the server doesn't hold fail with `ER_LOCK_NOT_HELD`. Reads are never blocked.
- **Shutdown:** locks are released by `game:BindToClose`. Set `releaseLocksOnClose: false` to turn that off.
- **Keys:** rows of a `SESSION_LOCK` table need a key you know before inserting, such as `userId`, not `AUTO_INCREMENT`.
- **Other servers:** they see `ALTER TABLE ... SESSION_LOCK` once their schema cache runs out (`schemaCacheLifetime`, default 5 seconds).

### Migrations

`migrate` runs SQL once per database and records its name, so it's safe to call on every server start:

```ts
await db.migrate("001_create_players", schema);
await db.migrate("002_add_gems", "ALTER TABLE players ADD COLUMN gems INT NOT NULL DEFAULT 0");
```

## Builder API

```ts
interface Player {
	userId: number;
	name: string;
	coins: number;
	team?: string;
}

const players = db.table<Player>("players");

// SELECT
const top = await players.where("coins", ">=", 100).orderBy("coins", "desc").limit(10).run();
const alice = await players.first({ name: "Alice" });
const count = await players.count();
const redCoins = await players.select().where("team", "red").sum("coins");
const page = await players.select("name", "coins").orderBy("coins", "desc").page(2, 25).run();

// Conditions: any operator, tables, groups, lists, ranges, patterns, raw SQL
players.where("team", "~=", "red");
players.where({ team: "blue", level: 3 });
players.where((group) => group.where("team", "red").orWhere("coins", ">", 500));
players.select().whereIn("userId", [1, 2, 3]).whereBetween("level", 5, 10).whereLike("name", "a%");
players.select().whereRaw("coins > level * ?", 10);

// INSERT, UPSERT, UPDATE, DELETE
await players.insert({ userId: 1, name: "Alice" }).run();
await players.insert([{ userId: 2, name: "Bob" }, { userId: 3, name: "Cara" }]).ignore().run();
await players.upsert({ userId: 1, name: "Alice", coins: 999 });
await players.update({ team: "red" }).where("userId", 1).run();
await players.update().increment("coins", 50).where("userId", 1).run();
await players.update({ coins: raw("coins * 2") }).where("team", "red").run();
await players.delete().where("coins", 0).run();

// Any builder can show its SQL
players.where("coins", ">", 10).orderBy("name").limit(5).toSQL();
// SELECT * FROM players WHERE coins > 10 ORDER BY name LIMIT 5
```

### Schema builder

```ts
await db.schema
	.createTable("pets", (columns) => {
		columns.increments("id");
		columns.int("ownerId").notNull();
		columns.varchar("name", 16).notNull();
		columns.string("species").defaultTo("cat");
		columns.vector3("home").defaultTo(new Vector3(0, 5, 0));
		columns.json("traits");
	})
	.ifNotExists()
	.shards(16)
	.run();

await db.schema
	.alterTable("pets", (table) => {
		table.boolean("adopted").defaultTo(false);
		table.renameColumn("species", "kind");
		table.dropColumn("traits");
	})
	.run();
```

## Transactions

```ts
await db.transaction(async (trx) => {
	await trx.query("UPDATE players SET coins = coins - 50 WHERE userId = ?", buyer);
	await trx.query("UPDATE players SET coins = coins + 50 WHERE userId = ?", seller);
});
```

The callback's queries see their own changes, and nothing is written until it returns. If it throws, everything is rolled back. `BEGIN`, `COMMIT` and `ROLLBACK` also work as SQL.

Each shard is written atomically, but a commit that touches several shards writes them one after another. If the server stops partway, some shards may be saved and others not. DataStores and Firebase have no cross-key transactions, so Sequel can't make that atomic.

## Formatting

```ts
await db.print("SELECT * FROM players");        // MySQL style, starts on its own line in Output
const text = await db.format("SELECT * FROM players", "\\G"); // just the string: one block per row
print(Sequel.formatResult(result, { style: "markdown", maxColumnWidth: 20 }));
print(await db.dump());                                  // every table
const backup = await db.dumpSQL();                       // CREATE TABLE + INSERT statements

// Or build a table yourself
const text = new TableFormatter()
	.setColumns(["item", "price"])
	.addRows([{ item: "Sword", price: 150 }, { item: "Shield", price: 80 }])
	.setStyle("mysql")
	.build();
```

## Types

| SQL type | Stores | Notes |
| --- | --- | --- |
| `INT`, `INTEGER`, `BIGINT` | whole numbers | Decimals are rounded, as in MySQL. |
| `NUMBER`, `FLOAT`, `DOUBLE`, `DECIMAL` | numbers | |
| `VARCHAR(n)`, `CHAR(n)` | text up to `n` characters | Longer text is an error in strict mode. |
| `TEXT`, `STRING` | text | |
| `BOOLEAN`, `BOOL` | `true`/`false` | Accepts `1`/`0` and `'true'`/`'false'`. |
| `JSON` | tables | Can contain Roblox values. |
| `DATETIME`, `TIMESTAMP` | Unix seconds | `DateTime` values are converted. |
| `VECTOR3`, `VECTOR2`, `COLOR3`, `CFRAME` | Roblox values | Write them in SQL with `VECTOR3(x, y, z)`, `COLOR3(r, g, b)`, `COLOR3RGB(r, g, b)`, `CFRAME(...)`. |
| `BLOB`, `BUFFER`, `VARBINARY(n)`, `BINARY(n)` | Luau buffers | Strings are stored as their bytes. `(n)` caps the size in bytes. Write literals as `X'00FF'` or `0x00FF`. |

Functions: `COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `LOWER`, `UPPER`, `LENGTH`, `CHAR_LENGTH`, `CONCAT`, `SUBSTRING`, `TRIM`, `REPLACE`, `ABS`, `ROUND`, `FLOOR`, `CEIL`, `MOD`, `POW`, `SQRT`, `GREATEST`, `LEAST`, `COALESCE`, `IFNULL`, `NULLIF`, `IF`, `NOW`, `UNIX_TIMESTAMP`, `MAGNITUDE`, `HEX`, `UNHEX`, `TO_BASE64`, `FROM_BASE64`, `BINARY`, `TO_STRING`, and `VALUES()` in `ON DUPLICATE KEY UPDATE`.

The package also exports utility types: `Maybe<T>`, `ArrayUnionViewable<T>`, `EnumObject`, `If`, `DeepReadonly`, `DeepWritable`, `DeepPartial`, `RequiredKeys`, `OptionalKeys`, `Awaitable`, `ValueOf`, `StringKeys`, `KeysOfType`, `NonEmptyArray`, `Expand` and `WithRequired`.

## Errors

Errors are strings in MySQL's format, so they print clearly and work with `pcall` in Luau:

```
[Sequel] ER_DUP_ENTRY (1062): Duplicate entry '1' for key 'PRIMARY'
```

```ts
try {
	await db.query("INSERT INTO players (userId) VALUES (1)");
} catch (err) {
	if (Sequel.isError(err, "ER_DUP_ENTRY")) warn("Already registered");
}
```

## How data is stored

| Key | Holds |
| --- | --- |
| `<db>/catalog` | The table list and applied migrations. |
| `<db>/s/<table>` | The table's schema and AUTO_INCREMENT counter. |
| `<db>/r/<table>/<n>` | Shard `n` of the table's rows, keyed by primary key, in the table's storage format. |
| `<db>/l/<table>/<key>` | A row's session lock. |

DataStore keys use `:` instead of `/` and can be at most 50 characters long, so keep database and table names short there.

A query that pins the primary key (`WHERE id = 5`, `WHERE id IN (1, 2)`) reads only the shards holding those keys. Other queries read every shard of the table in parallel. A DataStore key holds up to 4 MB, so raise `shards` for big tables.

### Storage formats

Each table chooses how its shards are saved. The choice only changes how much space data takes. Queries, results and the API work the same in every format.

```sql
CREATE TABLE players (...) STORAGE = COMPACT;   -- the default for new tables
ALTER TABLE players STORAGE = PACKED;           -- rewrites every shard in the new format right away
```

`new Sequel({ adapter, storage: "PACKED" })` changes the default for new tables. In the schema builder, use `.storage("packed")`.

Here's what one row looks like in each format:

```
JSON     { "_1": { "userId": 1, "coins": 250, "spawn": { "__type": "Vector3", "value": [0, 10, 0] } } }
COMPACT  { "format": "compact", "columns": ["coins", "spawn", "userId"], "rows": { "_1": [0, 250, {...}, 1] } }
PACKED   a buffer: header, column names, tagged bytes per value, checksum
```

Measured on 200 player rows (`userId`, `coins`, `level`, `spawn VECTOR3`, `done BOOLEAN`):

| Format | Size | vs JSON |
| --- | --- | --- |
| `JSON` | 21,000 bytes | |
| `COMPACT` | 14,040 bytes | 33% smaller |
| `PACKED` | 5,528 bytes | 74% smaller |

Your numbers depend on your columns. `db.storageSize("players")` measures your own table in all three formats.

#### JSON

Each row is a table of column name to value, the way Sequel saved data before storage formats existed. Tables made before then stay JSON until you change them.

Pros:
- **Readable everywhere:** the DataStore editor, Open Cloud, Firebase's console, and by hand.
- **Firebase friendly:** Firebase rules and indexes can see individual fields.
- **Safe:** one bad value can't hide the rest of the shard.

Cons:
- **Largest:** every row repeats every column name, and Roblox values carry `__type` tags.
- **Fewer rows per key:** each 4 MB DataStore key holds the fewest rows, so big tables need more shards.

#### COMPACT (default)

Each row is a list of values in column order. The column names are stored once per shard, and a small number marks which values are missing.

Pros:
- **Smaller:** usually a third smaller or more than JSON, and more for tables with long column names.
- **Still JSON:** you can read it in the DataStore editor or Firebase, though values are matched to columns by position.
- **Barely any cost:** encoding is almost free, and reads are as fast as JSON.
- **Column changes are safe:** each shard stores its own column list, so adding, dropping or renaming a column can't misalign older rows.

Cons:
- **Harder to read by hand:** you have to match positions to the column list.
- **Firebase rules and indexes** can't target single fields.

#### PACKED

The whole shard is one buffer. Each value starts with a 1-byte type tag, which is all a boolean or NULL needs. After the tag, an integer takes 1–8 bytes, `VECTOR3`/`COLOR3` 12, `CFRAME` 48, and strings and buffers their length plus a short prefix. The shard ends with an Adler-32 checksum.

Pros:
- **Smallest by far:** about 4× smaller than JSON on the sample above. The gain is biggest for Roblox values, booleans and numbers.
- **More rows per key:** fewer shards are needed, and you stay well under the 4 MB per key and the per-key write limits.
- **Damage is caught:** a damaged shard fails with `ER_CORRUPT_SHARD` instead of being read wrong.
- **Exact values:** Roblox values are stored as 32-bit floats, which is what the engine already uses, so they come back exactly.

Cons:
- **Unreadable outside Sequel:** the DataStore editor and Firebase show a buffer or base64 text. Use `db.dump()` or `db.dumpSQL()` to read it.
- **More work per write:** each write encodes the whole shard again. That's fast, but more than COMPACT, and it runs again whenever `UpdateAsync` retries.
- **Shards fail whole:** one damaged byte makes the entire shard unreadable, not just one row. Keep backups with `dumpSQL()`.
- **Bigger on Firebase:** adapters without buffer support save it as base64, about a third bigger. That still beats the other formats, but Firebase gets no benefit from seeing fields.
- **Unverified on DataStores:** the buffer path hasn't been checked on every adapter. Use `supportsBuffers: false` on `DataStoreAdapter` if a DataStore ever rejects buffers.

#### Which to use

- **Most games, and player data:** use `COMPACT`. You get most of the savings and keep readable data.
- **Data you edit in the DataStore editor, or Firebase data with rules or indexes:** use `JSON`.
- **Big tables, tables near the 4 MB or throughput limits, or many Roblox values and booleans:** use `PACKED`, and keep `dumpSQL()` backups.

Reads accept all three formats, whatever the table is set to. `ALTER TABLE ... STORAGE` rewrites the shards at once, so switching back is always possible.

Things Sequel doesn't do yet: `JOIN`, subqueries, `UNION`, changing a row's primary key with `UPDATE` (delete and insert it instead), and composite primary keys. Indexes in pasted MySQL schemas are accepted and ignored.

## Custom storage

Anything with these four methods works as an adapter, in TypeScript or Luau. Methods may return Promises or plain values:

```lua
local adapter = {
	name = "MyStore",
	keySeparator = "/",
}
function adapter:get(key) return myStore[key] end
function adapter:set(key, value) myStore[key] = value end
function adapter:update(key, transform)
	-- must be atomic: read the latest value, transform it, save it
	local value = transform(myStore[key])
	if value ~= nil then myStore[key] = value end
	return value
end
function adapter:remove(key) myStore[key] = nil end

local db = Sequel.new({ adapter = adapter })
```

## Development

```sh
npm install
rokit install       # rojo and lune
npm run build       # compile to out/
npm test            # build, then run the Luau test suite in Lune
npm run build:model # Sequel.rbxm for Luau projects
```

## License

ISC
