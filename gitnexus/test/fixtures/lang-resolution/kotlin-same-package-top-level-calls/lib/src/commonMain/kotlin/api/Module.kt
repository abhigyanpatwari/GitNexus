package api

internal fun localInternal() = "same module"

internal fun <T> /* declaration */ identityOf(value: T) = value
fun String./* extension */ dottedName() = this
