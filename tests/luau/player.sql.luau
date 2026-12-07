-- A `.sql.ts` file that builds the players table straight from the default data module.
return [[
	IMPORT defaultData AS playerData FROM 'ServerScriptService/Tests/player-data';

	CREATE TABLE IF NOT EXISTS players LIKE playerData (
		userId BIGINT PRIMARY KEY,
		gems NUMBER
	);
]]
