package ordering

typealias Int = String

fun beforeParameter(value: String) = "text"
fun beforeParameter(value: kotlin.Int) = "number"
fun beforeLocal(value: String) = "text"
fun beforeLocal(value: kotlin.Int) = "number"
fun afterLocal(value: String?) = "text"
fun afterLocal(value: Any?) = "fallback"

fun keepTypes(value: Int): String {
    val earlier: Int = value
    class Int
    val later: Int? = null
    return beforeParameter(value) + beforeLocal(earlier) + afterLocal(later)
}
