package optionalwidth

typealias Int = Long

object Width {
    fun chooseWidth(value: Int?) = "nullable"
    fun chooseWidth(value: Long) = "long"
}

fun literalWidth() = Width.chooseWidth(1)
fun nullableWidth(value: Int?) = Width.chooseWidth(value)
fun knownWidth(value: Int) = Width.chooseWidth(value)
