function foo()
  return 1
end
local function run(env)
  setfenv(1, env)
  return foo()
end
