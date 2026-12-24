local function target(x)
  return x + 1
end
local function caller()
  -- target comment stays
  return target(1)
end
