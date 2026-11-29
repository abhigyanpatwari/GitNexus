# A function of another package that is called setClass is not the methods one.
use_own <- function() mypkg::setClass("NotAClass")
