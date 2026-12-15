import { it } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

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
