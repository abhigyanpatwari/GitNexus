package dispatch

class Crate(val count: Int)
object Value
fun Crate(label: String): Value = Value
object Sink {
    fun acceptCrate(input: Crate) = 1
    fun acceptCrate(input: Value) = 2
}
fun fromFactory() = Sink.acceptCrate(Crate(label = "box"))
fun fromConstructor() = Sink.acceptCrate(Crate(count = 1))
