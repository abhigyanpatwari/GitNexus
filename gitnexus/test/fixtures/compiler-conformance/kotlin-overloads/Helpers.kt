package conformance

fun choose(value: Int) = intPath()
fun choose(value: Long) = longPath()
fun intPath() = 1
fun longPath() = 2
fun helper() = 3
internal fun split(value: Long) = 1
private fun hidden() = 4
