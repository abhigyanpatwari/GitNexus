package conformance

class Item
fun Item?.nullableText() = "item"
fun String?.nullableLength() = this?.length ?: 0

fun directItem(item: Item?) = item.nullableText()
fun presentItem(item: Item) = item.nullableText()
fun directString(text: String?) = text.nullableLength()

fun String?.description() = "optional text"
fun Item?.description() = "optional item"
fun String?.implicitString() = description()
fun Item?.implicitItem() = description()
fun String.presentString() = description()
fun Item.presentDescription() = description()
