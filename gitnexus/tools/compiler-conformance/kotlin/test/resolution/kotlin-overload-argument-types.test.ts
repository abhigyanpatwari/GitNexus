/**
 * Kotlin overloads chosen from argument types (#4349).
 *
 * Before #4349 an identifier argument was untyped, so an overloaded call with
 * a variable kept every same-arity candidate and emitted no CALLS edge, and
 * `5L` was typed `Int`. An identifier argument now takes the type of the
 * parameter or local it names when that type cannot let another overload
 * apply; calls whose winner cannot be proven stay unresolved.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, getRelationships, useFixture } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('selects numeric overloads from nested unary signs before and after cache replay', async () => {
  await assertCachedCalls(
    {
      'Signed.kt': `package signed
fun pick(n: Int) = 1
fun pick(n: Long) = 2
fun pick(n: Float) = 3
fun pick(n: Double) = 4
fun spaced() = pick(- -1)
fun nested() = pick(-(-1))
fun commented() = pick(+ /* sign */ ( /* value */ -1L))
fun positive() = pick(-(-2_147_483_648))
fun minimum() = pick(-(+2_147_483_648))
fun largest() = pick(-(-0x7fff_ffff_ffff_ffffL))
fun fraction() = pick(+(-1.5F))
fun decimal() = pick(-(+1.5))
fun unsigned() = pick(-(-1u))
fun increment() = pick(-(++2))
fun outside() = pick(-(+9223372036854775808))
fun overflow() = pick(-(-9223372036854775809L))
fun lower() = pick(+(-1l))
fun leading() = pick(+(-01))`,
    },
    [
      'Function:Signed.kt:spaced#0 -> Function:Signed.kt:pick#1~Int',
      'Function:Signed.kt:nested#0 -> Function:Signed.kt:pick#1~Int',
      'Function:Signed.kt:commented#0 -> Function:Signed.kt:pick#1~Long',
      'Function:Signed.kt:positive#0 -> Function:Signed.kt:pick#1~Long',
      'Function:Signed.kt:minimum#0 -> Function:Signed.kt:pick#1~Int',
      'Function:Signed.kt:largest#0 -> Function:Signed.kt:pick#1~Long',
      'Function:Signed.kt:fraction#0 -> Function:Signed.kt:pick#1~Float',
      'Function:Signed.kt:decimal#0 -> Function:Signed.kt:pick#1~Double',
    ],
  );
}, 120_000);

it('selects named member overloads from labels, types and lambda arity', async () => {
  await assertCachedCalls(
    {
      'Named.kt': `package labels
class Router {
  fun route(key: Int, count: Int = 1) = 1
  fun route(key: String, count: Int = 1) = 2
  fun pick(text: String, size: Int = 1) = 3
  fun pick(size: Int = 1, text: Long) = 4
  fun visit(block: (Int) -> Int) = 5
  fun visit(block: (Int, Int) -> Int) = 6
}
fun direct(r: Router) = r.route(key = "x")
fun reverse(r: Router) = r.route(count = 4, key = 2)
fun defaulted(r: Router) = r.pick(text = 3L)
fun mixed(r: Router, s: String) = r.pick(s, size = 1)
fun unary(r: Router) = r.visit(block = { n -> n })
fun binary(r: Router) = r.visit(block = { a, b -> a + b })
fun wrong(r: Router) = r.route(key = false)
fun wrongLabel(r: Router) = r.pick(y = 4)
fun wrongArity(r: Router) = r.visit(block = { a, b, c -> a + b + c })`,
    },
    [
      'Function:Named.kt:direct#1~Router -> Method:Named.kt:Router.route#2~String,Int',
      'Function:Named.kt:reverse#1~Router -> Method:Named.kt:Router.route#2~Int,Int',
      'Function:Named.kt:defaulted#1~Router -> Method:Named.kt:Router.pick#2~Int,Long',
      'Function:Named.kt:mixed#2~Router,String -> Method:Named.kt:Router.pick#2~String,Int',
      'Function:Named.kt:unary#1~Router -> Method:Named.kt:Router.visit#1~(Int) -> Int',
      'Function:Named.kt:binary#1~Router -> Method:Named.kt:Router.visit#1~(Int, Int) -> Int',
    ],
  );
}, 120_000);

it('preserves qualified Int overloads across whitespace and comments', async () => {
  await assertCachedCalls(
    {
      'Spaced.kt': `package test
class Int
class Router {
  fun send(n: Int) = 1
  fun send(n: kotlin.Int ?) = 2
}
fun local(r: Router,n: Int) = r.send(n)
fun primitive(r: Router,n: kotlin.Int ?) = r.send(n)
fun literal(r: Router) = r.send(2)
fun narrow(v: kotlin . Int) = 1
fun narrow(v: Int) = 2
fun comment(v: kotlin./*ok*/Int /* note */ ?) = 1
fun comment(v: Int) = 2
fun narrowInt() = narrow(2)
fun plainInt() = comment(3)`,
    },
    [
      'Function:Spaced.kt:literal#1~Router -> Method:Spaced.kt:Router.send#1~kotlin.Int?',
      'Function:Spaced.kt:local#2~Router,Int -> Method:Spaced.kt:Router.send#1~Int',
      'Function:Spaced.kt:narrowInt#0 -> Function:Spaced.kt:narrow#1~kotlin.Int',
      'Function:Spaced.kt:plainInt#0 -> Function:Spaced.kt:comment#1~kotlin.Int?',
      'Function:Spaced.kt:primitive#2~Router,kotlin.Int? -> Method:Spaced.kt:Router.send#1~kotlin.Int?',
    ],
  );
}, 120_000);

it('narrows the operand after an assigned checked cast until a write on replay', async () => {
  await assertCachedCalls(
    {
      'Cast.kt': `package demo
fun pick(x: Any) = 1
fun pick(x: String) = 2
fun checked(x: Any): Int {
    val converted = x as String
    return pick(x)
}
fun safe(x: Any): Int {
    val converted = x as? String
    return pick(x)
}
fun reset(x: Any, other: Any): Int {
    var v: Any = x
    val converted = v as String
    v = other
    return pick(v)
}
fun conditional(x: Any, ok: Boolean): Int {
    if (ok) { val converted = x as String }
    return pick(x)
}`,
    },
    [
      'Function:Cast.kt:checked#1~Any -> Function:Cast.kt:pick#1~String',
      'Function:Cast.kt:conditional#2~Any,Boolean -> Function:Cast.kt:pick#1~Any',
      'Function:Cast.kt:reset#2~Any,Any -> Function:Cast.kt:pick#1~Any',
      'Function:Cast.kt:safe#1~Any -> Function:Cast.kt:pick#1~Any',
    ],
  );
}, 120_000);

it('keeps file-private integer aliases in their declaring file', async () => {
  await assertCachedCalls(
    {
      'Hidden.kt': `package lib
private typealias Int = String
fun hidden(n: Int) = n
fun own(n: Int) = "text"
fun own(n: Long) = "wide"
fun inFile() = own(1)
fun textHere() = own("hello")`,
      'Calls.kt': `package lib
