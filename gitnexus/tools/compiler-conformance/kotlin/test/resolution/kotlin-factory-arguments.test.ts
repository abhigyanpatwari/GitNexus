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

it('compares each vararg element before choosing a constructor over a wildcard factory', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package app
class C(vararg xs: String)
class P(val prefix: String, vararg xs: String, val tail: Int = 1)
class Q(vararg xs: String, val done: () -> Int)
class D {
  constructor(vararg xs: String)
}`,
      'Factory.kt': `package factory
fun C(x: Int) = 1
fun C(x: String, y: Int) = 2
fun P(prefix: String, x: String, y: Int) = 3
fun Q(x: Int, done: () -> Int) = 4
fun D(x: Int) = 5`,
      'Build.kt': `package app
import factory.*
fun single() = C(1)
fun many() = C("x", 1)
fun prefix() = P("a", "b", 2)
fun callback() = Q(1) { 2 }
fun secondary() = D(1)
fun zero() = C()
fun strings() = C("x", "y")
fun valid() = P("a", "b", "c")
fun skip() = P("a", tail = 5)
fun complete() = Q("a") { 2 }
fun array(a: Array<String>) = C(*a)`,
    },
    [
      'Function:Build.kt:array#1~Array -> Class:Api.kt:C',
      'Function:Build.kt:callback#0 -> Function:Factory.kt:Q#2~Int,() -> Int',
      'Function:Build.kt:complete#0 -> Class:Api.kt:Q',
      'Function:Build.kt:many#0 -> Function:Factory.kt:C#2~String,Int',
      'Function:Build.kt:prefix#0 -> Function:Factory.kt:P#3~String,String,Int',
      'Function:Build.kt:secondary#0 -> Function:Factory.kt:D#1~Int',
      'Function:Build.kt:single#0 -> Function:Factory.kt:C#1~Int',
      'Function:Build.kt:skip#0 -> Class:Api.kt:P',
      'Function:Build.kt:strings#0 -> Class:Api.kt:C',
      'Function:Build.kt:valid#0 -> Class:Api.kt:P',
      'Function:Build.kt:zero#0 -> Class:Api.kt:C',
    ],
  );
}, 120_000);

it('keeps a trailing lambda out of a variadic parameter and checks a parenthesized lambda', async () => {
  await assertCachedCalls(
    {
      'Types.kt': `package validate
class A(vararg val names: String)
class B(vararg val callbacks: () -> Int)
class Named(val name: String = "a", vararg val tags: String)
class Implicit(vararg val docs: String, val marker: Boolean = false)
class Default(val n: Int = 1, val tail: () -> Int)
class Trailing(vararg val names: String, val result: () -> Int)`,
      'Factories.kt': `package binder
fun A(value: () -> Int) = 1
fun B(value: () -> Int) = 2
fun Named(vararg tags: Int) = 3
fun Implicit(a: Int, marker: Boolean) = 4
fun Default(a: String, tail: () -> Int) = 5
fun Trailing(x: Int, result: () -> Int) = 6`,
      'Calls.kt': `package validate
import binder.*
fun a() = A { 1 }
fun b() = B { 2 }
fun c(values: IntArray) = Named(tags = *values)
fun d() = Implicit(1, marker = true)
fun e() = Default { 3 }
fun f() = Trailing(1) { 2 }
fun g() = Trailing("a", "b") { 3 }
fun h() = A({ 1 })`,
    },
    [
      'Function:Calls.kt:a#0 -> Function:Factories.kt:A#1~() -> Int',
      'Function:Calls.kt:b#0 -> Function:Factories.kt:B#1~() -> Int',
      'Function:Calls.kt:c#1~IntArray -> Function:Factories.kt:Named~Int',
      'Function:Calls.kt:d#0 -> Function:Factories.kt:Implicit#2~Int,Boolean',
      'Function:Calls.kt:e#0 -> Class:Types.kt:Default',
      'Function:Calls.kt:f#0 -> Function:Factories.kt:Trailing#2~Int,() -> Int',
      'Function:Calls.kt:g#0 -> Class:Types.kt:Trailing',
      'Function:Calls.kt:h#0 -> Function:Factories.kt:A#1~() -> Int',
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

it('imports a classifier and its sibling factories together under the original name and an alias', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package api
class Packet(val n: Int) {
   fun read() = 1
}
fun Packet(s: String) = 2
fun Packet(d: Double) = 3
class Lone(val n: Int)
fun Lone(s: String) = 4`,
      'Use.kt': `package client
import api.Packet
import api.Lone
fun build() = Packet(1)
fun text() = Packet("a")
fun dbl() = Packet(1.0)
fun member(p: Packet) = p.read()
fun lone() = Lone(1)
fun single() = Lone("a")`,
      'Alias.kt': `package user
import api.Packet as P
fun build() = P(1)
fun text() = P("a")
fun dbl() = P(1.0)
fun member(p: P) = p.read()`,
    },
    [
      'Function:Alias.kt:build#0 -> Class:Api.kt:Packet',
      'Function:Alias.kt:dbl#0 -> Function:Api.kt:Packet#1~Double',
      'Function:Alias.kt:member#1~P -> Method:Api.kt:Packet.read#0',
      'Function:Alias.kt:text#0 -> Function:Api.kt:Packet#1~String',
      'Function:Use.kt:build#0 -> Class:Api.kt:Packet',
      'Function:Use.kt:dbl#0 -> Function:Api.kt:Packet#1~Double',
      'Function:Use.kt:lone#0 -> Class:Api.kt:Lone',
      'Function:Use.kt:member#1~Packet -> Method:Api.kt:Packet.read#0',
      'Function:Use.kt:single#0 -> Function:Api.kt:Lone#1~String',
      'Function:Use.kt:text#0 -> Function:Api.kt:Packet#1~String',
    ],
  );
}, 120_000);

