local M = {}
function M.foo()
  return 1
end
local function run(t)
  return rawget(t, "foo")
end
return M
