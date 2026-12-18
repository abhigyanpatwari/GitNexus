package conformance

fun visit(block: () -> Unit) = 0
fun visit(block: (Int) -> Unit) = 1
fun visit(block: (Int, Int) -> Unit) = 2

fun noParameters() = visit { -> }
fun oneParameter() = visit { value -> }
fun twoParameters() = visit { left, right -> }
fun insideParentheses() = visit({ left, right -> })

fun consumeItem(block: (Int) -> Unit) = 1
fun consumeItem(text: String) = 2
fun implicitParameter() = consumeItem { it + 1 }
fun implicitInside() = consumeItem({ it + 1 })

fun collectValues(vararg values: Int, done: () -> Unit) = 1
fun collectValues(vararg values: String, done: () -> Unit) = 2
fun collectInts() = collectValues(1, 2) {}
fun collectOne() = collectValues(1) {}
fun collectStrings() = collectValues("a", "b", "c") {}

fun finishBatch(vararg values: Int, done: () -> Unit) = 1
fun finishBatch(vararg values: Int, done: (Int) -> Unit) = 2
fun emptyBatch() = finishBatch { -> }
fun fullBatch() = finishBatch(1, 2) { count -> }

fun withOptions(vararg values: Int, flag: Boolean = false, done: () -> Unit) = 1
fun withOptions(vararg values: String, flag: Boolean = false, done: () -> Unit) = 2
fun optionInts() = withOptions(1, 2, 3) {}
fun optionStrings() = withOptions("a", "b") {}

class Visitor {
    fun onItem(block: () -> Unit) = 1
    fun onItem(block: (Int) -> Unit) = 2
    fun onBatch(vararg values: Int, callback: (Int) -> Unit) = 1
    fun onBatch(vararg values: String, callback: (Int) -> Unit) = 2
}

fun onOne(visitor: Visitor) = visitor.onItem { value -> }
fun onMany(visitor: Visitor) = visitor.onBatch("a", "b") { count -> }

fun labelledLambda() = visit label@{ value -> }
fun wrappedLambda() = visit(({ value -> }))

fun enqueue(delay: Int = 0, done: () -> Unit) = 1
fun enqueue(delay: Int = 0, done: (Int) -> Unit) = 2
fun skipDelay() = enqueue { value -> }

fun enqueueAfter(delay: Int, done: () -> Unit) = 1
fun enqueueAfter(delay: Long, done: (Int) -> Unit) = 2
fun selectByCallback() = enqueueAfter(1) { value -> }
