package conformance

fun choose(value: Int) = intPath()
fun choose(value: Long) = longPath()
fun intPath() = 1
fun longPath() = 2
fun helper() = 3
internal fun split(value: Long) = 1
private fun hidden() = 4

class Box(val n: Int)
class Value

// A valid call can produce a warning and still select a specific overload.
@Deprecated("Use Value() directly")
fun Box(): Value = Value()
fun directFactory(sink: Sink) = sink.route(Box())
