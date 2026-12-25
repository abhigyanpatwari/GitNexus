package conformance

open class Input
class Refined : Input()
class widget

fun select(value: Input) = 1
fun select(value: Refined) = 2
fun select(value: widget) = 3

fun lowerConstructor() = select(widget())
fun copiedConstructor() {
    val instance = widget()
    select(instance)
}
fun outerArgument(value: Input, items: List<Input>) {
    items.forEach { value -> if (value is Refined) value.toString() }
    select(value)
}

fun aroundTest(value: Input) {
    select(value)
    if (value is Refined) select(value)
    select(value)
}

object Nullable {
    fun consume(input: Refined) = 1
    fun consume(input: Any?) = 2
    fun boxed(value: Int?) = 1
    fun boxed(value: Long) = 2
}

fun boxedVariable(value: Int) = Nullable.boxed(value)
fun boxedLiteral() = Nullable.boxed(1)
fun boxedLong(value: Long) = Nullable.boxed(value)

fun nullableArgument(input: Refined?) {
    Nullable.consume(input)
    if (input != null) Nullable.consume(input)
}

fun reassigned(input: Input) {
    var value: Input = input
    if (value is Refined) {
        select(value)
        value = Input()
        select(value)
    }
}

fun reassignedAfterGuard(input: Input) {
    var value: Input = input
    if (value !is Refined) return
    value = Input()
    select(value)
}

fun reassignedNullable(input: Refined?) {
    var value: Refined? = input
    if (value != null) {
        Nullable.consume(value)
        value = null
        Nullable.consume(value)
    }
}

fun compoundNullable(input: Refined?, ok: Boolean) {
    if ((input != null) && ok) Nullable.consume(input) else Nullable.consume(input)
}

fun compoundType(input: Input, ok: Boolean) {
    if (ok && input is Refined) select(input)
    if (input is Refined || ok) select(input)
}

fun compoundExit(input: Input, ok: Boolean) {
    if (input !is Refined || !ok) return
    select(input)
}

fun checkedCast(input: Input) {
    input as Refined
    select(input)
}

fun safeCast(input: Input) {
    val candidate = input as? Refined
    select(input)
    candidate?.toString()
}

fun branchCast(input: Input, ok: Boolean) {
    if (ok) {
        input as Refined
        select(input)
    }
    select(input)
}

fun afterWhen(input: Input) {
    when (input) { is Refined -> input.toString() }
    select(input)
}

object CastResult {
    fun consume(x: Any) = 1
    fun consume(x: String) = 2
}

fun checkedAssignment(x: Any) {
    val converted = x as String
    CastResult.consume(x)
}

fun safeAssignment(x: Any) {
    val converted = x as? String
    CastResult.consume(x)
}

object Width {
    fun pickWidth(value: Int?) = 1
    fun pickWidth(value: Any?) = 2
}

fun nullableWidth(value: Long?) = Width.pickWidth(value)
fun matchingWidth(value: Int?) = Width.pickWidth(value)

fun localWidths(): String {
    fun earlier(value: Int) = "int"
    fun earlier(value: Long) = "long"
    class Int
    fun later(value: Int) = "local"
    fun later(value: Long) = "long"
    return earlier(1) + later(1)
}

fun negativeLiteral() = choose(-1)
fun minimumInt() = choose(-2_147_483_648)
fun belowMinimum() = choose(-2147483649)
fun explicitLong() = choose(-1L)

fun unsignedWidth(value: UInt) = 1
fun unsignedWidth(value: ULong) = 2
fun unsignedSmall() = unsignedWidth(1u)
fun unsignedMaximum() = unsignedWidth(4_294_967_295U)
fun unsignedWide() = unsignedWidth(0x1_0000_0000u)
fun unsignedExplicit() = unsignedWidth(1uL)

fun expectedLong(value: Long) = 1
fun expectedLong(value: String) = 2
fun constantExpression() = expectedLong(1 + 2)
