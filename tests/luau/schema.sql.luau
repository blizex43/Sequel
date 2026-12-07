-- What a compiled `schema.sql.ts` file looks like: a module returning SQL text.
return [[
	-- Inventory schema
	CREATE TABLE IF NOT EXISTS items (
		id INT AUTO_INCREMENT PRIMARY KEY,
		name VARCHAR(32) NOT NULL,
		rarity VARCHAR(16) DEFAULT 'common',
		price NUMBER DEFAULT 0
	);
	INSERT INTO items (name, rarity, price) VALUES ('Sword', 'rare', 150), ('Shield', 'common', 80);
]]