fun choose(n: Int) = "int"
fun choose(n: Long) = "long"
fun local(n: Int) = choose(n)
fun literal() = choose(1)
fun variable(): String { val i: Int = 3; return choose(i) }
fun wide() = choose(1L)`,
      'Callback.kt': `package callbacks
private typealias Int = () -> String`,
      'Sibling.kt': `package callbacks
fun pick(n: Int) = "int"
fun pick(n: Long) = "long"
fun select() = pick(1)`,
    },
    [
      'Function:Calls.kt:literal#0 -> Function:Calls.kt:choose#1~Int',
      'Function:Calls.kt:local#1~Int -> Function:Calls.kt:choose#1~Int',
      'Function:Calls.kt:variable#0 -> Function:Calls.kt:choose#1~Int',
      'Function:Calls.kt:wide#0 -> Function:Calls.kt:choose#1~Long',
      'Function:Hidden.kt:inFile#0 -> Function:Hidden.kt:own#1~Long',
      'Function:Hidden.kt:textHere#0 -> Function:Hidden.kt:own#1~Int',
      'Function:Sibling.kt:select#0 -> Function:Sibling.kt:pick#1~Int',
    ],
  );
}, 120_000);

it('distinguishes unsigned literals and integer constants from typed values on replay', async () => {
  await assertCachedCalls(
    {
      'Types.kt': `fun pick(x: UInt) = 1
fun pick(x: ULong) = 2
fun want(x: ULong) = 1
fun want(x: String) = 2
fun expectLong(x: Long) = 1
fun expectLong(x: String) = 2
fun bin() = pick(0b101U)
fun binaryMax() = pick(0b11111111_11111111_11111111_11111111_11111111_11111111_11111111_11111111u)
fun positive() = pick(+1u)
fun negative() = pick(-1u)
fun lowerU() = pick(1uL)
fun upperU() = pick(1UL)
fun upper() = pick(18446744073709551615UL)
fun narrow() = want(1u)
fun typed(x: UInt) = want(x)
fun inferred() { val x = 1u; want(x) }
fun constant() = expectLong(1 + 2)
fun variable(n: Int) = expectLong(n + 2)
`,
    },
    [
      'Function:Types.kt:bin#0 -> Function:Types.kt:pick#1~UInt',
      'Function:Types.kt:binaryMax#0 -> Function:Types.kt:pick#1~ULong',
      'Function:Types.kt:lowerU#0 -> Function:Types.kt:pick#1~ULong',
      'Function:Types.kt:upperU#0 -> Function:Types.kt:pick#1~ULong',
      'Function:Types.kt:upper#0 -> Function:Types.kt:pick#1~ULong',
      'Function:Types.kt:narrow#0 -> Function:Types.kt:want#1~ULong',
      'Function:Types.kt:constant#0 -> Function:Types.kt:expectLong#1~Long',
    ],
  );
}, 120_000);

const TARGETS = `package fx

open class Base
class LogA : Base()
class ListB

object S {
    fun p(log: LogA): Int = 0
    fun p(items: ListB): Int = 1
}

object Width {
    fun t(n: Int): Int = 0
    fun t(n: Long): Int = 1
    fun boxed(n: Int?) = 0
    fun boxed(n: Long) = 1
    fun exact(n: Int?) = 0
    fun exact(n: Int) = 1
    fun nullable(n: Int?) = 0
    fun nullable(n: Any?) = 1
    fun lifted(n: Long?) = 0
    fun lifted(s: String) = 1
}

object Sizes {
    fun size(value: Int) = 1
    fun size(values: IntArray) = values.size
}

object Widen {
    fun w(n: Long): Int = 0
    fun w(s: String): Int = 1
}

object Real {
    fun f(x: Float): Int = 0
    fun f(x: Double): Int = 1
}

object Nullable {
    fun n(log: LogA): Int = 0
    fun n(any: Any?): Int = 1
}

object Mixed {
    fun m(log: LogA, n: Int): Int = 0
    fun m(b: Base, n: Long): Int = 1
}

object Callbacks {
    fun same(run: () -> Unit, n: Int) = 0
    fun same(run: () -> Unit, n: Long) = 1
    fun two(run: (Int, String) -> Unit, n: Int) = 0
    fun two(run: (Int, String) -> Unit, n: Long) = 1
    fun different(run: (String) -> Unit, n: Int) = 0
    fun different(run: (Int) -> Unit, n: Long) = 1
}

object Smart {
    fun s(b: Base): Int = 0
    fun s(log: LogA): Int = 1
}

object Named {
    fun k(a: Any, first: Int): Int = 0
    fun k(a: LogA, second: Int): Int = 1
}

fun make(): Base = LogA()
`;

const CALLERS = `package fx

fun callParam(log: LogA) = S.p(log)

class Secondary {
    constructor(n: Int) { Width.t(n) }
}

fun callLocal(): Int {
    val items: ListB = ListB()
    return S.p(items)
}

fun callInferred(): Int {
    val items = ListB()
    return S.p(items)
}

fun callCtor() = S.p(ListB())

fun callLambda(logs: List<LogA>) = logs.forEach { entry: LogA -> S.p(entry) }

fun callFor(lists: List<ListB>) {
    for (entry: ListB in lists) S.p(entry)
}

fun callLocalFunction(log: LogA): Int {
    fun inner() = S.p(log)
    return inner()
}

// Before #4349 \`5L\` was typed Int and linked to Width.t(Int).
fun callLongLiteral() = Width.t(5L)
fun callIntLiteral() = Width.t(5)
fun signedHex() = Width.t(- /* sign */ 0x1F)
fun signedBinary() = Width.t(+0b11)
fun signedMinimum() = Width.t(-2_147_483_648)
fun signedWide() = Width.t(-2_147_483_649)
fun signedLong() = Width.t(-1L)
fun signedGroup() = Width.t(-(2_147_483_648))
// An integer literal takes Long when Long is the expected type.
fun callLiteralToLong() = Widen.w(5)
fun callFloatLiteral() = Real.f(1.0f)

// An Int variable does not convert to Long; only a literal does.
fun callIntVariable(n: Int) = Widen.w(n)
fun boxedInt(n: Int) = Width.boxed(n)
fun boxedLiteral() = Width.boxed(1)
fun exactInt(n: Int) = Width.exact(n)
fun exactNullable(n: Int?) = Width.exact(n)
fun nullableLong(n: Long?) = Width.nullable(n)
fun nullableInt(n: Int?) = Width.nullable(n)
fun nullableText(n: String?) = Width.nullable(n)
fun liftedLiteral() = Width.lifted(1)
fun liftedVariable(n: Int) = Width.lifted(n)
// An untyped inner declaration must not inherit the outer Int.
fun callDestructured(n: Int, pair: Pair<Long, Long>): Int {
    val (n, _) = pair
    return Width.t(n)
}
fun callLoopComponent(n: Int, pairs: List<Pair<Long, Long>>): Int {
    for ((n, _) in pairs) return Width.t(n)
    return -1
}
fun callWhenSubject(n: Int) = when (val n = 5L) {
    5L -> Width.t(n)
    else -> 0
}
fun callUnknownSubject(n: Int) = when (val n = make()) {
    is LogA -> Smart.s(n)
    else -> 0
}
// The subject is not in scope in its own initializer. A component
// with a longer name does not hide n, either.
fun callWhenInitializer(n: Int) = when (val n = Width.t(n)) {
    0 -> n
    else -> 1
}
fun callOuterLambda(n: Int, pairs: List<Pair<Long, Long>>) =
    pairs.map { (number, _) -> Width.t(n) }
