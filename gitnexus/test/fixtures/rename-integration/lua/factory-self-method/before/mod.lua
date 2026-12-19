local M = {}
function M.New()
  local self = {}
  function self:Tick()
    return 1
  end
  return self
end
return M
