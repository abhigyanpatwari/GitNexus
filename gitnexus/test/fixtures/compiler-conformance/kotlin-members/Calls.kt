package conformance

class Client {
    fun open() = 1
    fun process(value: Int) = value
    fun inside() { process(1); process("implicit"); describe() }
    fun explicit() = this.process("explicit")
    companion object {
        fun make() = Client()
    }
}
class Decoy {
    fun open() = 2
    fun make() = Decoy()
}
fun use(client: Client) {
    client.open()
    Client.make()
    client.describe()
    client.open()
}
fun useOther(decoy: Decoy) = decoy.describe()
fun processBoth(client: Client) { client.process(1); client.process("typed") }
fun literal() = "sample".label()
fun typed(text: String) = text.label()
fun fallback() = describe()

class Product { fun kindOfPart() = 1 }
class Envelope {
    class Part(val id: Int) {
        fun kindOfPart() = 2
        companion object {
            operator fun invoke(): Product = Product()
            operator fun invoke(label: String): Product = Product()
        }
    }
}

fun parts() = Envelope.Part().kindOfPart() + Envelope.Part(1).kindOfPart()
fun labeledPart() = Envelope.Part("blue").kindOfPart()

class Shelf<T> {
    fun shelfKind() = "outer"

    inner class Book<U> {
        fun shelfKind() = "inner"
    }

    fun direct(book: Shelf<String>.Book<Int>) = book.shelfKind()
    fun optional(book: Shelf<String>.Book<Int>?) = book?.shelfKind()
}

fun outside(book: Shelf<String>.Book<Int>) = book.shelfKind()

class Catalog<T> {
    fun shelfKind() = "outer"

    inner class Leaf {
        fun shelfKind() = "leaf"
    }
}

fun callbackOwner(leaf: Catalog<() -> String>.Leaf?) = leaf?.shelfKind()

fun iterateEntries() {
    for (entry in entryMap()) entry.batchTag()
}

fun iterateRows() {
    for (row in itemRows()) row.batchTag()
}

fun inspectRows(rows: ItemRows<Item>) {
    rows.batchTag()
    for (row in rows) row.batchTag()
}
