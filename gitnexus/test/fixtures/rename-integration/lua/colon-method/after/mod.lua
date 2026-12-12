local M = {}
function M:advance(dt)
  return dt
end
function M:step(dt)
  return self:advance(dt)
end
return M