// A vararg parameter holds an array inside the function.
fun callVararg(vararg values: Int) = Sizes.size(values)
// LogA? does not convert to LogA, so Kotlin picks n(Any?).
fun callNullable(log: LogA?) = Nullable.n(log)
fun callNonNull(log: LogA?) {
    if (log != null) Nullable.n(log)
}
fun callCompound(log: LogA?, ok: Boolean) {
    if ((log != null) && ok) Nullable.n(log)
}
fun callDisjunction(log: LogA?, ok: Boolean) {
    if (log != null || ok) Nullable.n(log)
}
fun callCompoundExit(b: Base, ok: Boolean) {
    if (!ok || b !is LogA) return
    Smart.s(b)
}
fun callAfterCast(b: Base) {
    b as LogA
    Smart.s(b)
}
fun callAfterSafeCast(b: Base) {
    val candidate = b as? LogA
    Smart.s(b)
    candidate?.toString()
}
fun callAfterBranchCast(b: Base, ok: Boolean) {
    if (ok) { b as LogA }
    Smart.s(b)
}
fun callAfterCastWrite(b: Base) {
    var value: Base = b
    value as LogA
    value = Base()
    Smart.s(value)
}
fun callCleared(log: LogA?) {
    var value: LogA? = log
    if (value != null) {
        value = null
        Nullable.n(value)
    }
}
fun callReassigned(b: Base) {
    var value: Base = b
    if (value is LogA) {
        value = Base()
        Smart.s(value)
    }
}
fun callReassignedAfterGuard(b: Base) {
    var value: Base = b
    if (value !is LogA) return
    value = Base()
    Smart.s(value)
}
fun callBeforeCheck(b: Base) {
    Smart.s(b)
    if (b is LogA) b.toString()
}
fun callAfterCheck(b: Base) {
    if (b is LogA) b.toString()
    Smart.s(b)
}
fun callAfterWhen(b: Base) {
    when (b) { is LogA -> b.toString() }
    Smart.s(b)
}
fun callAfterGuard(b: Base) {
    if (b !is LogA) return
    Smart.s(b)
}
// make() returns Base, so only m(Base, Long) accepts the call. The Int
// literal then takes the Long slot of that remaining overload.
fun callMixedUnknown() = Mixed.m(make(), 5)
fun callSameCallback() = Callbacks.same({}, 5)
fun callExtraArgument() = Callbacks.same({ n: Int -> println(n) }, 5)
fun callMissingArguments() = Callbacks.two({}, 5)
fun callTwoArguments() = Callbacks.two({ x, y -> println(x) }, 5)
fun callWrongParameterTypes() = Callbacks.two({ x: String, y: Int -> println(y) }, 5)
fun callImplicitIt() = Callbacks.different({ println(it) }, 5)
fun callDifferentCallbacks() = Callbacks.different({ n: Int -> println(n) }, 5)
fun <LogA : Base> callTypeParameter(item: LogA) = S.p(item)
class GenericContainer<Int> {
    fun callGenericLocal(value: Int) {
        val other: Int = value
        Width.t(other)
    }
}

// After \`is LogA\`, b is smart-cast and Kotlin picks s(LogA).
fun callSmartCast(b: Base): Int {
    if (b is LogA) return Smart.s(b)
    return 0
}

fun callShadowedCast(b: Base, items: List<Base>): Int {
    items.forEach { b -> if (b is LogA) b.toString() }
    return Smart.s(b)
}

fun callShadowedWhen(b: Base, item: Base): Int {
    fun test(b: Base) = when (b) { is LogA -> 1; else -> 2 }
    test(item)
    return Smart.s(b)
}

fun callCapturedCast(b: Base, items: List<Base>) {
    items.forEach { if (b is LogA) Smart.s(b) }
}

// \`second =\` binds by name: only k(LogA, second) applies.
fun callNamed(log: LogA) = Named.k(log, second = 1)

