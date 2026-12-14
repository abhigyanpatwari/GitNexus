package conformance

open class Input
class Refined : Input()
class widget

fun select(value: Input) = 1
fun select(value: Refined) = 2
fun select(value: widget) = 3

fun lowerConstructor() = select(widget())
fun copiedConstructor() {
    val instance = widget()
    select(instance)
}
fun outerArgument(value: Input, items: List<Input>) {
    items.forEach { value -> if (value is Refined) value.toString() }
    select(value)
}

fun aroundTest(value: Input) {
    select(value)
    if (value is Refined) select(value)
    select(value)
}

object Nullable {
    fun consume(input: Refined) = 1
    fun consume(input: Any?) = 2
}

fun nullableArgument(input: Refined?) {
    Nullable.consume(input)
    if (input != null) Nullable.consume(input)
}
