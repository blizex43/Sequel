-- Default player data, the way a game usually keeps it: one table, with a default for every key.
local PlayerData = {}

PlayerData.defaultData = {
	coins = 0,
	gems = 5,
	level = 1,
	experience = 0.5,
	tutorialDone = false,
	nickname = "",
	spawnPoint = Vector3.new(0, 10, 0),
	favoriteColor = Color3.fromRGB(255, 170, 0),
	inventory = {},
	settings = { music = true, volume = 0.8 },
	onLoad = function() end,
}

return PlayerData
