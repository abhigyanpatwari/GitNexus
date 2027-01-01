helper <- function(x) x + 1
Base <- setRefClass("Base", list(helper = "function"))
Kid <- setRefClass("Kid", contains = "Base", methods = list(
  run = function(x) helper(x)
))