// \`later\` is declared after the call reads it.
fun callBeforeDeclaration(): Int {
    val r = S.p(later)
    val later = LogA()
    return r
}
`;

const P_LOG = 'Method:Targets.kt:S.p#1~LogA';
const P_LIST = 'Method:Targets.kt:S.p#1~ListB';

interface Row {
  readonly source: string;
  readonly member: string;
  /** Every CALLS target id of `member` from `source`, sorted. Empty = no edge. */
  readonly targets: readonly string[];
}

const ROWS: readonly Row[] = [
  { source: 'callParam', member: 'p', targets: [P_LOG] },
  { source: 'callLocal', member: 'p', targets: [P_LIST] },
  { source: 'callInferred', member: 'p', targets: [P_LIST] },
  { source: 'callCtor', member: 'p', targets: [P_LIST] },
  { source: 'callLambda', member: 'p', targets: [P_LOG] },
  { source: 'callFor', member: 'p', targets: [P_LIST] },
  { source: 'inner', member: 'p', targets: [P_LOG] },
  { source: 'callLongLiteral', member: 't', targets: ['Method:Targets.kt:Width.t#1~Long'] },
  { source: 'callIntLiteral', member: 't', targets: ['Method:Targets.kt:Width.t#1~Int'] },
  { source: 'signedHex', member: 't', targets: ['Method:Targets.kt:Width.t#1~Int'] },
  { source: 'signedBinary', member: 't', targets: ['Method:Targets.kt:Width.t#1~Int'] },
  { source: 'signedMinimum', member: 't', targets: ['Method:Targets.kt:Width.t#1~Int'] },
  { source: 'signedWide', member: 't', targets: ['Method:Targets.kt:Width.t#1~Long'] },
  { source: 'signedLong', member: 't', targets: ['Method:Targets.kt:Width.t#1~Long'] },
  { source: 'signedGroup', member: 't', targets: ['Method:Targets.kt:Width.t#1~Int'] },
  { source: 'callLiteralToLong', member: 'w', targets: ['Method:Targets.kt:Widen.w#1~Long'] },
  { source: 'callFloatLiteral', member: 'f', targets: ['Method:Targets.kt:Real.f#1~Float'] },
  { source: 'callIntVariable', member: 'w', targets: [] },
  { source: 'boxedInt', member: 'boxed', targets: ['Method:Targets.kt:Width.boxed#1~Int?'] },
  { source: 'boxedLiteral', member: 'boxed', targets: ['Method:Targets.kt:Width.boxed#1~Int?'] },
  { source: 'exactInt', member: 'exact', targets: ['Method:Targets.kt:Width.exact#1~Int'] },
  { source: 'exactNullable', member: 'exact', targets: ['Method:Targets.kt:Width.exact#1~Int?'] },
  {
    source: 'nullableLong',
    member: 'nullable',
    targets: ['Method:Targets.kt:Width.nullable#1~Any?'],
  },
  {
    source: 'nullableInt',
    member: 'nullable',
    targets: ['Method:Targets.kt:Width.nullable#1~Int?'],
  },
  {
    source: 'nullableText',
    member: 'nullable',
    targets: ['Method:Targets.kt:Width.nullable#1~Any?'],
  },
  {
    source: 'liftedLiteral',
    member: 'lifted',
    targets: ['Method:Targets.kt:Width.lifted#1~Long?'],
  },
  { source: 'liftedVariable', member: 'lifted', targets: [] },
  { source: 'callDestructured', member: 't', targets: [] },
  { source: 'callLoopComponent', member: 't', targets: [] },
  { source: 'constructor', member: 't', targets: ['Method:Targets.kt:Width.t#1~Int'] },
  { source: 'callWhenSubject', member: 't', targets: ['Method:Targets.kt:Width.t#1~Long'] },
  { source: 'callAfterWhen', member: 's', targets: ['Method:Targets.kt:Smart.s#1~Base'] },
  { source: 'callUnknownSubject', member: 's', targets: [] },
  { source: 'callWhenInitializer', member: 't', targets: ['Method:Targets.kt:Width.t#1~Int'] },
  { source: 'callOuterLambda', member: 't', targets: ['Method:Targets.kt:Width.t#1~Int'] },
  { source: 'callVararg', member: 'size', targets: [] },
  { source: 'callNullable', member: 'n', targets: ['Method:Targets.kt:Nullable.n#1~Any?'] },
  { source: 'callNonNull', member: 'n', targets: ['Method:Targets.kt:Nullable.n#1~LogA'] },
  { source: 'callCompound', member: 'n', targets: ['Method:Targets.kt:Nullable.n#1~LogA'] },
  { source: 'callDisjunction', member: 'n', targets: ['Method:Targets.kt:Nullable.n#1~Any?'] },
  { source: 'callCompoundExit', member: 's', targets: ['Method:Targets.kt:Smart.s#1~LogA'] },
  { source: 'callAfterCast', member: 's', targets: ['Method:Targets.kt:Smart.s#1~LogA'] },
  { source: 'callAfterSafeCast', member: 's', targets: ['Method:Targets.kt:Smart.s#1~Base'] },
  { source: 'callAfterBranchCast', member: 's', targets: ['Method:Targets.kt:Smart.s#1~Base'] },
  { source: 'callAfterCastWrite', member: 's', targets: ['Method:Targets.kt:Smart.s#1~Base'] },
  { source: 'callCleared', member: 'n', targets: ['Method:Targets.kt:Nullable.n#1~Any?'] },
  { source: 'callReassigned', member: 's', targets: ['Method:Targets.kt:Smart.s#1~Base'] },
  {
    source: 'callReassignedAfterGuard',
    member: 's',
    targets: ['Method:Targets.kt:Smart.s#1~Base'],
  },
  { source: 'callBeforeCheck', member: 's', targets: ['Method:Targets.kt:Smart.s#1~Base'] },
  { source: 'callAfterCheck', member: 's', targets: ['Method:Targets.kt:Smart.s#1~Base'] },
  { source: 'callAfterGuard', member: 's', targets: ['Method:Targets.kt:Smart.s#1~LogA'] },
  {
    source: 'callMixedUnknown',
    member: 'm',
    targets: ['Method:Targets.kt:Mixed.m#2~Base,Long'],
  },
  {
    source: 'callSameCallback',
    member: 'same',
    targets: ['Method:Targets.kt:Callbacks.same#2~() -> Unit,Int'],
  },
  { source: 'callDifferentCallbacks', member: 'different', targets: [] },
  { source: 'callExtraArgument', member: 'same', targets: [] },
  { source: 'callMissingArguments', member: 'two', targets: [] },
  {
    source: 'callTwoArguments',
    member: 'two',
    targets: ['Method:Targets.kt:Callbacks.two#2~(Int, String) -> Unit,Int'],
  },
  { source: 'callWrongParameterTypes', member: 'two', targets: [] },
  { source: 'callImplicitIt', member: 'different', targets: [] },
  { source: 'callTypeParameter', member: 'p', targets: [] },
  { source: 'callGenericLocal', member: 't', targets: [] },
  { source: 'callSmartCast', member: 's', targets: ['Method:Targets.kt:Smart.s#1~LogA'] },
  { source: 'callShadowedCast', member: 's', targets: ['Method:Targets.kt:Smart.s#1~Base'] },
  { source: 'callShadowedWhen', member: 's', targets: ['Method:Targets.kt:Smart.s#1~Base'] },
  { source: 'callCapturedCast', member: 's', targets: ['Method:Targets.kt:Smart.s#1~LogA'] },
  { source: 'callNamed', member: 'k', targets: ['Method:Targets.kt:Named.k#2~LogA,Int'] },
  { source: 'callBeforeDeclaration', member: 'p', targets: [] },
];

it('binds a trailing lambda after each variadic overload and preserves the selected member', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package fx
class Sink {
    fun collect(vararg values: Int, done: (Int) -> Unit) = 1
    fun collect(vararg values: String, done: (Int) -> Unit) = 2
    fun only(vararg xs: Int) = 3
}
fun choose(run: () -> Unit) = 0
fun choose(run: (Int) -> Unit) = 1
fun choose(run: (Int, Int) -> Unit) = 2
`,
      'Use.kt': `package fx
fun ints(sink: Sink) = sink.collect(1, 2, 3) { x -> }
fun strings(sink: Sink) = sink.collect("a", "b") { x -> }
fun keepId(sink: Sink) = sink.only(1, 2)
fun noMatch(sink: Sink) = sink.collect(1, "b") { x -> }
fun noValues(sink: Sink) = sink.collect { x -> }
fun zero() = choose { -> }
fun one() = choose { x -> }
fun two() = choose({ x, y -> })
fun ambiguous() = choose {}
fun unsupported() = choose { x: String -> }
`,
    },
    [
      'Function:Use.kt:ints#1~Sink -> Method:Api.kt:Sink.collect#2~Int...,(Int) -> Unit',
      'Function:Use.kt:strings#1~Sink -> Method:Api.kt:Sink.collect#2~String...,(Int) -> Unit',
      'Function:Use.kt:keepId#1~Sink -> Method:Api.kt:Sink.only',
      'Function:Use.kt:zero#0 -> Function:Api.kt:choose#1~() -> Unit',
      'Function:Use.kt:one#0 -> Function:Api.kt:choose#1~(Int) -> Unit',
      'Function:Use.kt:two#0 -> Function:Api.kt:choose#1~(Int, Int) -> Unit',
    ],
  );
}, 120_000);

