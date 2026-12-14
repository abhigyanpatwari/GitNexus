package conformance

fun typed(value: Long) = choose(value)
fun pairs() { /* 🧭 */ choose(5); choose(5L); choose(6L) }
fun callHelper() = helper()

class Sink {
    fun emit(value: Int) = 1
    fun emit(value: Long) = 2
    fun emit(value: Float) = 3
    fun emit(value: Double) = 4
    fun route(value: Box) = 1
    fun route(value: Value) = 2
}

fun send(sink: Sink, value: Long) {
    val local: Float = 2f
    sink.emit(value)
    sink.emit(local)
    sink.emit(5); sink.emit(5L)
    sink.emit(1.0f); sink.emit(1.0)
    sink.emit(3000000000)
}
fun intVariable(n: Int) = choose(n)
fun split(value: Int) = 2
fun splitCall() { split(1L); split(1) }
fun subject() = when (val width = 5L) {
    5L -> choose(width)
    else -> 0
}

fun viaFactory(sink: Sink) = sink.route(Box())
fun viaConstructor(sink: Sink) = sink.route(Box(1))
fun viaLocal(sink: Sink): Int {
    val input = Box()
    return sink.route(input)
}
