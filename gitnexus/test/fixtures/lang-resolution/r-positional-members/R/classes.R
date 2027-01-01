# Members listed by position give the same members as the named forms.

setClass("PosS4", representation(x = "numeric", y = "character"))
setClass("NamS4", representation = representation(x = "numeric", y = "character"))
setClass(Class = "ShiftS4", representation(z = "numeric"))

setRefClass("PosRef", list(a = "numeric", b = "character"))
setRefClass("NamRef", fields = list(a = "numeric", b = "character"))
setRefClass("VecRef", c("p", "q"))

PosR6 <- R6::R6Class("PosR6", list(
  count = 0,
  add = function() self$helper(),
  helper = function() 1
))
NamR6 <- R6::R6Class("NamR6", public = list(
  count = 0,
  add = function() self$helper(),
  helper = function() 1
))
BareR6 <- R6Class(classname = "BareR6", list(
  total = 0,
  bump = function() self$step(),
  step = function() 1
))

# A positional argument that carries no members adds nothing.
setClass("PlainBase", "numeric")
setClass("Unrecognised", somebuilder(w = "numeric"))
setClass("Parent", representation("Base"))
setClass("NoSlots", c("q"))

# Only the second unnamed argument is the member list; a later one is `prototype`.
setClass("ThirdArg", representation(kept = "numeric"), list(dropped = 1))
Mixed <- R6Class("Mixed", list(own = 0), private = list(hidden = function() 1))
