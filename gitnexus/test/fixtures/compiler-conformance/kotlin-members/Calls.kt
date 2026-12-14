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
