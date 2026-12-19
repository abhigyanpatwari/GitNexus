package nested

typealias Int = String

class Container {
    class Int

    fun pick(value: Int) = "nested"
    fun pick(value: String) = "string"

    fun inner(value: Int) = pick(value)
    fun text(value: String) = pick(value)
    fun create() = pick(Int())
    fun copy(value: Int): String {
        val local: Int = value
        return pick(local)
    }
}

fun outer(container: Container, value: Int) = container.pick(value)
fun word(): Int = "alias"
fun returned(container: Container) = container.pick(word())
fun plain(value: Int) = same(value)
fun same(value: String) = "text"
fun same(value: kotlin.Int) = "number"
