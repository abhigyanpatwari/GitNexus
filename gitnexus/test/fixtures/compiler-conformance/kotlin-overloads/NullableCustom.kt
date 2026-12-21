package optionalcustom

class Int

object Custom {
    fun chooseCustom(value: Int?) = "custom"
    fun chooseCustom(value: Long) = "long"
    fun chooseBoxed(value: Int?) = "custom"
    fun chooseBoxed(value: kotlin.Int?) = "primitive"
}

fun literalChoice() = Custom.chooseCustom(1)
fun nullableChoice(value: Int?) = Custom.chooseCustom(value)
fun knownChoice(value: Int) = Custom.chooseCustom(value)
fun boxedCustom(value: Int?) = Custom.chooseBoxed(value)
fun boxedPrimitive(value: kotlin.Int?) = Custom.chooseBoxed(value)
fun boxedLiteral() = Custom.chooseBoxed(1)
