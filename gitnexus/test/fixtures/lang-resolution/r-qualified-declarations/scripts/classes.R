# methods::-qualified declarations give what the bare calls give.
setClass("BareS4", slots = list(x = "numeric"))
methods::setClass("QualS4", slots = list(x = "numeric"))

setRefClass("BareRef", fields = list(a = "numeric"), methods = list(go = function() 1))
methods::setRefClass("QualRef", fields = list(a = "numeric"), methods = list(go = function() 1))

setGeneric("area", function(shape) standardGeneric("area"))
methods::setGeneric("perimeter", function(shape) standardGeneric("perimeter"))
setMethod("area", "BareS4", function(shape) 1)
methods::setMethod("perimeter", "QualS4", function(shape) 1)

# An unambiguous abbreviation of a formal takes the formal.
setClass(Cla = "AbbrevS4", slots = list(y = "numeric"))
setMethod("area", sig = "AbbrevS4", function(shape) 2)

# An ambiguous abbreviation (prototype or package) binds nothing.
setClass(p = "AmbiguousS4")
