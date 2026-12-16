import { it } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('keeps a sibling extension out of constructor calls without a receiver', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package same
class Build
class Echo(val input: Int = 1)
class PairOf(val n: Int)
class Service private constructor()
class Unknown(val input: String)
fun String.Build(): Int = 1
fun String.Echo() = 2
fun String.PairOf() = 3
fun String.Service() = 4
fun String.Unknown(input: Int) = 5
object Sink {
    fun accept(value: Build) = 1
    fun accept(value: Int) = 2
}
`,
      'Use.kt': `package same
fun create() = Build()
fun defaulted() = Echo()
fun explicit(s: String) = s.Build()
fun String.implicit() = Build()
fun String.defaultImplicit() = Echo()
fun makeEcho() = Echo(42)
fun makePair() = PairOf(2)
fun String.makePairNoArg() = PairOf()
fun makeUnknown() = Unknown("hi")
fun nested() = Sink.accept(Build())
fun String.inner() = Sink.accept(Build())
fun String.letOuter(): Int { val t = Build(); return Sink.accept(t) }
fun Int.other() = Sink.accept(Build())
fun outer(): Int { val b = Build(); return Sink.accept(b) }
`,
      'Invalid.kt': `package same
fun noArg() = PairOf()
fun noPrivate() = Service()
fun noUnknown() = Unknown(3)
`,
    },
    [
      'Function:Use.kt:create#0 -> Class:Api.kt:Build',
      'Function:Use.kt:defaulted#0 -> Class:Api.kt:Echo',
      'Function:Use.kt:explicit#1~String -> Function:Api.kt:Build#0~receiver:String',
      'Function:Use.kt:implicit#0~receiver:String -> Function:Api.kt:Build#0~receiver:String',
      'Function:Use.kt:defaultImplicit#0~receiver:String -> Function:Api.kt:Echo#0~receiver:String',
      'Function:Use.kt:makeEcho#0 -> Class:Api.kt:Echo',
      'Function:Use.kt:makePair#0 -> Class:Api.kt:PairOf',
      'Function:Use.kt:makePairNoArg#0~receiver:String -> Function:Api.kt:PairOf#0~receiver:String',
      'Function:Use.kt:makeUnknown#0 -> Class:Api.kt:Unknown',
      'Function:Use.kt:nested#0 -> Class:Api.kt:Build',
      'Function:Use.kt:nested#0 -> Method:Api.kt:Sink.accept#1~Build',
      'Function:Use.kt:inner#0~receiver:String -> Function:Api.kt:Build#0~receiver:String',
      'Function:Use.kt:inner#0~receiver:String -> Method:Api.kt:Sink.accept#1~Int',
      'Function:Use.kt:letOuter#0~receiver:String -> Function:Api.kt:Build#0~receiver:String',
      'Function:Use.kt:letOuter#0~receiver:String -> Method:Api.kt:Sink.accept#1~Int',
      'Function:Use.kt:other#0~receiver:Int -> Class:Api.kt:Build',
      'Function:Use.kt:other#0~receiver:Int -> Method:Api.kt:Sink.accept#1~Build',
      'Function:Use.kt:outer#0 -> Class:Api.kt:Build',
      'Function:Use.kt:outer#0 -> Method:Api.kt:Sink.accept#1~Build',
    ],
  );
}, 120_000);

it('replays the selected constructor or same-name factory and its consumer', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package fx
class Box(val count: Int)
object Value
fun Box(): Value = Value
object Sink {
    fun accept(x: Box) = 1
    fun accept(x: Value) = 2
}
`,
      'Caller.kt': `package fx
fun factory() = Sink.accept(Box())
fun indirect(): Int {
    val input = Box()
    return Sink.accept(input)
}
fun constructorCall() = Sink.accept(Box(count = 1))
`,
    },
    [
      'Function:Caller.kt:factory#0 -> Method:Api.kt:Sink.accept#1~Value',
      'Function:Caller.kt:indirect#0 -> Method:Api.kt:Sink.accept#1~Value',
      'Function:Caller.kt:constructorCall#0 -> Method:Api.kt:Sink.accept#1~Box',
      'Function:Caller.kt:factory#0 -> Function:Api.kt:Box#0',
      'Function:Caller.kt:indirect#0 -> Function:Api.kt:Box#0',
      'Function:Caller.kt:constructorCall#0 -> Class:Api.kt:Box',
    ],
  );
}, 120_000);

it('carries the return type of a wildcard factory through the enclosing call', async () => {
  await assertCachedCalls(
    {
      'Library.kt': `package makers
fun Gadget(label: String): String = label
`,
      'Use.kt': `package example
import makers.*
class Gadget(val count: Int) {
    companion object { const val DEFAULT_COUNT = 0 }
}
object Sink {
    fun consume(x: String) = 1
    fun consume(x: Gadget) = 2
}
fun factory() = Sink.consume(Gadget(label = "new"))
fun construct() = Sink.consume(Gadget(count = 3))
`,
    },
    [
      'Function:Use.kt:factory#0 -> Function:Library.kt:Gadget#1~String',
      'Function:Use.kt:factory#0 -> Method:Use.kt:Sink.consume#1~String',
      'Function:Use.kt:construct#0 -> Class:Use.kt:Gadget',
      'Function:Use.kt:construct#0 -> Method:Use.kt:Sink.consume#1~Gadget',
    ],
  );
}, 120_000);

it('uses a named argument to rule out the constructor before typing a factory result', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package fx
class Box(val count: Int)
object Value
fun Box(label: String): Value = Value
object Sink {
    fun accept(x: Box) = 1
    fun accept(x: Value) = 2
}
`,
      'Use.kt': `package fx
fun namedFactory() = Sink.accept(Box(label = "box"))
fun namedConstructor() = Sink.accept(Box(count = 1))
`,
    },
    [
      'Function:Use.kt:namedFactory#0 -> Function:Api.kt:Box#1~String',
      'Function:Use.kt:namedFactory#0 -> Method:Api.kt:Sink.accept#1~Value',
      'Function:Use.kt:namedConstructor#0 -> Class:Api.kt:Box',
      'Function:Use.kt:namedConstructor#0 -> Method:Api.kt:Sink.accept#1~Box',
    ],
  );
}, 120_000);