describe('Kotlin argument types after import and package linking', () => {
  it('distinguishes Int declarations and aliases from literals and kotlin.Int on replay', async () => {
    await assertCachedCalls(
      {
        'Types.kt': `package typed
class Int
fun pick(value: Int) = "custom"
fun pick(value: kotlin.Int) = "primitive"
fun literal() = pick(1)
`,
        'Caller.kt': `package typed
fun custom(value: Int) = pick(value)
fun primitive(value: kotlin.Int) = pick(value)
fun local(value: Int): String {
    val copy: Int = value
    return pick(copy)
}
`,
        'Alias.kt': `package aliases
typealias Int = String
fun choose(value: Int) = "alias"
fun choose(value: kotlin.Int) = "primitive"
fun number() = choose(1)
`,
        'AliasCaller.kt': 'package aliases\nfun alias(value: Int) = choose(value)\n',
      },
      [
        'Function:Types.kt:literal#0 -> Function:Types.kt:pick#1~kotlin.Int',
        'Function:Caller.kt:custom#1~Int -> Function:Types.kt:pick#1~Int',
        'Function:Caller.kt:primitive#1~kotlin.Int -> Function:Types.kt:pick#1~kotlin.Int',
        'Function:Caller.kt:local#1~Int -> Function:Types.kt:pick#1~Int',
        'Function:Alias.kt:number#0 -> Function:Alias.kt:choose#1~kotlin.Int',
        'Function:AliasCaller.kt:alias#1~Int -> Function:Alias.kt:choose#1~Int',
      ],
    );
  }, 120_000);

  it('keeps nullability on an alias target and on each use of a shadowed Int during replay', async () => {
    const root = new URL(
      '../../../../../test/fixtures/compiler-conformance/kotlin-overloads/',
      import.meta.url,
    );
    const files = ['NullableAlias.kt', 'NullableWidth.kt', 'NullableCustom.kt'];
    await assertCachedCalls(
      Object.fromEntries(files.map((file) => [file, readFileSync(new URL(file, root), 'utf8')])),
      [
        // Top-level graph IDs keep normalized formals. FIR checks the declaration site of Any?.
        'Function:NullableAlias.kt:aliasAsArgument#1~Int -> Function:NullableAlias.kt:nullableAliasPick#1~Any',
        'Function:NullableAlias.kt:aliasAsParameter#1~String -> Function:NullableAlias.kt:nullableAliasTarget#1~Int',
        'Function:NullableWidth.kt:literalWidth#0 -> Method:NullableWidth.kt:Width.chooseWidth#1~Long',
        'Function:NullableWidth.kt:nullableWidth#1~Int -> Method:NullableWidth.kt:Width.chooseWidth#1~Int?',
        'Function:NullableWidth.kt:knownWidth#1~Int -> Method:NullableWidth.kt:Width.chooseWidth#1~Long',
        'Function:NullableCustom.kt:literalChoice#0 -> Method:NullableCustom.kt:Custom.chooseCustom#1~Long',
        'Function:NullableCustom.kt:nullableChoice#1~Int -> Method:NullableCustom.kt:Custom.chooseCustom#1~Int?',
        'Function:NullableCustom.kt:knownChoice#1~Int -> Method:NullableCustom.kt:Custom.chooseCustom#1~Int?',
        'Function:NullableCustom.kt:boxedCustom#1~Int -> Method:NullableCustom.kt:Custom.chooseBoxed#1~Int?',
        'Function:NullableCustom.kt:boxedPrimitive#1~kotlin.Int? -> Method:NullableCustom.kt:Custom.chooseBoxed#1~kotlin.Int?',
        'Function:NullableCustom.kt:boxedLiteral#0 -> Method:NullableCustom.kt:Custom.chooseBoxed#1~kotlin.Int?',
      ],
    );
  }, 120_000);

  it('uses the nearest Int declaration and follows imported alias chains during replay', async () => {
    const root = new URL(
      '../../../../../test/fixtures/compiler-conformance/kotlin-overloads/',
      import.meta.url,
    );
    const files = ['Nested.kt', 'Chained.kt', 'NumbersBase.kt', 'DeclarationOrder.kt'];
    await assertCachedCalls(
      Object.fromEntries(files.map((file) => [file, readFileSync(new URL(file, root), 'utf8')])),
      [
        'Method:Nested.kt:Container.inner#1 -> Method:Nested.kt:Container.pick#1~Int',
        'Method:Nested.kt:Container.copy#1 -> Method:Nested.kt:Container.pick#1~Int',
        'Method:Nested.kt:Container.create#0 -> Class:Nested.kt:Int',
        'Method:Nested.kt:Container.create#0 -> Method:Nested.kt:Container.pick#1~Int',
        'Method:Nested.kt:Container.text#1 -> Method:Nested.kt:Container.pick#1~String',
        'Function:Nested.kt:outer#2~Container,Int -> Method:Nested.kt:Container.pick#1~String',
        'Function:Nested.kt:returned#1~Container -> Function:Nested.kt:word#0',
        'Function:Nested.kt:returned#1~Container -> Method:Nested.kt:Container.pick#1~String',
        'Function:Nested.kt:plain#1~Int -> Function:Nested.kt:same#1~String',
        'Function:Chained.kt:chainTyped#1~Int -> Function:Chained.kt:chainArgument#1~kotlin.Int',
        'Function:Chained.kt:chainLiteral#0 -> Function:Chained.kt:chainParameter#1~Int',
        'Function:Chained.kt:chainKnown#1~kotlin.Int -> Function:Chained.kt:chainParameter#1~Int',
        'Function:Chained.kt:chainNullable#1~kotlin.Int? -> Function:Chained.kt:chainOptional#1~Int',
        'Function:DeclarationOrder.kt:keepTypes#1~Int -> Function:DeclarationOrder.kt:beforeParameter#1~String',
        'Function:DeclarationOrder.kt:keepTypes#1~Int -> Function:DeclarationOrder.kt:beforeLocal#1~String',
        'Function:DeclarationOrder.kt:keepTypes#1~Int -> Function:DeclarationOrder.kt:afterLocal#1~Any',
      ],
    );
  }, 120_000);

  it('resolves local overload signatures at the declaration of each function', async () => {
    await assertCachedCalls(
      {
        'Local.kt': `package sequence
fun bothArgs(): String {
    fun before(value: Int) = "numbers"
    fun before(value: Long) = "wide"
    class Int
    fun after(value: Int) = "custom"
    fun after(value: Long) = "wide"
    return before(1) + after(1)
}
`,
      },
      [
        'Function:Local.kt:bothArgs#0 -> Function:Local.kt:bothArgs.before@2:4#1~Int',
        'Function:Local.kt:bothArgs#0 -> Function:Local.kt:bothArgs.after@6:4#1~Long',
      ],
    );
  }, 120_000);

  it('binds the final callback after a positional spread, including on replay', async () => {
    await assertCachedCalls(
      {
        'Batch.kt': `fun batch(vararg values: Int, done: () -> Unit) = 1
fun batch(vararg values: Int, done: (Int) -> Unit) = 2
fun batch(vararg values: String, done: () -> Unit) = 3
fun empty(values: IntArray) = batch(*values) { -> }
fun count(values: IntArray) = batch(1, *values) { n -> }
fun texts(values: Array<String>) = batch(*values) {}
`,
      },
      [
        'Function:Batch.kt:empty#1~IntArray -> Function:Batch.kt:batch~Int,() -> Unit',
        'Function:Batch.kt:count#1~IntArray -> Function:Batch.kt:batch~Int,(Int) -> Unit',
        'Function:Batch.kt:texts#1~Array -> Function:Batch.kt:batch~String,() -> Unit',
      ],
    );
  }, 120_000);
});

