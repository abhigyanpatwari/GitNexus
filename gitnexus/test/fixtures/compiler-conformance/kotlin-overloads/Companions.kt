package conformance

import makers.*

class Gadget(val count: Int) {
    companion object { const val DEFAULT_COUNT = 0 }
}

fun importedGadget(): String = Gadget(label = "new")

object GadgetSink {
    fun takeGadget(input: String) = 1
    fun takeGadget(input: Gadget) = 2
}
fun importedArgument() = GadgetSink.takeGadget(Gadget(label = "new"))

enum class Tint(val code: Int) { BLUE(1) }
annotation class Badge(val id: Int)

fun importedTint(): String = Tint(2)
fun importedBadge(): String = Badge(label = "new")
