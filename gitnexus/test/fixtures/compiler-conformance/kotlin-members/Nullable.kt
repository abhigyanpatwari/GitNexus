package conformance

class Item
fun Item?.nullableText() = "item"
fun String?.nullableLength() = this?.length ?: 0

fun directItem(item: Item?) = item.nullableText()
fun presentItem(item: Item) = item.nullableText()
fun directString(text: String?) = text.nullableLength()
