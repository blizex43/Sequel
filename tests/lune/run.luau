-- Runs the Luau test suite outside Roblox: `lune run tests/lune/run test.rbxl`
local roblox = require("@lune/roblox")
local fs = require("@lune/fs")
local luau = require("@lune/luau")
local process = require("@lune/process")
local serde = require("@lune/serde")
local task = require("@lune/task")

local signal = require("./mock-signal")

local game = roblox.deserializePlace(fs.readFile(process.args[1]))

roblox.implementProperty("BindableEvent", "Event", function()
	return signal.new()
end)

-- RuntimeLib uses :WaitForChild(); nothing loads asynchronously here.
roblox.implementMethod("Instance", "WaitForChild", function(self, ...)
	return self:FindFirstChild(...)
end)

-- Promise.lua reads RunService.Heartbeat for Promise.delay.
roblox.implementProperty("RunService", "Heartbeat", function()
	return signal.new()
end, function() end)

roblox.implementMethod("RunService", "IsStudio", function()
	return true
end)
roblox.implementMethod("RunService", "IsServer", function()
	return true
end)
roblox.implementMethod("RunService", "IsClient", function()
	return false
end)
roblox.implementMethod("RunService", "IsRunning", function()
	return false
end)

roblox.implementMethod("HttpService", "JSONEncode", function(_, value)
	return serde.encode("json", value)
end)
roblox.implementMethod("HttpService", "JSONDecode", function(_, text)
	return serde.decode("json", text)
end)

local function tableJoin(...)
	local result = {}
	for i = 1, select("#", ...) do
		for k, v in select(i, ...) do
			result[k] = v
		end
	end
	return result
end

local robloxRequire
local requireCache = {}

local function runRobloxScript(script)
	local callable = luau.load(luau.compile(script.Source), {
		debugName = script:GetFullName(),
		environment = tableJoin(roblox, {
			Instance = roblox.Instance,
			game = game,
			script = script,
			require = robloxRequire,
			tick = os.clock,
			task = task,
			debug = debug,
		}),
	})
	return callable()
end

function robloxRequire(moduleScript)
	local path = moduleScript:GetFullName()
	local cached = requireCache[path]
	if cached then
		return table.unpack(cached)
	end
	local result = table.pack(runRobloxScript(moduleScript))
	requireCache[path] = result
	return table.unpack(result)
end

local summary = runRobloxScript(game.ServerScriptService.Tests.run)
process.exit(if summary and summary.failed == 0 then 0 else 1)
