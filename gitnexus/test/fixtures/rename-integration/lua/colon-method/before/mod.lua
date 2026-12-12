local M = {}
function M:tick(dt)
  return dt
end
function M:step(dt)
  return self:tick(dt)
end
return M