describe('Kotlin overload selection from argument types (#4349)', () => {
  const result = useFixture('kotlin-overload-argument-types', {
    'Targets.kt': TARGETS,
    'Callers.kt': CALLERS,
  });

  it.each(ROWS)('$member called from $source reaches $targets', ({ source, member, targets }) => {
    const reached = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === source && edge.target === member)
      .map((edge) => edge.rel.targetId)
      .sort();
    expect(reached).toEqual(targets);
  });
});

// kotlinc calls put(T). Reading T as the class would rule that overload out and link put(Base).
it('does not read a type parameter as an unrelated class with the same name', async () => {
  await assertCachedCalls(
    {
      'Generic.kt': `class T
open class Base
class Child : Base()
class Box<T> {
    fun put(value: T) = 1
    fun put(value: Base) = 2
}
fun store(box: Box<Child>, item: Child) = box.put(item)`,
    },
    [],
  );
}, 120_000);

it('infers Unicode constructor names in branches when selecting a local overload', async () => {
  await assertCachedCalls(
    {
      'Unicode.kt': `class Ångström
class ǅuro
fun pick(arg: Ångström) = 1
fun pick(arg: ǅuro) = 2
fun pick(arg: String) = 3
fun upper(flag: Boolean) { val s = if (flag) Ångström() else Ångström(); pick(s) }
fun title(flag: Boolean) { val s = if (flag) ǅuro() else ǅuro(); pick(s) }`,
    },
    [
      'Function:Unicode.kt:title#1~Boolean -> Class:Unicode.kt:ǅuro',
      'Function:Unicode.kt:title#1~Boolean -> Function:Unicode.kt:pick#1~ǅuro',
      'Function:Unicode.kt:upper#1~Boolean -> Class:Unicode.kt:Ångström',
      'Function:Unicode.kt:upper#1~Boolean -> Function:Unicode.kt:pick#1~Ångström',
    ],
  );
}, 120_000);

it('keeps test-only and internal Int aliases out of inaccessible source sets on replay', async () => {
  await assertCachedCalls(
    {
      'src/main/kotlin/Use.kt': `package prod
fun choose(n: Int) = 1
fun choose(n: Long) = 2
fun pick(n: kotlin.Int) = 1
fun pick(n: String) = 2
fun literal() = choose(1)
fun typed(n: Int) = pick(n)`,
      'src/test/kotlin/Test.kt': `package prod
typealias Int = String
fun fromTest(n: Int) = pick(n)`,
      'lib/src/main/kotlin/Hidden.kt': `package hidden
internal typealias Int = String
class Api`,
      'app/src/main/kotlin/Use.kt': `package hidden
fun pick(n: kotlin.Int) = 1
fun pick(n: String) = 2
fun external(n: Int) = pick(n)`,
      'lib/src/main/kotlin/Same.kt': `package inside
import hidden.*
fun pick2(n: kotlin.Int) = 1
fun pick2(n: String) = 2
fun local(n: Int) = pick2(n)`,
      'src/main/kotlin/api/Chosen.kt': `package api
typealias Code = String`,
      'src/test/kotlin/api/Shadow.kt': `package api
typealias Code = Double`,
      'src/main/kotlin/Call.kt': `package caller
import api.Code as Int
fun take(x: String) = 1
fun take(x: Double) = 2
fun selected(n: Int) = take(n)`,
      'src/main/kotlin/Unavailable.kt': `package missing
import prod.Int
fun use(n: kotlin.Int) = 1
fun use(n: String) = 2
fun unavailable(n: Int) = use(n)`,
      'lib/src/main/kotlin/Named.kt': `package inside
import hidden.Int
fun named(n: Int) = pick2(n)`,
    },
    [
      'Function:app/src/main/kotlin/Use.kt:external#1~Int -> Function:app/src/main/kotlin/Use.kt:pick#1~kotlin.Int',
      'Function:lib/src/main/kotlin/Named.kt:named#1~Int -> Function:lib/src/main/kotlin/Same.kt:pick2#1~String',
      'Function:lib/src/main/kotlin/Same.kt:local#1~Int -> Function:lib/src/main/kotlin/Same.kt:pick2#1~kotlin.Int',
      'Function:src/main/kotlin/Call.kt:selected#1~Int -> Function:src/main/kotlin/Call.kt:take#1~String',
      'Function:src/main/kotlin/Use.kt:literal#0 -> Function:src/main/kotlin/Use.kt:choose#1~Int',
      'Function:src/main/kotlin/Use.kt:typed#1~Int -> Function:src/main/kotlin/Use.kt:pick#1~kotlin.Int',
      'Function:src/test/kotlin/Test.kt:fromTest#1~Int -> Function:src/main/kotlin/Use.kt:pick#1~String',
    ],
  );
}, 120_000);

it('binds reordered labels by name and disallows positional values after a skipped default', async () => {
  await assertCachedCalls(
    {
      'Named.kt': `package named
fun f(first: String, second: Int) = first
fun f(first: Int, second: String) = second
fun str() = f(second = 1, first = "x")
fun num() = f(second = "x", first = 1)
fun order(n: Int, s: String) = f(first = n, second = s)
fun g(a: Int = 0, b: Int, c: Int) = a + b + c
fun skipped() = g(b = 2, c = 3)
fun forward() = g(a = 1, 2, 3)
fun invalid() = g(b = 2, 3)`,
    },
    [
      'Function:Named.kt:forward#0 -> Function:Named.kt:g#3~Int,Int,Int',
      'Function:Named.kt:num#0 -> Function:Named.kt:f#2~Int,String',
      'Function:Named.kt:order#2~Int,String -> Function:Named.kt:f#2~Int,String',
      'Function:Named.kt:skipped#0 -> Function:Named.kt:g#3~Int,Int,Int',
      'Function:Named.kt:str#0 -> Function:Named.kt:f#2~String,Int',
    ],
  );
}, 120_000);

