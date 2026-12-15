package conformance

class Grouped

fun (Grouped?).groupLabel() = 1
fun (Grouped?).invokeGrouped() = groupLabel()
fun fromGrouped(x: Grouped?) = x.groupLabel()
fun fromPresent(x: Grouped) = x.groupLabel()
