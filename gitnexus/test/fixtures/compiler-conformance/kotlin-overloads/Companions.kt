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
