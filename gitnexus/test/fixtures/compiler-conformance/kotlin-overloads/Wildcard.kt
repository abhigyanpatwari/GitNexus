package conformance

import makers.*

fun wildcardPick() = 0
fun localPick() = wildcardPick()
fun importedPick() = wildcardPick(1)

fun localBlock() {
    fun wildcardPick(left: Int, right: Int) = left + right
    wildcardPick(1)
}
