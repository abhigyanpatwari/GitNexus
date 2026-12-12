local M = {}
M.COUNT = 1
function M.get()
  M.COUNT = M.COUNT + 1
  return M.COUNT
end
return M
