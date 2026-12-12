---@class Box
---@field x number
local function target()
  local sum = 0
  for x = 1, 3 do
    sum = sum + x
  end
  return sum
end
local function run()
  return target()
end