it('rules out an unrelated nullable class when the argument matches the other overload', async () => {
  await assertCachedCalls(
    {
      'Targets.kt': `package fx

class LogA
class ListB

object Nullable {
    fun project(log: LogA?, tick: Long): Int = 0
    fun project(items: ListB?, tick: Long): Int = 1
}

object NonNull {
    fun project(log: LogA, tick: Long): Int = 0
    fun project(items: ListB, tick: Long): Int = 1
}

object OneArg {
    fun project(log: LogA): Int = 0
    fun project(items: ListB): Int = 1
}
`,
      'Callers.kt': `package fx

fun aParamOneArg(log: LogA): Int = OneArg.project(log)
fun aParamLongLit(log: LogA): Int = NonNull.project(log, 5L)
fun bCtorOneArg(): Int = OneArg.project(LogA())
fun bCtorLongLit(): Int = NonNull.project(LogA(), 5L)
fun bCtorIntLit(): Int = NonNull.project(LogA(), 5)
fun cNullableLongLit(): Int = Nullable.project(LogA(), 5L)
fun cNullableIntLit(): Int = Nullable.project(LogA(), 5)
`,
    },
    [
      'Function:Callers.kt:aParamLongLit#1~LogA -> Method:Targets.kt:NonNull.project#2~LogA,Long',
      'Function:Callers.kt:aParamOneArg#1~LogA -> Method:Targets.kt:OneArg.project#1~LogA',
      'Function:Callers.kt:bCtorIntLit#0 -> Class:Targets.kt:LogA',
      'Function:Callers.kt:bCtorIntLit#0 -> Method:Targets.kt:NonNull.project#2~LogA,Long',
      'Function:Callers.kt:bCtorLongLit#0 -> Class:Targets.kt:LogA',
      'Function:Callers.kt:bCtorLongLit#0 -> Method:Targets.kt:NonNull.project#2~LogA,Long',
      'Function:Callers.kt:bCtorOneArg#0 -> Class:Targets.kt:LogA',
      'Function:Callers.kt:bCtorOneArg#0 -> Method:Targets.kt:OneArg.project#1~LogA',
      'Function:Callers.kt:cNullableIntLit#0 -> Class:Targets.kt:LogA',
      'Function:Callers.kt:cNullableIntLit#0 -> Method:Targets.kt:Nullable.project#2~LogA?,Long',
      'Function:Callers.kt:cNullableLongLit#0 -> Class:Targets.kt:LogA',
      'Function:Callers.kt:cNullableLongLit#0 -> Method:Targets.kt:Nullable.project#2~LogA?,Long',
    ],
  );
}, 120_000);

it('keeps a subclass argument applicable to a nullable ancestor overload', async () => {
  await assertCachedCalls(
    {
      'Main.kt': `package fx
open class Base
class LogA : Base()
class ListB
interface Marker
class Tagged : Marker
object Pick {
    fun choose(log: LogA?): Int = 0
    fun choose(base: Base?): Int = 1
    fun onlyBase(base: Base?): Int = 2
    fun unrelated(log: LogA?): Int = 0
    fun unrelated(items: ListB?): Int = 1
    fun asMarker(marker: Marker?): Int = 3
}
fun specific(): Int = Pick.choose(LogA())
fun ancestor(): Int = Pick.onlyBase(LogA())
fun disjoint(): Int = Pick.unrelated(LogA())
fun iface(): Int = Pick.asMarker(Tagged())
`,
    },
    [
      'Function:Main.kt:ancestor#0 -> Class:Main.kt:LogA',
      'Function:Main.kt:ancestor#0 -> Method:Main.kt:Pick.onlyBase#1',
      'Function:Main.kt:disjoint#0 -> Class:Main.kt:LogA',
      'Function:Main.kt:disjoint#0 -> Method:Main.kt:Pick.unrelated#1~LogA?',
      'Function:Main.kt:iface#0 -> Class:Main.kt:Tagged',
      'Function:Main.kt:iface#0 -> Method:Main.kt:Pick.asMarker#1',
      'Function:Main.kt:specific#0 -> Class:Main.kt:LogA',
      'Function:Main.kt:specific#0 -> Method:Main.kt:Pick.choose#1~LogA?',
    ],
  );
}, 120_000);

it('ranks class overloads for implicit members, aliases and nested types', async () => {
  await assertCachedCalls(
    {
      'lib/Types.kt': `package lib
class LogA
class ListB
object Nullable {
    fun project(log: LogA?, tick: Long): Int = 0
    fun project(items: ListB?, tick: Long): Int = 1
}
`,
      'app/Call.kt': `package app
import lib.LogA
import lib.Nullable
fun imported(log: LogA): Int = Nullable.project(log, 5L)
`,
      'app/Alias.kt': `package app
import lib.LogA as Row
import lib.Nullable
fun aliased(row: Row): Int = Nullable.project(row, 5L)
`,
      'Host.kt': `package fx
class LogA
class ListB
class Host {
    fun pick(x: LogA?): Int = 0
    fun pick(x: ListB?): Int = 1
    fun call(log: LogA): Int = pick(log)
}
class Outer {
    class LogA
    class ListB
    fun pick(x: LogA?): Int = 0
    fun pick(x: ListB?): Int = 1
    fun call(log: LogA): Int = pick(log)
}
fun nested(o: Outer, log: Outer.LogA): Int = o.pick(log)
`,
    },
    [
      'Function:app/Call.kt:imported#1~LogA -> Method:lib/Types.kt:Nullable.project#2~LogA?,Long',
      'Function:app/Alias.kt:aliased#1~Row -> Method:lib/Types.kt:Nullable.project#2~LogA?,Long',
      'Method:Host.kt:Host.call#1 -> Method:Host.kt:Host.pick#1~LogA?',
      'Method:Host.kt:Outer.call#1 -> Method:Host.kt:Outer.pick#1~LogA?',
      'Function:Host.kt:nested#2~Outer,Outer -> Method:Host.kt:Outer.pick#1~LogA?',
    ],
  );
}, 120_000);

it('ranks a nullable ancestor ahead of Any?', async () => {
  await assertCachedCalls(
    {
      'Main.kt': `package fx
open class Base
class Child : Base()
object Pick {
    fun choose(base: Base?): Int = 1
    fun choose(any: Any?): Int = 2
    fun onlyAny(any: Any?): Int = 3
}
fun ancestor(child: Child?): Int = Pick.choose(child)
fun fallback(child: Child?): Int = Pick.onlyAny(child)
`,
    },
    [
      'Function:Main.kt:ancestor#1~Child -> Method:Main.kt:Pick.choose#1~Base?',
      'Function:Main.kt:fallback#1~Child -> Method:Main.kt:Pick.onlyAny#1',
    ],
  );
}, 120_000);

it('keeps nullable class calls when the other parameter type is not imported', async () => {
  await assertCachedCalls(
    {
      'lib/Types.kt': `package lib
class LogA
class ListB
object Nullable {
    fun project(log: LogA?, tick: Long): Int = 0
    fun project(items: ListB?, tick: Long): Int = 1
}
`,
      'app/Call.kt': `package app
import lib.LogA
import lib.Nullable
fun longLit(): Int = Nullable.project(LogA(), 5L)
fun intLit(): Int = Nullable.project(LogA(), 5)
`,
    },
    [
      'Function:app/Call.kt:intLit#0 -> Class:lib/Types.kt:LogA',
      'Function:app/Call.kt:intLit#0 -> Method:lib/Types.kt:Nullable.project#2~LogA?,Long',
      'Function:app/Call.kt:longLit#0 -> Class:lib/Types.kt:LogA',
      'Function:app/Call.kt:longLit#0 -> Method:lib/Types.kt:Nullable.project#2~LogA?,Long',
    ],
  );
}, 120_000);

it('keeps spaces inside a qualified escaped type name', async () => {
  await assertCachedCalls(
    {
      'lib/Types.kt': `package lib
class \`Foo Bar\`
class Other
fun pick(value: \`Foo Bar\`): Int = 1
fun pick(value: Other): Int = 2
`,
      'app/Call.kt': `package app
import lib.pick
fun call(value: lib.\`Foo Bar\`): Int = pick(value)
`,
    },
    ['Function:app/Call.kt:call#1~lib -> Function:lib/Types.kt:pick#1~`Foo Bar`'],
  );
}, 120_000);

