local M = {}
M.X = 1
function M.get()
  M.X = M.X + 1
  return M.X
end
return M
