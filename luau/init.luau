--[[
	Sequel for Luau.

	This ModuleScript loads the compiled package with the roblox-ts runtime and dependencies bundled inside it,
	so it works in any Roblox project with no roblox-ts setup:

		local SequelModule = require(path.to.Sequel)
		local db = SequelModule.Sequel.new({ adapter = SequelModule.DataStoreAdapter.new("GameData") })
		local result = db:query("SELECT * FROM players WHERE userId = ?", player.UserId):expect()
]]
local TS = require(script:WaitForChild("include"):WaitForChild("RuntimeLib"))
return TS.import(script, script, "out")
