package chained

import numbers.Count

typealias Int = Count

fun chainArgument(value: kotlin.Int) = "int"
fun chainArgument(value: Long) = "long"
fun chainTyped(value: Int) = chainArgument(value)

fun chainParameter(value: Int) = "int"
fun chainParameter(value: Long) = "long"
fun chainLiteral() = chainParameter(1)
fun chainKnown(value: kotlin.Int) = chainParameter(value)

fun chainOptional(value: Int?) = "nullable"
fun chainOptional(value: Any?) = "fallback"
fun chainNullable(value: kotlin.Int?) = chainOptional(value)
