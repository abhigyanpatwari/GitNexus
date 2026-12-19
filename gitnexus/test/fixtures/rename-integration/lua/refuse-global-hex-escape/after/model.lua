function foo()
  return 1
end
local function run()
  return _G["\x66oo"]()
end
