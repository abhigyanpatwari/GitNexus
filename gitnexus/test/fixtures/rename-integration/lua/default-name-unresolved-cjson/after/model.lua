local cjson = require("cjson")
local function fallback()
  return cjson
end
local function run()
  return fallback()
end
