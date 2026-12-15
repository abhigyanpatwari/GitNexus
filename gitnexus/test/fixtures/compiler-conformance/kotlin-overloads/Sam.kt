package conformance

import makers.*

fun interface Make { fun evaluate(size: Int): Int }

fun computedFactory(): String = Make(1 + 1)
fun variableFactory(size: Int): String = Make(size)

interface Marker
fun markerFactory(): String = Marker(2)

fun interface Format { fun render(value: Int): Int }
class Request

fun builderFactory(input: StringBuilder): String = Format(input)
fun localFactory(): String {
    val input = StringBuilder()
    return Format(input)
}
fun requestFactory(input: Request): String = Format(input)
