package typed

class Int

fun customPick(value: Int) = "custom"
fun customPick(value: kotlin.Int) = "primitive"
fun customParameter(value: Int) = customPick(value)
fun customLocal(value: Int): String {
    val local: Int = value
    return customPick(local)
}
fun primitiveParameter(value: kotlin.Int) = customPick(value)
fun primitiveLiteral() = customPick(1)
