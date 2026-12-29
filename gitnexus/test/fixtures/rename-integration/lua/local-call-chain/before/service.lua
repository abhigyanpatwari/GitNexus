local function process(value)
  return value
end
local function middle(value)
  return process(value)
end
function entry(value)
  return middle(value)
end
-- process is mentioned in this comment, which is not a reference.
return { entry = entry }
