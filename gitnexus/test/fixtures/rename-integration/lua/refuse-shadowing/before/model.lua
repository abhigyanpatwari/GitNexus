local function target()
  return 1
end
local function run()
  local shadow = 42
  return target() + shadow
end
