package conformance

fun copied(value: Long) {
    val alias = value
    choose(alias)
}
fun loop(items: List<Long>) {
    for (item in items) choose(item)
}
fun named(items: List<Long>) = items.forEach { item -> choose(item) }
fun implicit(items: List<Long>) = items.forEach { choose(it) }
fun numbers(items: List<Int>) = items.forEach { choose(it) }
fun blocks(value: Int, items: List<Long>) {
    choose(value)
    for (value in items) choose(value)
    choose(value)
}
