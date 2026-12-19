local function renamed(x)
  return x + 1
end
local function caller()
  -- target comment stays
  return renamed(1)
end
