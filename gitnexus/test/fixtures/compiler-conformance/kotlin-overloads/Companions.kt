package conformance

import makers.*

class Gadget(val count: Int) {
    companion object { const val DEFAULT_COUNT = 0 }
}

fun importedGadget(): String = Gadget(label = "new")
