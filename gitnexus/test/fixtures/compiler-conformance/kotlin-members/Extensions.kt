package conformance

fun Client.describe() = open()
fun Decoy.describe() = open()
fun Client.process(value: String) = value
fun String.label() = this
fun describe() = -1
fun Client.nested() { process(1); process("implicit"); describe() }
fun String.implicitLabel() = label()
fun Any.asText() = 1
fun asText() = 2
fun Any.implicitText() = asText()
fun explicitText(value: Any) = value.asText()
fun plainText() = asText()
class Formatter {
    fun String.format() = label()
    fun Int.format() = describe()
}