it('uses the constructor or a same-arity imported factory to type nested calls', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package nested
class Packet(val n: Int)
fun Packet(s: String): String = s
fun Packet(x: Double): Double = x
class Lone(val n: Int)
fun Lone(s: String): String = s
class Sink {
    fun accept(x: Packet) = 1
    fun accept(x: String) = 2
    fun accept(x: Double) = 3
    fun accept(x: Lone) = 4
}`,
      'Use.kt': `package source
import nested.Packet
import nested.Lone
import nested.Sink
fun packet(s: Sink) = s.accept(Packet(1))
fun lone(s: Sink) = s.accept(Lone(1))
fun string(s: Sink) = s.accept(Lone("x"))`,
    },
    [
      'Function:Use.kt:lone#1~Sink -> Class:Api.kt:Lone',
      'Function:Use.kt:lone#1~Sink -> Method:Api.kt:Sink.accept#1~Lone',
      'Function:Use.kt:packet#1~Sink -> Class:Api.kt:Packet',
      'Function:Use.kt:packet#1~Sink -> Method:Api.kt:Sink.accept#1~Packet',
      'Function:Use.kt:string#1~Sink -> Function:Api.kt:Lone#1~String',
      'Function:Use.kt:string#1~Sink -> Method:Api.kt:Sink.accept#1~String',
    ],
  );
}, 120_000);

it('imports both the interface and overloaded factories with and without an alias', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package iface
interface Node { fun read(): Int }
fun Node(s: String) = 1
fun Node(x: Int) = 2`,
      'Use.kt': `package from
import iface.Node
fun use(n: Node) = n.read()
fun build() = Node(1)
fun make() = Node("a")`,
      'Alias.kt': `package afrom
import iface.Node as N
fun use(n: N) = n.read()
fun build() = N(1)
fun make() = N("a")`,
    },
    [
      'Function:Alias.kt:build#0 -> Function:Api.kt:Node#1~Int',
      'Function:Alias.kt:make#0 -> Function:Api.kt:Node#1~String',
      'Function:Alias.kt:use#1~N -> Method:Api.kt:Node.read#0',
      'Function:Use.kt:build#0 -> Function:Api.kt:Node#1~Int',
      'Function:Use.kt:make#0 -> Function:Api.kt:Node#1~String',
      'Function:Use.kt:use#1~Node -> Method:Api.kt:Node.read#0',
    ],
  );
}, 120_000);

it('falls back to a sibling function only when the imported constructor is inapplicable', async () => {
  await assertCachedCalls(
    {
      'Types.kt': `package lib
class convert(val raw: String)
class Parse(val value: Int)
class Maker
class Prefer(val value: String)`,
      'Local.kt': `package p
fun convert(value: Int) = value + 1
fun read(value: String) = value
fun Maker(flag: Boolean) = flag
fun Prefer(value: String) = value`,
      'Use.kt': `package p
import lib.convert
import lib.Parse as read
import lib.Maker
import lib.Prefer
fun number() = convert(1)
fun word() = convert("ok")
fun direct() = read("text")
fun aliased() = read(7)
fun bool() = Maker(true)
fun noarg() = Maker()
fun prefer() = Prefer("x")`,
    },
    [
      'Function:Use.kt:aliased#0 -> Class:Types.kt:Parse',
      'Function:Use.kt:bool#0 -> Function:Local.kt:Maker#1~Boolean',
      'Function:Use.kt:direct#0 -> Function:Local.kt:read#1~String',
      'Function:Use.kt:noarg#0 -> Class:Types.kt:Maker',
      'Function:Use.kt:number#0 -> Function:Local.kt:convert#1~Int',
      'Function:Use.kt:prefer#0 -> Class:Types.kt:Prefer',
      'Function:Use.kt:word#0 -> Class:Types.kt:convert',
    ],
  );
}, 120_000);
