local M = {}
function M.New()
  local self = {}
  function self:Step()
    return 1
  end
  return self
end
return M
