package conformance

class Sink {
    fun accept(value: Int) = 1
    fun accept(value: Long) = 2
}
fun invalid(sink: Sink) { sink.accept("wrong") }
class Other
fun Sink.finish() = 0
fun invalidOwner(other: Other) { other.finish() }
fun pick(value: Int) = 1
fun invalidPick() { pick("wrong") }
fun invalidLong(n: Int) { wide(n) }
fun invalidFree() { finish() }
fun String.label() = this
fun badLiteral() = 5.label()

fun <Int> genericWidth(sink: Sink, value: Int) { sink.accept(value) }
fun <Int> genericLoop(sink: Sink, items: List<Int>) {
    for (item in items) sink.accept(item)
}
fun nullableItem(sink: Sink, items: List<Int?>) {
    items.forEach { sink.accept(it) }
}

fun List<Sink>.flush() = 1
fun Map<String, Sink>.flush() = 2
fun invalidBatch(sink: Sink, entries: List<Sink>, others: List<Other>, flags: Map<Int, Sink>) {
    sink.flush()
    entries.finish()
    entries[0].flush()
    others.flush()
    flags.flush()
}