it('keeps a qualified class argument when the annotation contains a comment', async () => {
  await assertCachedCalls(
    {
      'lib/Types.kt': `package lib
class Foo
class Other
fun pick(value: Foo): Int = 1
fun pick(value: Other): Int = 2
`,
      'app/Call.kt': `package app
import lib.pick
fun commented(value: lib./*comment*/ Foo): Int = pick(value)
fun spaced(value: lib./*comment*/ \`Foo\`): Int = pick(value)
`,
    },
    [
      'Function:app/Call.kt:commented#1~lib -> Function:lib/Types.kt:pick#1~Foo',
      'Function:app/Call.kt:spaced#1~lib -> Function:lib/Types.kt:pick#1~Foo',
    ],
  );
}, 120_000);

it('does not bind a nested class to a same-spelled parameter when Int is shadowed', async () => {
  await assertCachedCalls(
    {
      'Main.kt': `package fx
class Int
class Row
class Other
fun take(row: Row, n: Int): kotlin.Int = 1
fun take(row: Other, n: Int): kotlin.Int = 2
fun local(row: Row, n: Int): kotlin.Int = take(row = row, n = n)
class Host {
    class Row
    fun named(row: Row, n: Int): kotlin.Int = take(row = row, n = n)
    fun positional(row: Row, n: Int): kotlin.Int = take(row, n)
}
`,
    },
    ['Function:Main.kt:local#2~Row,Int -> Function:Main.kt:take#2~Row,Int'],
  );
}, 120_000);

it('looks up a member extension call on its receiver before the declaring class', async () => {
  await assertCachedCalls(
    {
      'Main.kt': `package fx
class A
class B
class Card {
    fun both(value: A): Int = 0
    fun type(value: A): Int = 0
    fun arity(): Int = 0
    fun top(): Int = 0
    fun safe(value: A): Int = 0
}
fun top(value: A): Int = 2
class Host {
    fun both(value: A): Int = 1
    fun type(value: B): Int = 1
    fun arity(value: A): Int = 1
    fun safe(value: A): Int = 1
    fun ranked(value: A?): Int = 1
    fun ranked(value: B?): Int = 2
    fun Card.callBoth(a: A): Int = both(a)
    fun Card.callType(b: B): Int = type(b)
    fun Card.callArity(a: A): Int = arity(a)
    fun Card.callTop(a: A): Int = top(a)
    fun Card?.callSafe(a: A): Int = safe(a)
    fun Card.callRanked(b: B): Int = ranked(b)
}
`,
    },
    [
      'Method:Main.kt:Host.callBoth#1~A~receiver:Card -> Method:Main.kt:Card.both#1',
      'Method:Main.kt:Host.callType#1~B~receiver:Card -> Method:Main.kt:Host.type#1',
      'Method:Main.kt:Host.callArity#1~A~receiver:Card -> Method:Main.kt:Host.arity#1',
      'Method:Main.kt:Host.callTop#1~A~receiver:Card -> Function:Main.kt:top#1~A',
      'Method:Main.kt:Host.callSafe#1~A~receiver:Card? -> Method:Main.kt:Host.safe#1',
      'Method:Main.kt:Host.callRanked#1~B~receiver:Card -> Method:Main.kt:Host.ranked#1~B?',
    ],
  );
}, 120_000);

it('keeps calls whose argument conversion the index cannot rule out', async () => {
  await assertCachedCalls(
    {
      'x/Item.kt': `package x
open class Item
class Sub : Item()
fun save(i: Item) {}
fun top(i: Item) {}
fun top(s: String) {}
`,
      'Star.kt': `package z
import x.*
fun one(i: Item) { save(i) }
fun child(s: Sub) { save(s) }
fun overloaded(i: Item) { top(i) }
`,
      'JavaBase.java': `public class JavaBase implements app.Port {}
`,
      'Main.kt': `package app
interface Port
class Adapter : JavaBase()
fun take(p: Port) {}
fun javaParent(a: Adapter) { take(a) }

interface Shape
typealias Alias = Shape
class Circle : Shape
class Aliased : Alias
fun draw(c: Circle) {}
fun render(s: Shape) {}
fun smartCast(s: Shape) { when { s is Circle -> draw(s); else -> {} } }
fun required(s: Shape) { require(s is Circle); draw(s) }
fun aliased(a: Aliased) { render(a) }

class Broad {
    fun any(x: Any) {}
    fun number(n: Number) {}
    fun <T> generic(t: T) {}
    fun callAny(c: Circle) { any(c) }
    fun callNumber() { number(1) }
    fun callGeneric() { generic("x") }
}

open class Parent {
    fun log(x: Int) {}
    private fun hidden(x: String) {}
    fun shared(x: String) {}
}
fun log(s: String) {}
fun hidden(x: String) {}
fun shared(x: String) {}
fun own(s: String) {}
class Child : Parent() {
    fun own(x: Int) {}
    fun callLog() { log("a") }
    fun callHidden() { hidden("a") }
    fun callShared() { shared("a") }
    fun callOwn() { own("a") }
}
class Outer {
    fun put(x: String) {}
    inner class Inner {
        fun put(x: Int) {}
        fun callOuter() { put("a") }
    }
}
`,
      'common/Platform.kt': `package kmp
expect class Platform
fun use(p: Platform) {}
`,
      'jvm/Platform.jvm.kt': `package kmp
actual class Platform
fun multiplatform(p: Platform) { use(p) }
`,
    },
    [
      'Function:Star.kt:one#1~Item -> Function:x/Item.kt:save#1~Item',
      'Function:Star.kt:child#1~Sub -> Function:x/Item.kt:save#1~Item',
      'Function:Star.kt:overloaded#1~Item -> Function:x/Item.kt:top#1~Item',
      'Function:Main.kt:javaParent#1~Adapter -> Function:Main.kt:take#1~Port',
      'Function:Main.kt:smartCast#1~Shape -> Function:Main.kt:draw#1~Circle',
      'Function:Main.kt:required#1~Shape -> Function:Main.kt:draw#1~Circle',
      'Function:Main.kt:aliased#1~Aliased -> Function:Main.kt:render#1~Shape',
      'Method:Main.kt:Broad.callAny#1 -> Method:Main.kt:Broad.any#1',
      'Method:Main.kt:Broad.callNumber#0 -> Method:Main.kt:Broad.number#1',
      'Method:Main.kt:Broad.callGeneric#0 -> Method:Main.kt:Broad.generic#1',
      'Method:Main.kt:Child.callLog#0 -> Function:Main.kt:log#1~String',
      'Method:Main.kt:Child.callHidden#0 -> Function:Main.kt:hidden#1~String',
      'Method:Main.kt:Child.callShared#0 -> Method:Main.kt:Parent.shared#1',
      'Method:Main.kt:Child.callOwn#0 -> Function:Main.kt:own#1~String',
      'Method:Main.kt:Inner.callOuter#0 -> Method:Main.kt:Outer.put#1',
      'Function:jvm/Platform.jvm.kt:multiplatform#1~Platform -> Function:common/Platform.kt:use#1~Platform',
    ],
  );
}, 120_000);
