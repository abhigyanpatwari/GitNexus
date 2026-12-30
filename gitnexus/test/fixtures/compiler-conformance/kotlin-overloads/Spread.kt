package conformance

fun zeroSpread(values: IntArray) = finishBatch(*values) { -> }
fun oneSpread(values: IntArray) = finishBatch(*values) { count -> }
fun firstSpread(values: IntArray) = finishBatch(0, *values) { count -> }
fun typedSpread(values: IntArray) = collectValues(*values) {}
fun stringSpread(values: Array<String>) = collectValues(*values) {}
fun methodSpread(visitor: Visitor, values: IntArray) = visitor.onBatch(*values) { count -> }

fun returnBatch(vararg values: Int, done: StringBuilder) = done.length
fun returnBatch(vararg values: Int, done: () -> Int) = done()
fun spreadResult(values: IntArray) = returnBatch(*values) { 1 }
