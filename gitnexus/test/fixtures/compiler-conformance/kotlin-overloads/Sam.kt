package conformance

import makers.*

fun interface Make { fun evaluate(size: Int): Int }

fun computedFactory(): String = Make(1 + 1)
fun variableFactory(size: Int): String = Make(size)

interface Marker
fun markerFactory(): String = Marker(2)
