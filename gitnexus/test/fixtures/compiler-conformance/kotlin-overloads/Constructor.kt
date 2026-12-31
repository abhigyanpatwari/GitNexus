package conformance

import makers.*

class CallbackBuild(val first: Int = 0, val done: () -> Int)

object CallbackSink {
    fun callbackKind(input: CallbackBuild) = 1
    fun callbackKind(input: String) = 2
}

fun callbackDefault() = CallbackSink.callbackKind(CallbackBuild { 1 })
fun callbackExplicit() = CallbackSink.callbackKind(CallbackBuild(2) { 1 })
fun callbackFactory() = CallbackSink.callbackKind(CallbackBuild(first = 1))
