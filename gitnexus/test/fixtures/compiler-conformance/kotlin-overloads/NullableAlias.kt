package optionaltext

typealias Int = String?

fun nullableAliasPick(value: String) = "non-null"
fun nullableAliasPick(value: Any?) = "fallback"
fun aliasAsArgument(value: Int) = nullableAliasPick(value)

fun nullableAliasTarget(value: Int) = "nullable"
fun nullableAliasTarget(value: Any?) = "fallback"
fun aliasAsParameter(value: String?) = nullableAliasTarget(value)
