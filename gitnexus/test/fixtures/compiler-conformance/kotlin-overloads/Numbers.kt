package aliases

typealias Int = String

fun aliasPick(value: Int) = "alias"
fun aliasPick(value: kotlin.Int) = "primitive"
fun aliasArgument(value: Int) = aliasPick(value)
fun aliasLiteral() = aliasPick(1)
