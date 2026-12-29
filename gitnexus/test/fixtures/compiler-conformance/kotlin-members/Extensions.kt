package conformance

fun Client.describe() = open()
fun Decoy.describe() = open()
fun Client.process(value: String) = value
fun String.label() = this
fun describe() = -1
fun Client.nested() { process(1); process("implicit"); describe() }
fun String.implicitLabel() = label()
fun Any.asText() = 1
fun asText() = 2
fun Any.implicitText() = asText()
fun explicitText(value: Any) = value.asText()
fun plainText() = asText()
fun literalText() = "abc".asText()
fun String.receiverText() = asText()
fun clientText(client: Client) = client.asText()

class First { class Inner { fun nestedValue() = 1 } }
class Second { class Inner { fun nestedValue() = 2 } }
fun innerValue() = Second.Inner().nestedValue()

class Formatter {
    fun String.format() = label()
    fun Int.format() = describe()
}

fun String.description() = "text"
fun Item.description() = "item"

fun Item.batchTag() = "item"
fun List<Item>.batchTag() = "list"
fun Map<String, Item>.batchTag() = "map"
fun batch(items: List<Item>) = items.batchTag() + items[0].batchTag()
fun mutableBatch(items: MutableList<Item>) = items.batchTag()
fun byName(items: Map<String, Item>) = items.batchTag() + items["first"]?.batchTag()
fun List<Item>.implicitBatch() = batchTag()
fun entryMap(): Map<String, Item> = emptyMap()
fun Map.Entry<String, Item>.batchTag() = "entry"

class ItemRows<T>(private val rows: List<T>) : Iterable<T> by rows {
    fun batchTag() = "rows"
}

fun itemRows(): ItemRows<Item> = ItemRows(emptyList())
