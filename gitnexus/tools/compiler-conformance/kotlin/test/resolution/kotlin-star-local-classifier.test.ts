import {
  afterEach,
  describe,
  expect,
  it,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import type { ParsedFile } from 'gitnexus-shared';
import { emitKotlinScopeCaptures } from '../../../../../dist/core/ingestion/languages/kotlin/captures.js';
import {
  applyKotlinCaptureSideChannel,
  collectKotlinCaptureSideChannel,
} from '../../../../../dist/core/ingestion/languages/kotlin/capture-side-channel.js';
import {
  getKotlinClassifierEntries,
  setKotlinClassifierEntries,
} from '../../../../../dist/core/ingestion/languages/kotlin/classifier-factories.js';

describe('Kotlin package-star functions beside closer classifiers', () => {
  const provider = 'src/main/kotlin/factories/Provider.kt';
  const caller = 'src/main/kotlin/app/Caller.kt';
  const fixture = useFixture('kotlin-star-call-local-classifier', {
    [provider]: `package factories
fun Rebind(x: Int, y: Int, a: Int) = x + y + a
fun Missing(required:String, optional:Int=0) = optional
fun Build(optional: Int) = optional
fun BuildSecond(optional: Int) = optional
fun Mixed(first: Int, optional: Int) = first + optional
fun CallbackBuild(first: Int) = first
fun SpreadBuild(vararg xs: Int) = xs.size
fun Abstract(size: Int) = size
fun AbstractMatch(size: Int) = size
fun Token(size: Int): String = "token:$size"
fun Marker(size: Int): String = "marker:$size"
fun Named(label: String) = label
fun Prefer(size: Int): String = "star:$size"
fun PreferDefault(size: Int): String = "star-default:$size"
fun shout(size: Int): String = "star shout:$size"
fun Dual(left: Int, right: Int): String = "$left:$right"
fun Other(size: Int): String = "other:$size"
fun Many(left: Int, right: Int): String = "star-many"
fun Secondary(label: String) = label
fun Secondary(left: Int, right: Int): String = "second:$left:$right"
fun Spread(vararg values: Int): String = "spread"
fun Make(size: Int): String = "make:$size"
fun Assigned(size: Int): String = "assigned:$size"
fun Assigned(label: String) = label
fun Catalog(label: String) = label
fun Inherited(size: Int) = size
fun Delegated(size: Int) = size
fun NestedOnly(size: Int): String = "nested-only:$size"
`,
    [caller]: `package app
import factories.*
class Rebind(val a: Int = 0, val b: Int, val c: Int)
fun reboundFactory(): Int = Rebind(1, 2, a = 3)
fun inOrderConstructor(): Rebind = Rebind(a = 1, 2, 3)
class Missing(val required:Int,val optional:Int=0)
fun missingBoth() = Missing(optional=1)
class Build(val required: Int, val optional: Int = 0)
class BuildSecond { constructor(required: Int, optional: Int = 0) {} }
class Mixed(val first: Int, val required: Int, val optional: Int = 0)
class CallbackBuild(val first: Int = 0, val done: () -> Int)
class SpreadBuild(vararg val xs: Int, val done: () -> Int)
abstract class Abstract
abstract class AbstractMatch(val size: Int)
fun callbackFactory() = CallbackBuild(first = 1)
fun callbackConstructor() = CallbackBuild { 1 }
fun spreadMissingTail(xs: IntArray) = SpreadBuild(*xs, 1)
fun spreadWithTail(xs: IntArray) = SpreadBuild(*xs) { 1 }
fun primaryOptional() = Build(optional = 1)
fun secondaryOptional() = BuildSecond(optional = 2)
fun mixedOptional() = Mixed(1, optional = 2)
fun suppliesNamed() = Build(required = 1)
fun suppliesMixed() = Mixed(first = 1, 2)
fun abstractFactory() = Abstract(3)
fun invalidAbstract() = AbstractMatch(4)
class Token
interface Marker
class Named(val size: Int)
class Prefer(val size: Int)
class PreferDefault(val size: Int = 7)
fun shout(size: Int): String = "local:$size"
fun tokenDefault(): Token = Token()
fun tokenFactory(): String = Token(1)
fun markerFactory(): String = Marker(2)
fun preferConstructor(): Prefer = Prefer(3)
fun preferDefault(): PreferDefault = PreferDefault(4)
fun preferEmptyDefault(): PreferDefault = PreferDefault()
fun localCallable(): String = shout(5)
class Dual(val count: Int)
class Many(vararg val counts: Int)
class Spread(val first: Int, vararg val rest: Int)
class Secondary { constructor(size: Int) {} }
fun interface Make { fun evaluate(size: Int): Int }
class Assigned { companion object { operator fun invoke(size: Int): Int = size } }
fun twoArities(): String { val ctor = Dual(1); return Dual(ctor.count, 2) }
fun siblingFactory() = Other(3)
fun spreadFactory(xs: IntArray) = Spread(*xs)
fun spreadBeforeRequired(xs: IntArray) = Spread(*xs, 1)
fun spreadConstructor(xs: IntArray) = Spread(1, *xs)
fun keepVararg() = Many(4, 5)
fun secondaryFactory() = Secondary(6, 7)
fun keepSecondary() = Secondary(8)
fun namedFactory(): String = Named(label = "ok")
fun namedConstructor() = Named(size = 7)
fun secondaryNamedFactory(): String = Secondary(label = "ok")
fun secondaryNamedConstructor() = Secondary(size = 8)
fun samFactory(): String = Make(1)
fun samComputed(): String = Make(1 + 1)
fun samAdjusted(size: Int): String = Make((size + 1))
fun samGrouped(): String = Make((1 + 1))
fun invalidSam(size: Long) = Make(size)
fun samNested(): String = Make((3 + 4) * 2)
fun samVariable(size: Int): String = Make(size)
fun samSigned(): String = Make((-2))
fun samNamedFactory(): String = Make(size = 2)
fun samValue(fn: (Int) -> Int) = Make(fn)
fun samNamedLambda() = Make(function = { it })
fun samParenthesized() = Make({ it })
fun keepSam() = Make { it }
fun keepInvoke() = Assigned(9)
fun assignedFactory() = Assigned(label = "new")
class Catalog(val count: Int) { companion object { fun latest() = 0 } }
fun catalogFactory() = Catalog(label = "new")
fun catalogConstructor() = Catalog(count = 1)
// A nested argument replaces the workspace reference sites after imports are bound.
fun catalogInput() = catalogConstructor().hashCode()
fun show(value: Int) = value
fun nestedArgument() = show(catalogInput())
open class Maker { operator fun invoke(size: Int) = size }
class Inherited { companion object : Maker() }
fun keepInherited() = Inherited(1)
interface Factory { operator fun invoke(size: Int): Int }
object Producer : Factory { override fun invoke(size: Int) = size }
class Delegated { companion object : Factory by Producer }
fun keepDelegated() = Delegated(1)
class Host { fun Marker(size: Int): String = "member:$size"; fun useMember() = Marker(10) }
class NestedHost { fun NestedOnly(size: Int): String = "member:$size" }
fun nestedMemberDoesNotShadow() = NestedOnly(11)
`,
    'src/main/kotlin/app/Neighbor.kt': `package app
interface Other
`,
  });

  it('uses the imported function only after excluding higher-priority constructors and callables', () => {
    const calls = getRelationships(fixture(), 'CALLS').filter(
      (edge) => edge.sourceFilePath === caller,
    );
    // Each caller/file pair distinguishes the imported function from a class,
    // its companion's invoke, and a same-named local or member function.
    expect(
      calls
        .filter((edge) => edge.targetFilePath === provider)
        .map((edge) => [edge.source, edge.target])
        .sort(),
    ).toEqual([
      ['abstractFactory', 'Abstract'],
      ['assignedFactory', 'Assigned'],
      ['callbackFactory', 'CallbackBuild'],
      ['catalogFactory', 'Catalog'],
      ['markerFactory', 'Marker'],
      ['mixedOptional', 'Mixed'],
      ['namedFactory', 'Named'],
      ['nestedMemberDoesNotShadow', 'NestedOnly'],
      ['primaryOptional', 'Build'],
      ['reboundFactory', 'Rebind'],
      ['samAdjusted', 'Make'],
      ['samComputed', 'Make'],
      ['samFactory', 'Make'],
      ['samGrouped', 'Make'],
      ['samNamedFactory', 'Make'],
      ['samNested', 'Make'],
      ['samSigned', 'Make'],
      ['samVariable', 'Make'],
      ['secondaryFactory', 'Secondary'],
      ['secondaryNamedFactory', 'Secondary'],
      ['secondaryOptional', 'BuildSecond'],
      ['siblingFactory', 'Other'],
      ['spreadBeforeRequired', 'Spread'],
      ['spreadFactory', 'Spread'],
      ['spreadMissingTail', 'SpreadBuild'],
      ['tokenFactory', 'Token'],
      ['twoArities', 'Dual'],
    ]);
    expect(
      calls
        .filter(
          (edge) =>
            edge.targetFilePath === caller && ['localCallable', 'useMember'].includes(edge.source),
        )
        .map((edge) => [edge.source, edge.target])
        .sort(),
    ).toEqual([
      ['localCallable', 'shout'],
      ['useMember', 'Marker'],
    ]);
  });
});

describe('Kotlin package-star factories beside private constructors', () => {
  const provider = 'src/main/kotlin/factories/Provider.kt';
  const caller = 'src/main/kotlin/app/Caller.kt';
  const sibling = 'src/main/kotlin/app/Sibling.kt';
  const fixture = useFixture('kotlin-star-private-constructors', {
    [provider]: `package factories
fun Primary(value: Int): String = "primary factory $value"
fun Secondary(value: Int): String = "secondary factory $value"
fun Secondary(value: String, extra: Int): String = "$value $extra"`,
    [caller]: `package app
import factories.*
class Primary private constructor(val value: Int) {
    fun insidePrimary(): Primary = Primary(1)
    class Nested { fun insideNested(): Primary = Primary(2) }
}
class Secondary {
    private constructor(value: Int)
    constructor(value: String, extra: Int)
    fun insideSecondary(): Secondary = Secondary(3)
}
fun outsidePrimary(): String = Primary(4)
fun outsideSecondary(): String = Secondary(5)
fun publicSecondary(): Secondary = Secondary("six", 6)`,
    [sibling]: `package app
import factories.*
fun siblingPrimary(): String = Primary(7)`,
  });

  it('uses the star factory only where every matching constructor is inaccessible', () => {
    const calls = getRelationships(fixture(), 'CALLS');
    expect(
      calls
        .filter((edge) => edge.targetFilePath === provider)
        .map((edge) => [edge.source, edge.target])
        .sort(),
    ).toEqual([
      ['outsidePrimary', 'Primary'],
      ['outsideSecondary', 'Secondary'],
      ['siblingPrimary', 'Primary'],
    ]);
  });
});

describe('Kotlin package-star factory overloads', () => {
  const first = 'src/main/kotlin/one/Factories.kt';
  const other = 'src/main/kotlin/two/Factories.kt';
  const caller = 'src/main/kotlin/app/Overloads.kt';
  const fixture = useFixture('kotlin-star-classifier-overloads', {
    [first]: `package one
fun Factory(size: Int) = size
fun Same(size: Int) = size
fun Unmatched(size: Int) = size`,
    [other]: `package two
fun Factory(left: Int, right: Int) = left + right
fun Same(size: Int) = size`,
    [caller]: `package app
import one.*
import two.*
interface Factory
interface Same
interface Unmatched
fun pickOne() = Factory(1)
fun pickTwo() = Factory(1, 2)
fun ambiguous() = Same(1)
fun noMatch() = Unmatched(1, 2)`,
  });

  it('selects each applicable star overload and refuses ambiguous or inapplicable factories', () => {
    const calls = getRelationships(fixture(), 'CALLS').filter(
      (edge) => edge.sourceFilePath === caller,
    );
    expect(calls.map((edge) => [edge.source, edge.target, edge.targetFilePath]).sort()).toEqual([
      ['pickOne', 'Factory', first],
      ['pickTwo', 'Factory', other],
    ]);
  });
});

it('keeps function values with the SAM and passes plain values to a star factory', async () => {
  await assertCachedCalls(
    {
      'Factory.kt': `package makers
fun Format(value: Any) = value`,
      'Bases.kt': `package app
open class Base
interface Label
open class Round : Base()
open class Callable : (Int) -> Int { override fun invoke(x: Int) = x }
interface Operation : (Int) -> Int`,
      'Use.kt': `package app
import makers.*
fun interface Format { fun render(value: Int): Int }
class Request
class Message : Base()
class Labelled : Base(), Label
class Other : Round()
class Inherited : Callable()
class Transform : Operation { override fun invoke(x: Int) = x }
fun fromBase(input: Message) = Format(input)
fun fromSeveral(input: Labelled) = Format(input)
fun fromTransitive(input: Other) = Format(input)
fun fromInherited(input: Inherited) = Format(input)
fun fromOperation(input: Transform) = Format(input)
class Mapper : (Int) -> Int { override fun invoke(x: Int) = x }
typealias Callback = (Int) -> Int
fun fromRequest(input: Request) = Format(input)
fun fromBuilder(input: StringBuilder) = Format(input)
fun fromLocal(): Any { val input = StringBuilder(); return Format(input) }
fun fromFunction(input: (Int) -> Int) = Format(input)
fun fromAlias(input: Callback) = Format(input)
fun fromMapper(input: Mapper) = Format(input)
fun fromLambda() = Format { it }`,
      'Shadow.kt': `package other
import makers.*
fun interface Format { fun render(value: Int): Int }
class StringBuilder : (Int) -> Int { override fun invoke(x: Int) = x }
fun shadow(input: StringBuilder) = Format(input)`,
    },
    [
      'Function:Use.kt:fromRequest#1~Request -> Function:Factory.kt:Format#1~Any',
      'Function:Use.kt:fromBase#1~Message -> Function:Factory.kt:Format#1~Any',
      'Function:Use.kt:fromSeveral#1~Labelled -> Function:Factory.kt:Format#1~Any',
      'Function:Use.kt:fromTransitive#1~Other -> Function:Factory.kt:Format#1~Any',
      'Function:Use.kt:fromBuilder#1~StringBuilder -> Function:Factory.kt:Format#1~Any',
      'Function:Use.kt:fromLocal#0 -> Function:Factory.kt:Format#1~Any',
    ],
  );
}, 120_000);

it('distinguishes enum factories and annotation constructors on replay', async () => {
  await assertCachedCalls(
    {
      'Factory.kt': `package makers
fun Tint(code: Int) = code
fun Label() = 1
fun Shade(code: Int) = code
fun Badge(label: String) = label
fun Badge(id: Int) = id`,
      'Use.kt': `package app
import makers.*
enum class Tint(val code: Int) { BLUE(1) }
enum class Label { SHORT }
enum class Shade { PALE;
    companion object { operator fun invoke(label: String) = label }
}
annotation class Badge(val id: Int)
fun tintFactory() = Tint(3)
fun labelFactory() = Label()
fun shadeFactory() = Shade(1)
fun shadeCompanion() = Shade("blue")
fun badgeFactory() = Badge(label = "new")
fun annotation() = Badge(id = 1)`,
    },
    [
      'Function:Use.kt:tintFactory#0 -> Function:Factory.kt:Tint#1~Int',
      'Function:Use.kt:labelFactory#0 -> Function:Factory.kt:Label#0',
      'Function:Use.kt:shadeFactory#0 -> Function:Factory.kt:Shade#1~Int',
      'Function:Use.kt:shadeCompanion#0 -> Method:Use.kt:Shade.invoke#1',
      'Function:Use.kt:badgeFactory#0 -> Function:Factory.kt:Badge#1~String',
      'Function:Use.kt:annotation#0 -> Class:Use.kt:Badge',
    ],
  );
}, 120_000);

describe('Kotlin classifier worker facts', () => {
  const file = 'src/main/kotlin/app/ClassifierShapes.kt';
  afterEach(() => setKotlinClassifierEntries(file, []));

  it('preserves constructor alternatives across serialization and drops proof missing from an older carrier', () => {
    const source = [
      'interface Marker',
      'fun interface Mapper { fun map(value: Int): String }',
      'class Empty',
      'class Fixed(val value: Int, val optional: String = "")',
      'class Many(val first: String, vararg val values: Int)',
      'class Secondary { constructor(a: Int, b: Int) {} ; constructor(a: String) {} }',
      'class WithCompanion { companion object { operator fun invoke(value: Int): Int = value } }',
      'abstract class Parent',
      'interface Ordinary { fun map(value: Int): String }',
      'class WithConstants(val id: Int) { companion object { const val DEFAULT = 1 } }',
      'enum class Flags { ON; companion object { operator fun invoke(code: Int) = ON } }',
      'enum class EmptyEnum',
      'annotation class Tag(val size: Int = 0)',
    ].join('\n');
    emitKotlinScopeCaptures(source, file);
    const payload = JSON.parse(JSON.stringify(collectKotlinCaptureSideChannel(file)));
    setKotlinClassifierEntries(file, []);
    applyKotlinCaptureSideChannel({ filePath: file, captureSideChannel: payload } as ParsedFile);
    const byLine = Object.fromEntries(
      getKotlinClassifierEntries(file).map(([position, shapes]) => [
        position.split(':')[0],
        shapes,
      ]),
    );
    expect(byLine).toEqual({
      1: [],
      2: [{ min: 1, max: 1, names: ['function'], sam: true }],
      3: [{ min: 0, max: 0, names: [] }],
      4: [
        {
          min: 1,
          max: 2,
          names: ['value', 'optional'],
          requiredNames: ['value'],
          parameterTypes: ['Int', 'String'],
        },
      ],
      5: [
        {
          min: 1,
          names: ['first', 'values'],
          requiredNames: ['first'],
          parameterTypes: ['String', 'Int'],
          variadic: { index: 1, name: 'values' },
        },
      ],
      6: [
        { min: 2, max: 2, names: ['a', 'b'], parameterTypes: ['Int', 'Int'] },
        { min: 1, max: 1, names: ['a'], parameterTypes: ['String'] },
      ],
      7: [
        { min: 0, max: 0, names: [] },
        { min: 1, max: 1, names: ['value'], parameterTypes: ['Int'], invokeAt: '7:41' },
      ],
      8: [{ min: 0, max: 0, names: [] }],
      9: [],
      10: [{ min: 1, max: 1, names: ['id'], parameterTypes: ['Int'] }],
      11: [{ min: 1, max: 1, names: ['code'], parameterTypes: ['Int'], invokeAt: '11:42' }],
      12: [],
      13: [{ min: 0, max: 1, names: ['size'], parameterTypes: ['Int'] }],
    });
    expect(payload.lambdaTypes.declarations.map(([at]: [string]) => at.split(':')[0])).toEqual([
      '2',
    ]);
    delete payload.classifiers;
    applyKotlinCaptureSideChannel({ filePath: file, captureSideChannel: payload } as ParsedFile);
    expect(getKotlinClassifierEntries(file)).toEqual([]);
  });
});

it('selects sealed companion operators ahead of wildcard factories on replay', async () => {
  await assertCachedCalls(
    {
      'Factory.kt': `package makers
fun Token(code: Int) = code
fun Token() = 123
fun Plain() = 0`,
      'Use.kt': `package app
import makers.*
sealed class Token {
    companion object { operator fun invoke(label: String): String = label }
}
sealed class Plain
fun text() = Token("red")
fun number() = Token(2)
fun fallback() = Token()
fun plain() = Plain()`,
    },
    [
      'Function:Use.kt:fallback#0 -> Function:Factory.kt:Token#0',
      'Function:Use.kt:number#0 -> Function:Factory.kt:Token#1~Int',
      'Function:Use.kt:plain#0 -> Function:Factory.kt:Plain#0',
      'Function:Use.kt:text#0 -> Method:Use.kt:Token.invoke#1',
    ],
  );
}, 120_000);

it('propagates the selected sealed companion result into enclosing calls and aliases', async () => {
  await assertCachedCalls(
    {
      'Event.kt': `package direct
sealed class Event {
    companion object {
        operator fun invoke(label: String): String = label
        operator fun invoke(code: Int): Int = code
    }
}
fun Event(enabled: Boolean): Boolean = enabled
fun consume(v: Int) = 1
fun consume(v: String) = 2
fun consume(v: Event) = 3
fun consume(v: Boolean) = 4
fun flag() = consume(Event(true))
fun text() = consume(Event("red"))
fun number() = consume(Event(4))
fun named() = consume(Event(label = "blue"))`,
      'Use.kt': `package client
import direct.Event as Signal
fun explicit() = Signal("ok")
fun integer() = Signal(1)
fun flag() = Signal(false)
fun invalid() = Signal()
fun wrong() = Signal(size = 1)`,
    },
    [
      'Function:Event.kt:flag#0 -> Function:Event.kt:Event#1~Boolean',
      'Function:Event.kt:flag#0 -> Function:Event.kt:consume#1~Boolean',
      'Function:Event.kt:named#0 -> Function:Event.kt:consume#1~String',
      'Function:Event.kt:named#0 -> Method:Event.kt:Event.invoke#1~String',
      'Function:Event.kt:number#0 -> Function:Event.kt:consume#1~Int',
      'Function:Event.kt:number#0 -> Method:Event.kt:Event.invoke#1~Int',
      'Function:Event.kt:text#0 -> Function:Event.kt:consume#1~String',
      'Function:Event.kt:text#0 -> Method:Event.kt:Event.invoke#1~String',
      'Function:Use.kt:explicit#0 -> Method:Event.kt:Event.invoke#1~String',
      'Function:Use.kt:flag#0 -> Function:Event.kt:Event#1~Boolean',
      'Function:Use.kt:integer#0 -> Method:Event.kt:Event.invoke#1~Int',
    ],
  );
}, 120_000);

it('dispatches on the sealed companion result for immediate and assigned receivers', async () => {
  await assertCachedCalls(
    {
      'Make.kt': `package demo
class Receipt { fun persist() = 2 }
class Response {
    fun persist() = 0
    fun next(): Receipt = Receipt()
}
sealed class Make {
    companion object { operator fun invoke(x: String): Response = Response() }
    fun persist() = 1
}
fun chain() = Make("ok").next().persist()
fun direct() = Make("ok").persist()
fun local() { val obj = Make("ok"); obj.persist() }`,
    },
    [
      'Function:Make.kt:chain#0 -> Method:Make.kt:Make.invoke#1',
      'Function:Make.kt:chain#0 -> Method:Make.kt:Receipt.persist#0',
      'Function:Make.kt:chain#0 -> Method:Make.kt:Response.next#0',
      'Function:Make.kt:direct#0 -> Method:Make.kt:Make.invoke#1',
      'Function:Make.kt:direct#0 -> Method:Make.kt:Response.persist#0',
      'Function:Make.kt:local#0 -> Method:Make.kt:Make.invoke#1',
      'Function:Make.kt:local#0 -> Method:Make.kt:Response.persist#0',
      'Method:Make.kt:Make.invoke#1 -> Class:Make.kt:Response',
      'Method:Make.kt:Response.next#0 -> Class:Make.kt:Receipt',
    ],
  );
}, 120_000);
