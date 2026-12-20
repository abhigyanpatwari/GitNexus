import { it } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('selects mutable collection extensions and preserves iterable elements on replay', async () => {
  await assertCachedCalls(
    {
      'Ext.kt': `package demo
class Item { fun runTask() = 0 }
fun Collection<Item>.choose() = 1
@JvmName("chooseMutable")
fun MutableCollection<Item>.choose() = 2
fun Iterable<Item>.firstTag() = 3
fun MutableIterable<Item>.mutableTag() = 4
fun Collection<Item>.parentTag() = 5
fun MutableCollection<Any>.appendTag() = 6
fun MutableIterable<Any>.widenIter() = 7`,
      'Use.kt': `package demo
fun direct(xs: MutableCollection<Item>) = xs.choose()
fun parent(xs: MutableCollection<Item>) = xs.parentTag()
fun root(xs: MutableCollection<Item>) = xs.firstTag()
fun list(xs: MutableList<Item>) = xs.choose()
fun set(xs: MutableSet<Item>) = xs.choose()
fun array(xs: ArrayList<Item>) = xs.choose()
fun iter(xs: MutableIterable<Item>) = xs.firstTag()
fun base(xs: MutableCollection<Item>) = xs.mutableTag()
fun readOnly(xs: List<Item>) = xs.choose()
fun traverse(xs: MutableCollection<Item>) { for (v in xs) v.runTask() }
fun via(xs: MutableIterable<Item>) { for (v in xs) v.runTask() }
fun wider(xs: MutableList<Item>) = xs.widenIter()
fun typed(xs: kotlin.collections.MutableCollection<Item>) = xs.choose()`,
      'Invalid.kt': `package demo
fun bad(xs: MutableCollection<Item>) = xs.appendTag()
fun immutable(xs: List<Item>) = xs.mutableTag()`,
    },
    [
      'Function:Use.kt:array#1~ArrayList -> Function:Ext.kt:choose#0~receiver:MutableCollection<Item>',
      'Function:Use.kt:base#1~MutableCollection -> Function:Ext.kt:mutableTag#0~receiver:MutableIterable<Item>',
      'Function:Use.kt:direct#1~MutableCollection -> Function:Ext.kt:choose#0~receiver:MutableCollection<Item>',
      'Function:Use.kt:iter#1~MutableIterable -> Function:Ext.kt:firstTag#0~receiver:Iterable<Item>',
      'Function:Use.kt:list#1~MutableList -> Function:Ext.kt:choose#0~receiver:MutableCollection<Item>',
      'Function:Use.kt:parent#1~MutableCollection -> Function:Ext.kt:parentTag#0~receiver:Collection<Item>',
      'Function:Use.kt:readOnly#1~List -> Function:Ext.kt:choose#0~receiver:Collection<Item>',
      'Function:Use.kt:root#1~MutableCollection -> Function:Ext.kt:firstTag#0~receiver:Iterable<Item>',
      'Function:Use.kt:set#1~MutableSet -> Function:Ext.kt:choose#0~receiver:MutableCollection<Item>',
      'Function:Use.kt:traverse#1~MutableCollection -> Method:Ext.kt:Item.runTask#0',
      'Function:Use.kt:typed#1~kotlin -> Function:Ext.kt:choose#0~receiver:MutableCollection<Item>',
      'Function:Use.kt:via#1~MutableIterable -> Method:Ext.kt:Item.runTask#0',
      'Function:Use.kt:wider#1~MutableList -> Function:Ext.kt:widenIter#0~receiver:MutableIterable<Any>',
    ],
  );
}, 120_000);

it('respects collection variance and the most specific applicable extension', async () => {
  await assertCachedCalls(
    {
      'Ext.kt': `package api
open class Shape
class Circle : Shape()
class Square : Shape()
fun List<Any>.consume() = 1
fun List<Any?>.nullableAny() = 2
fun List<Shape>.draw() = 3
fun List<Shape?>.drawNullable() = 4
fun List<Number>.readNumbers() = 5
fun Iterable<Shape>.enumerate() = 6
fun Collection<String?>.labels() = 7
fun MutableList<Shape>.change() = 8
fun Array<Shape>.replace() = 9
fun Map<String,Shape>.valuesTag() = 10
fun Map<Any,Shape>.keysTag() = 11
fun List<List<Shape>>.rows() = 12
fun List<MutableList<Shape>>.edits() = 13
fun Set<Shape>.show() = 14
fun Sequence<Number>.numbers() = 15
fun MutableMap<String,Shape>.putShape() = 16
fun List<Shape>.bestTag() = 17
fun List<Shape?>.maybeTag() = 18
fun List<Number>.numberTag() = 19
fun List<Any>.ranked() = 20`,
      'Uses.kt': `package api
fun List<Circle>.bestTag() = 20
fun List<Circle>.maybeTag() = 21
fun List<Int>.numberTag() = 22
fun <T> List<T>.ranked() = 23
fun text(a: List<String>) = a.consume()
fun nullableAny(a: List<String?>) = a.nullableAny()
fun projected(a: List<*>) = a.nullableAny()
fun sub(a: List<Circle>) = a.draw()
fun subNull(a: List<Circle?>) = a.drawNullable()
fun plainToNull(a: List<Circle>) = a.drawNullable()
fun number(a: List<Int>) = a.readNumbers()
fun fromMutable(a: MutableList<Circle>) = a.enumerate()
fun label(a: List<String>) = a.labels()
fun same(a: MutableList<Shape>) = a.change()
fun value(a: Map<String,Circle>) = a.valuesTag()
fun nested(a: List<List<Circle>>) = a.rows()
fun set(a: Set<Circle>) = a.show()
fun seq(a: Sequence<Double>) = a.numbers()
fun mostSpecific(a: List<Circle>) = a.bestTag()
fun mostSpecificNull(a: List<Circle>) = a.maybeTag()
fun mostSpecificNumber(a: List<Int>) = a.numberTag()
fun preferConcrete(a: List<Int>) = a.ranked()`,
      'Bad.kt': `package api
fun maybe(a: List<String?>) = a.consume()
fun star(a: List<*>) = a.consume()
fun other(a: List<String>) = a.draw()
fun badNull(a: List<Circle?>) = a.draw()
fun unsigned(a: List<UInt>) = a.readNumbers()
fun mutable(a: MutableList<Circle>) = a.change()
fun array(a: Array<Circle>) = a.replace()
fun keys(a: Map<String,Circle>) = a.keysTag()
fun inner(a: List<MutableList<Circle>>) = a.edits()
fun map(a: MutableMap<String,Circle>) = a.putShape()`,
    },
    [
      'Function:Uses.kt:text#1~List -> Function:Ext.kt:consume#0~receiver:List<Any>',
      'Function:Uses.kt:nullableAny#1~List -> Function:Ext.kt:nullableAny#0~receiver:List<Any?>',
      'Function:Uses.kt:projected#1~List -> Function:Ext.kt:nullableAny#0~receiver:List<Any?>',
      'Function:Uses.kt:sub#1~List -> Function:Ext.kt:draw#0~receiver:List<Shape>',
      'Function:Uses.kt:subNull#1~List -> Function:Ext.kt:drawNullable#0~receiver:List<Shape?>',
      'Function:Uses.kt:plainToNull#1~List -> Function:Ext.kt:drawNullable#0~receiver:List<Shape?>',
      'Function:Uses.kt:number#1~List -> Function:Ext.kt:readNumbers#0~receiver:List<Number>',
      'Function:Uses.kt:fromMutable#1~MutableList -> Function:Ext.kt:enumerate#0~receiver:Iterable<Shape>',
      'Function:Uses.kt:label#1~List -> Function:Ext.kt:labels#0~receiver:Collection<String?>',
      'Function:Uses.kt:same#1~MutableList -> Function:Ext.kt:change#0~receiver:MutableList<Shape>',
      'Function:Uses.kt:value#1~Map -> Function:Ext.kt:valuesTag#0~receiver:Map<String,Shape>',
      'Function:Uses.kt:nested#1~List -> Function:Ext.kt:rows#0~receiver:List<List<Shape>>',
      'Function:Uses.kt:set#1~Set -> Function:Ext.kt:show#0~receiver:Set<Shape>',
      'Function:Uses.kt:seq#1~Sequence -> Function:Ext.kt:numbers#0~receiver:Sequence<Number>',
      'Function:Uses.kt:mostSpecific#1~List -> Function:Uses.kt:bestTag#0~receiver:List<Circle>',
      'Function:Uses.kt:mostSpecificNull#1~List -> Function:Uses.kt:maybeTag#0~receiver:List<Circle>',
      'Function:Uses.kt:mostSpecificNumber#1~List -> Function:Uses.kt:numberTag#0~receiver:List<Int>',
      'Function:Uses.kt:preferConcrete#1~List -> Function:Ext.kt:ranked#0~receiver:List<Any>',
    ],
  );
}, 120_000);

it('keeps the declared iterable owner separate from the factory type arguments on replay', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package api
class Holder<T> { fun accept() = 1 }
class Rows<T>(private val values: List<Holder<T>>) : Iterable<Holder<T>> by values
class Maybe<T>(private val values: List<List<T?>>) : Iterable<List<T ?>> by values
class Direct<T>(private val values: List<T>) : Iterable<T> by values
class User`,
      'Factory.kt': `package client
import api.Rows
import api.Maybe
import api.Direct
class Holder<T> { fun accept() = 0 }
class User { fun submit() = 2 }
fun rows(): Rows<String> = Rows(emptyList())
fun group(): Maybe<User> = Maybe(emptyList())
fun direct(): Direct<User> = Direct(emptyList())
fun List<User?>.nullable() = 3
fun local(input: Rows<String>) { for (item in input) item.accept() }`,
      'Use.kt': `package consumer
import client.rows
import client.group
import client.direct
import client.nullable
class Holder<T> { fun accept() = 0 }
class User { fun submit() = 0 }
fun test() { for (item in rows()) item.accept() }
fun nullable() { for (item in group()) item.nullable() }
fun directCall() { for (item in direct()) item.submit() }`,
    },
    [
      'Function:Factory.kt:direct#0 -> Class:Api.kt:Direct',
      'Function:Factory.kt:group#0 -> Class:Api.kt:Maybe',
      'Function:Factory.kt:local#1~Rows -> Method:Api.kt:Holder.accept#0',
      'Function:Factory.kt:rows#0 -> Class:Api.kt:Rows',
      'Function:Use.kt:directCall#0 -> Function:Factory.kt:direct#0',
      'Function:Use.kt:directCall#0 -> Method:Factory.kt:User.submit#0',
      'Function:Use.kt:nullable#0 -> Function:Factory.kt:group#0',
      'Function:Use.kt:nullable#0 -> Function:Factory.kt:nullable#0~receiver:List<User?>',
      'Function:Use.kt:test#0 -> Function:Factory.kt:rows#0',
      'Function:Use.kt:test#0 -> Method:Api.kt:Holder.accept#0',
    ],
  );
}, 120_000);

it('keeps fixed and supplied names in their own scopes inside nested collection elements on replay', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package lib
class Token
class Row<T>(private val data: List<Map<Token, T>>) : Iterable<Map<Token, T>> by data
class Wrappers<T>(private val data: List<List<Holder<T>>>) : Iterable<List<Holder<T>>> by data
class Holder<T>`,
      'Factory.kt': `package factory
import lib.Row
import lib.Wrappers
class Token
class Holder<T>
class Item
fun rows(): Row<Item> = Row(emptyList())
fun wrap(): Wrappers<Item> = Wrappers(emptyList())`,
      'Use.kt': `package invoke
import factory.Item
import lib.Token
import lib.Holder
import factory.wrap
import factory.rows
fun Map<Token,Item>.ok() = 1
fun List<Holder<Item>>.nested() = 2
fun consume() { for (item in rows()) item.ok() }
fun visit() { for (item in wrap()) item.nested() }`,
      'Wrong.kt': `package factory
fun Map<Token,Item>.bad() = 1
fun List<Holder<Item>>.invalid() = 2
fun wrong() { for (item in rows()) item.bad() }
fun decoy() { for (item in wrap()) item.invalid() }`,
    },
    [
      'Function:Factory.kt:rows#0 -> Class:Api.kt:Row',
      'Function:Factory.kt:wrap#0 -> Class:Api.kt:Wrappers',
      'Function:Use.kt:consume#0 -> Function:Factory.kt:rows#0',
      'Function:Use.kt:consume#0 -> Function:Use.kt:ok#0~receiver:Map<Token,Item>',
      'Function:Use.kt:visit#0 -> Function:Factory.kt:wrap#0',
      'Function:Use.kt:visit#0 -> Function:Use.kt:nested#0~receiver:List<Holder<Item>>',
      'Function:Wrong.kt:decoy#0 -> Function:Factory.kt:wrap#0',
      'Function:Wrong.kt:wrong#0 -> Function:Factory.kt:rows#0',
    ],
  );
}, 120_000);

it('substitutes nested iterable elements in the argument scope on replay', async () => {
  await assertCachedCalls(
    {
      'Models.kt': `package api
class User
class Rows<T>(private val groups: List<List<T>>) : Iterable<List<T>> by groups
class Maybe<T>(private val groups: List<List<T?>>) : Iterable<List<T?>> by groups
class Tuples<A,B>(private val data: List<Map<A,List<B>>>) : Iterable<Map<A,List<B>>> by data
fun rows(): Rows<User> = Rows(emptyList())
fun List<User>.mark() = 1
fun List<User?>.possible() = 2
fun Map<String,List<User>>.display() = 3`,
      'Use.kt': `package main
import api.User
import api.Rows
import api.Maybe
import api.Tuples
import api.rows
import api.mark
import api.possible
import api.display
fun nested(r: Rows<User>){ for (row in r) row.mark() }
fun nestedCall(){ for (row in rows()) row.mark() }
fun maybe(r: Maybe<User>){ for (row in r) row.possible() }
fun several(r: Tuples<String, User>){ for (item in r) item.display() }`,
      'Decoy.kt': `package other
import api.Rows
import api.mark
class User
fun wrong(r: Rows<User>) { for (row in r) row.mark() }`,
    },
    [
      'Function:Models.kt:rows#0 -> Class:Models.kt:Rows',
      'Function:Use.kt:nested#1~Rows -> Function:Models.kt:mark#0~receiver:List<User>',
      'Function:Use.kt:nestedCall#0 -> Function:Models.kt:rows#0',
      'Function:Use.kt:nestedCall#0 -> Function:Models.kt:mark#0~receiver:List<User>',
      'Function:Use.kt:maybe#1~Maybe -> Function:Models.kt:possible#0~receiver:List<User?>',
      'Function:Use.kt:several#1~Tuples -> Function:Models.kt:display#0~receiver:Map<String,List<User>>',
    ],
  );
}, 120_000);

it('checks numeric and non-null bounds on star-projected collection receivers', async () => {
  await assertCachedCalls(
    {
      'Shapes.kt': `package bounded
class Label
fun <T : Any> List<T>.nonNullItems() = 1
fun <T : Any> List<T?>.nullableItems() = 2
fun <T : Number> Iterable<T>.sumTag() = 3
fun <T> List<T>.anyItems() = 4`,
      'Uses.kt': `package bounded
fun concrete(a: List<Label>) = a.nonNullItems()
fun nullable(a: List<Label?>) = a.nullableItems()
fun captured(a: List<*>) = a.anyItems()
fun nullableStar(a: List<*>) = a.nullableItems()
fun numbers(a: List<Int>) = a.sumTag()
fun doubles(a: List<Double>) = a.sumTag()`,
      'Rejected.kt': `package bounded
fun unknown(a: List<*>) = a.nonNullItems()
fun optional(a: List<Label?>) = a.nonNullItems()
fun unknownNumber(a: List<*>) = a.sumTag()
fun unsignedNumber(a: List<UInt>) = a.sumTag()
fun nullableNumber(a: List<Int?>) = a.sumTag()
fun letter(a: List<Char>) = a.sumTag()
fun label(a: List<Label>) = a.sumTag()`,
    },
    [
      'Function:Uses.kt:captured#1~List -> Function:Shapes.kt:anyItems#0~receiver:List<T>',
      'Function:Uses.kt:concrete#1~List -> Function:Shapes.kt:nonNullItems#0~receiver:List<T>',
      'Function:Uses.kt:doubles#1~List -> Function:Shapes.kt:sumTag#0~receiver:Iterable<T>',
      'Function:Uses.kt:nullable#1~List -> Function:Shapes.kt:nullableItems#0~receiver:List<T?>',
      'Function:Uses.kt:nullableStar#1~List -> Function:Shapes.kt:nullableItems#0~receiver:List<T?>',
      'Function:Uses.kt:numbers#1~List -> Function:Shapes.kt:sumTag#0~receiver:Iterable<T>',
    ],
  );
}, 120_000);

it('binds generic collection receivers and keeps bounds and concrete overloads on replay', async () => {
  await assertCachedCalls(
    {
      'Extensions.kt': `package api
open class Item
class Part : Item()
class Other
fun <T> List<T>.tag() = 1
fun <T> Iterable<T>.describeTag() = 2
fun <T : Item> List<T>.bounded() = 3
fun <T> Map<T,T>.same() = 4
fun <K, V> Map<K,V>.pair() = 5
fun <T> List<T?>.nullable() = 6
fun <T> List<List<T>>.nested() = 7
fun <T> List<T>.over() = 8
fun <T> List<T>.stars() = 11
fun <T> List<T>.checked() where T : Item = 12`,
      'Main.kt': `package api
fun List<Item>.over() = 10
fun simple(a: List<Item>) = a.tag()
fun builtIn(a: List<String>) = a.tag()
fun sub(a: MutableList<Item>) = a.describeTag()
fun bounded(a: List<Item>) = a.bounded()
fun boundedSub(a: List<Part>) = a.bounded()
fun pair(a: Map<Item,Other>) = a.pair()
fun repeat(a: Map<Item,Item>) = a.same()
fun nullable(a: List<Item?>) = a.nullable()
fun nested(a: List<List<Item>>) = a.nested()
fun choose(a: List<Item>) = a.over()
fun other(a: List<Other>) = a.over()
fun star(a: List<*>) = a.stars()
fun constrained(a: List<Item>) = a.checked()`,
      'Bad.kt': `package api
fun different(a: Map<Item,Other>) = a.same()
fun badBound(a: List<Other>) = a.bounded()
fun badWhere(a: List<Other>) = a.checked()`,
    },
    [
      'Function:Main.kt:bounded#1~List -> Function:Extensions.kt:bounded#0~receiver:List<T>',
      'Function:Main.kt:boundedSub#1~List -> Function:Extensions.kt:bounded#0~receiver:List<T>',
      'Function:Main.kt:builtIn#1~List -> Function:Extensions.kt:tag#0~receiver:List<T>',
      'Function:Main.kt:choose#1~List -> Function:Main.kt:over#0~receiver:List<Item>',
      'Function:Main.kt:constrained#1~List -> Function:Extensions.kt:checked#0~receiver:List<T>',
      'Function:Main.kt:nested#1~List -> Function:Extensions.kt:nested#0~receiver:List<List<T>>',
      'Function:Main.kt:nullable#1~List -> Function:Extensions.kt:nullable#0~receiver:List<T?>',
      'Function:Main.kt:other#1~List -> Function:Extensions.kt:over#0~receiver:List<T>',
      'Function:Main.kt:pair#1~Map -> Function:Extensions.kt:pair#0~receiver:Map<K,V>',
      'Function:Main.kt:repeat#1~Map -> Function:Extensions.kt:same#0~receiver:Map<T,T>',
      'Function:Main.kt:simple#1~List -> Function:Extensions.kt:tag#0~receiver:List<T>',
      'Function:Main.kt:star#1~List -> Function:Extensions.kt:stars#0~receiver:List<T>',
      'Function:Main.kt:sub#1~MutableList -> Function:Extensions.kt:describeTag#0~receiver:Iterable<T>',
    ],
  );
}, 120_000);

it('uses the declared custom iterable element only inside the loop', async () => {
  await assertCachedCalls(
    {
      'Models.kt': `package api
class User { fun mark() = 1 }
class Rows<T>(private val data: List<T>) : Iterable<T> by data { fun mark() = 2 }
class Groups<T>(private val data: List<User>) : Iterable<User> by data { fun mark() = 3 }
fun rows(): Rows<User> = Rows(emptyList())
fun groups(): Groups<String> = Groups(emptyList())
fun values(): List<User> = emptyList()`,
      'Calls.kt': `package use
import api.User
import api.Rows
import api.Groups
import api.rows
import api.groups
import api.values
fun cross(){ for (u in rows()) u.mark() }
fun fixed(){ for (u in groups()) u.mark() }
fun direct(r: Rows<User>){ for (u in r) u.mark() }
fun control(){ for (u in values()) u.mark() }
fun outside() = rows().mark()`,
      'Qualified.kt': `package client
class User { fun mark() = 0 }
fun remote(r: api.Rows<api.User>) { for (u in r) u.mark() }
fun local(r: api.Rows<User>) { for (u in r) u.mark() }`,
    },
    [
      'Function:Calls.kt:control#0 -> Function:Models.kt:values#0',
      'Function:Calls.kt:control#0 -> Method:Models.kt:User.mark#0',
      'Function:Calls.kt:cross#0 -> Function:Models.kt:rows#0',
      'Function:Calls.kt:cross#0 -> Method:Models.kt:User.mark#0',
      'Function:Calls.kt:direct#1~Rows -> Method:Models.kt:User.mark#0',
      'Function:Calls.kt:fixed#0 -> Function:Models.kt:groups#0',
      'Function:Calls.kt:fixed#0 -> Method:Models.kt:User.mark#0',
      'Function:Calls.kt:outside#0 -> Function:Models.kt:rows#0',
      'Function:Calls.kt:outside#0 -> Method:Models.kt:Rows.mark#0',
      'Function:Models.kt:groups#0 -> Class:Models.kt:Groups',
      'Function:Models.kt:rows#0 -> Class:Models.kt:Rows',
      'Function:Qualified.kt:remote#1~api -> Method:Models.kt:User.mark#0',
      'Function:Qualified.kt:local#1~api -> Method:Qualified.kt:User.mark#0',
    ],
  );
}, 120_000);

it('uses the declared iterator for custom classes named like built-in Kotlin collections', async () => {
  await assertCachedCalls(
    {
      'Types.kt': `package example
class Actual { fun read() = 1 }
class Decoy { fun read() = 2 }
class List<T> : Iterable<Actual> {
  override fun iterator(): Iterator<Actual> = TODO()
}
class Set<T>
fun local(xs: List<Decoy>) { for (v in xs) v.read() }
fun localProduce(): List<Decoy> = TODO()`,
      'Use.kt': `package use
import example.Decoy
import example.List
import example.localProduce
fun qualify(xs: example.List<Decoy>) { for (v in xs) v.read() }
fun imported(xs: List<Decoy>) { for (v in xs) v.read() }
fun specified(xs: kotlin.collections.List<Decoy>) { for (v in xs) v.read() }
fun fromPackage() { for (v in localProduce()) v.read() }
fun fromQualified() { for (v in producer()) v.read() }`,
      'Produce.kt': `package use
import example.Decoy
fun producer(): example.List<Decoy> = TODO()`,
      'Invalid.kt': `package use
import example.Decoy
fun bad(xs: example.Set<Decoy>) { for (v in xs) v.read() }`,
    },
    [
      'Function:Types.kt:local#1~List -> Method:Types.kt:Actual.read#0',
      'Function:Use.kt:fromPackage#0 -> Function:Types.kt:localProduce#0',
      'Function:Use.kt:fromPackage#0 -> Method:Types.kt:Actual.read#0',
      'Function:Use.kt:fromQualified#0 -> Function:Produce.kt:producer#0',
      'Function:Use.kt:fromQualified#0 -> Method:Types.kt:Actual.read#0',
      'Function:Use.kt:imported#1~List -> Method:Types.kt:Actual.read#0',
      'Function:Use.kt:qualify#1~example -> Method:Types.kt:Actual.read#0',
      'Function:Use.kt:specified#1~kotlin -> Method:Types.kt:Decoy.read#0',
    ],
  );
}, 120_000);

it('links loop argument types and member owners to the same iterator on replay', async () => {
  await assertCachedCalls(
    {
      'Types.kt': `package linked
class Actual { fun run() = 1 }
class Decoy { fun run() = 2 }
class List<T> : Iterable<Actual> { override fun iterator(): Iterator<Actual> = TODO() }
fun dispatch(x: Actual) = 1
fun dispatch(x: Decoy) = 2`,
      'Test.kt': `package linked
fun standard(xs: kotlin.collections.List<Decoy>) { for (i in xs) { dispatch(i); i.run() } }
fun implicit(xs: List<Decoy>) { for (i in xs) { dispatch(i); i.run() } }
fun custom(xs: linked.List<Decoy>) { for (i in xs) { dispatch(i); i.run() } }`,
    },
    [
      'Function:Test.kt:custom#1~linked -> Function:Types.kt:dispatch#1~Actual',
      'Function:Test.kt:custom#1~linked -> Method:Types.kt:Actual.run#0',
      'Function:Test.kt:implicit#1~List -> Function:Types.kt:dispatch#1~Actual',
      'Function:Test.kt:implicit#1~List -> Method:Types.kt:Actual.run#0',
      'Function:Test.kt:standard#1~kotlin -> Function:Types.kt:dispatch#1~Decoy',
      'Function:Test.kt:standard#1~kotlin -> Method:Types.kt:Decoy.run#0',
    ],
  );
}, 120_000);

it('preserves the declaring scope of an iterator element called Int for positional and named arguments', async () => {
  await assertCachedCalls(
    {
      'Numbers.kt': `package numbers
class Int
class Data<T> : Iterable<Int> {
    override fun iterator(): Iterator<Int> = TODO()
}
class Counter<T> : Iterable<kotlin.Int> {
    override fun iterator(): Iterator<kotlin.Int> = TODO()
}
fun pick(value: Int) = 1
fun pick(value: kotlin.Int) = 2
fun pick(value: kotlin.Long) = 3
fun custom(xs: Data<String>) {for (item in xs) pick(item)}
fun builtin(xs: Counter<String>) {for (item in xs) pick(item)}
fun siblings(xs: List<Int>) {for (item in xs) pick(item)}
fun named(xs: Data<String>) {for (item in xs) pick(value = item)}`,
      'More.kt': `package more
import numbers.Data
import numbers.pick
fun source(): Data<String> = TODO()
fun same() { for (v in source()) pick(v) }`,
      'External.kt': `package other
import numbers.pick
import more.source
fun cross() { for (v in source()) pick(v) }`,
    },
    [
      'Function:External.kt:cross#0 -> Function:More.kt:source#0',
      'Function:External.kt:cross#0 -> Function:Numbers.kt:pick#1~Int',
      'Function:More.kt:same#0 -> Function:More.kt:source#0',
      'Function:More.kt:same#0 -> Function:Numbers.kt:pick#1~Int',
      'Function:Numbers.kt:builtin#1~Counter -> Function:Numbers.kt:pick#1~kotlin.Int',
      'Function:Numbers.kt:custom#1~Data -> Function:Numbers.kt:pick#1~Int',
      'Function:Numbers.kt:named#1~Data -> Function:Numbers.kt:pick#1~Int',
      'Function:Numbers.kt:siblings#1~List -> Function:Numbers.kt:pick#1~Int',
    ],
  );
}, 120_000);

it('keeps a loop element named by a type parameter distinct from a concrete sibling argument', async () => {
  await assertCachedCalls(
    {
      'Use.kt': `package items
class Sink {
    fun accept(value: Int) = 1
    fun accept(value: Long) = 2
}
class Box<T> : Iterable<T> { override fun iterator(): Iterator<T> = TODO() }
fun <Int> generic(sink: Sink, xs: List<Int>) { for (i in xs) sink.accept(i) }
fun <Int> boxed(sink: Sink, xs: Box<Int>) { for (i in xs) sink.accept(value = i) }
fun concrete(sink: Sink, xs: List<Int>) { for (i in xs) sink.accept(i) }
fun <Int> qualified(sink: Sink, xs: List<kotlin.Int>) { for (i in xs) sink.accept(i) }`,
    },
    [
      'Function:Use.kt:concrete#2~Sink,List -> Method:Use.kt:Sink.accept#1~Int',
      'Function:Use.kt:qualified#2~Sink,List -> Method:Use.kt:Sink.accept#1~Int',
    ],
  );
}, 120_000);

it('uses the collection as an extension receiver and the element only after indexing', async () => {
  await assertCachedCalls(
    {
      'Batch.kt': `package fx
class User { fun record() = 1 }
class Peer
fun List<User>.save() = 1
fun Map<String, User>.mapSave() = 2
fun List<User>?.maybeSave() = 3
fun User.asUser() = 4
fun User.report() = 5
fun List<User>.report() = 6
fun valid(users: List<User>, map: Map<String, User>) {
    users.report()
    users[0].report()
    map.mapSave()
    map["first"]?.record()
}
fun nullable(users: List<User>?) { users.maybeSave(); users?.save() }
fun qualified(users: kotlin.collections.List<fx.User>) = users.save()
fun mutable(users: MutableList<User>) = users.save()
fun invalidUser(user: User) { user.save(); user.mapSave(); user.maybeSave() }
fun invalidList(xs: List<User>) { xs.asUser(); xs.record(); xs.mapSave(); xs[0].save() }
fun invalidMap(xs: Map<String, User>) { xs.asUser(); xs.record(); xs.save() }
fun invalidPeer(xs: List<Peer>) = xs.save()
fun invalidKey(xs: Map<Int, User>) = xs.mapSave()
fun invalidNull(xs: List<User>?) = xs.save()
`,
    },
    [
      'Function:Batch.kt:valid#2~List,Map -> Function:Batch.kt:report#0~receiver:List<User>',
      'Function:Batch.kt:valid#2~List,Map -> Function:Batch.kt:report#0~receiver:User',
      'Function:Batch.kt:valid#2~List,Map -> Function:Batch.kt:mapSave#0~receiver:Map<String,User>',
      'Function:Batch.kt:valid#2~List,Map -> Method:Batch.kt:User.record#0',
      'Function:Batch.kt:nullable#1~List -> Function:Batch.kt:maybeSave#0~receiver:List<User>?',
      'Function:Batch.kt:nullable#1~List -> Function:Batch.kt:save#0~receiver:List<User>',
      'Function:Batch.kt:qualified#1~kotlin -> Function:Batch.kt:save#0~receiver:List<User>',
      'Function:Batch.kt:mutable#1~MutableList -> Function:Batch.kt:save#0~receiver:List<User>',
    ],
  );
}, 120_000);

it('iterates map entries and keeps the value type for explicit values on replay', async () => {
  await assertCachedCalls(
    {
      'Source.kt': `package data
class User { fun record() = 1 }
fun users(): Map<String, User> = emptyMap()
fun Map.Entry<String, User>.record() = 2
`,
      'Use.kt': `package fx
import data.users
import data.User
import data.record
fun imported() { for (item in users()) item.record() }
fun direct(users: Map<String, User>) { for (item in users) item.record() }
fun entries(users: Map<String, User>) { for (item in users.entries) item.record() }
fun values(users: Map<String, User>) { for (item in users.values) item.record() }
`,
    },
    [
      'Function:Use.kt:imported#0 -> Function:Source.kt:users#0',
      'Function:Use.kt:imported#0 -> Function:Source.kt:record#0~receiver:Map.Entry<String,User>',
      'Function:Use.kt:direct#1~Map -> Function:Source.kt:record#0~receiver:Map.Entry<String,User>',
      'Function:Use.kt:entries#1~Map -> Function:Source.kt:record#0~receiver:Map.Entry<String,User>',
      'Function:Use.kt:values#1~Map -> Method:Source.kt:User.record#0',
    ],
  );
}, 120_000);

it('unwraps an imported return type only in the loop body on replay', async () => {
  await assertCachedCalls(
    {
      'Source.kt': `package data
class User { fun record() = 1 }
fun users(): List<User> = emptyList()
`,
      'Use.kt': `package fx
import data.users
import data.User
fun List<User>.save() = 2
fun iterate() {
    for (user in users()) {
        user.record()
        user.save()
    }
}
fun batch() {
    val source = users()
    source.save()
    source.record()
}
`,
    },
    [
      'Function:Use.kt:iterate#0 -> Function:Source.kt:users#0',
      'Function:Use.kt:iterate#0 -> Method:Source.kt:User.record#0',
      'Function:Use.kt:batch#0 -> Function:Source.kt:users#0',
      'Function:Use.kt:batch#0 -> Function:Use.kt:save#0~receiver:List<User>',
    ],
  );
}, 120_000);

it('distinguishes element imports and chooses the closest standard collection receiver', async () => {
  await assertCachedCalls(
    {
      'User.kt': 'package domain\nclass User\n',
      'Other.kt': 'package other\nclass User\n',
      'Ext.kt': `package fx
import domain.*
fun List<User>.save() = 1
fun List<*>.report() = 2
fun Collection<User>.kind() = 3
fun Iterable<User>.kind() = 4
fun Any.kind() = 5
fun present(xs: List<domain.User>) { xs.save(); xs.kind() }
fun absent(xs: List<other.User>) { xs.save(); xs.report(); xs.kind() }
fun nested(groups: List<List<User>>) {
    for (group in groups) group.save()
    groups.forEach { it.save() }
}
`,
    },
    [
      'Function:Ext.kt:present#1~List -> Function:Ext.kt:save#0~receiver:List<User>',
      'Function:Ext.kt:present#1~List -> Function:Ext.kt:kind#0~receiver:Collection<User>',
      'Function:Ext.kt:absent#1~List -> Function:Ext.kt:report#0~receiver:List<*>',
      'Function:Ext.kt:absent#1~List -> Function:Ext.kt:kind#0~receiver:Any',
      'Function:Ext.kt:nested#1~List -> Function:Ext.kt:save#0~receiver:List<User>',
      'Function:Ext.kt:nested#1~List -> Function:Ext.kt:save#0~receiver:List<User>',
    ],
  );
}, 120_000);

it('checks declared members before nullable extensions on safe calls', async () => {
  await assertCachedCalls(
    {
      'Ticket.kt': `package fx
class Ticket { fun stamp() = 1 }
fun Ticket?.stamp() = 2
fun safe(t: Ticket?) = t?.stamp()
fun nullable(t: Ticket?) = t.stamp()
fun present(t: Ticket) = t.stamp()
`,
    },
    [
      'Function:Ticket.kt:nullable#1~Ticket -> Function:Ticket.kt:stamp#0~receiver:Ticket?',
      'Function:Ticket.kt:present#1~Ticket -> Method:Ticket.kt:Ticket.stamp#0',
      'Function:Ticket.kt:safe#1~Ticket -> Method:Ticket.kt:Ticket.stamp#0',
    ],
  );
}, 120_000);

it('uses a checked receiver only within the guard and before reassignment on replay', async () => {
  await assertCachedCalls(
    {
      'Ticket.kt': `package fx
class Ticket { fun stamp() = 1 }
fun Ticket?.stamp() = 2
fun branch(t: Ticket?) {
    if (null != t) t.stamp()
    t.stamp()
}
fun guarded(t: Ticket?) {
    if (t == null) return
    t.stamp()
}
fun reassigned(t: Ticket?) {
    var value: Ticket? = t
    if (value != null) {
        value.stamp()
        value = null
        value.stamp()
    }
}
fun shadowed(t: Ticket?, other: Ticket?) {
    if (t != null) {
        val t: Ticket? = other
        t.stamp()
    }
}
`,
    },
    [
      'Function:Ticket.kt:branch#1~Ticket -> Method:Ticket.kt:Ticket.stamp#0',
      'Function:Ticket.kt:branch#1~Ticket -> Function:Ticket.kt:stamp#0~receiver:Ticket?',
      'Function:Ticket.kt:guarded#1~Ticket -> Method:Ticket.kt:Ticket.stamp#0',
      'Function:Ticket.kt:reassigned#1~Ticket -> Method:Ticket.kt:Ticket.stamp#0',
      'Function:Ticket.kt:reassigned#1~Ticket -> Function:Ticket.kt:stamp#0~receiver:Ticket?',
      'Function:Ticket.kt:shadowed#2~Ticket,Ticket -> Function:Ticket.kt:stamp#0~receiver:Ticket?',
    ],
  );
}, 120_000);

it('selects the most specific applicable extension after checking inherited members', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package fx
open class Root {
    fun member(n: Int) = 0
}
open class Parent : Root()
class Child : Parent()
interface Left
interface Right
class Both : Left, Right
fun Any.describe() = 0
fun Root.describe() = 1
fun Parent.describe() = 2
fun Child.describe(n: Int) = 3
fun Root.label() = 1
fun Root.pick(n: Int) = 1
fun Parent.pick(label: String) = 2
fun Child.member(n: Int) = 1
fun Left.ambiguous() = 1
fun Right.ambiguous() = 2
fun Any.ambiguous() = 3
`,
      'Use.kt': `package fx
fun nearest(c: Child) = c.describe()
fun constructed() = Child().describe()
fun exact(c: Child) = c.describe(1)
fun ancestor(c: Child) = c.label()
fun fallback(c: Child) = c.pick(1)
fun memberFirst(c: Child) = c.member(1)
fun unrelated(x: Both) = x.ambiguous()
fun noMatch(x: Child) = x.pick(1, 2)
`,
    },
    [
      'Function:Use.kt:nearest#1~Child -> Function:Api.kt:describe#0~receiver:Parent',
      'Function:Use.kt:constructed#0 -> Class:Api.kt:Child',
      'Function:Use.kt:constructed#0 -> Function:Api.kt:describe#0~receiver:Parent',
      'Function:Use.kt:exact#1~Child -> Function:Api.kt:describe#1~Int~receiver:Child',
      'Function:Use.kt:ancestor#1~Child -> Function:Api.kt:label#0~receiver:Root',
      'Function:Use.kt:fallback#1~Child -> Function:Api.kt:pick#1~Int~receiver:Root',
      'Function:Use.kt:memberFirst#1~Child -> Method:Api.kt:Root.member#1',
    ],
  );
}, 120_000);

it('uses nullable extensions for an ordinary call and the closer type after a safe call', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package fx
open class Root
class Item : Root()
fun Item?.text() = 1
fun Root?.parentText() = 2
fun Item.strict() = 3
fun String?.width() = 4
`,
      'Strict.kt': `package fx
fun Item.text() = 5
fun String.width() = 6
`,
      'Use.kt': `package fx
fun maybe(x: Item?) = x.text()
fun plain(x: Item) = x.text()
fun safe(x: Item?) = x?.text()
fun onParent(x: Item?) = x.parentText()
fun absent(x: Item?) = x.strict()
fun onString(x: String?) = x.width()
fun String?.implicitString() = width()
fun Item?.implicitItem() = text()
fun String.presentString() = width()
fun Item.presentItem() = text()
`,
    },
    [
      'Function:Use.kt:maybe#1~Item -> Function:Api.kt:text#0~receiver:Item?',
      'Function:Use.kt:plain#1~Item -> Function:Strict.kt:text#0~receiver:Item',
      'Function:Use.kt:safe#1~Item -> Function:Strict.kt:text#0~receiver:Item',
      'Function:Use.kt:onParent#1~Item -> Function:Api.kt:parentText#0~receiver:Root?',
      'Function:Use.kt:onString#1~String -> Function:Api.kt:width#0~receiver:String?',
      'Function:Use.kt:implicitString#0~receiver:String? -> Function:Api.kt:width#0~receiver:String?',
      'Function:Use.kt:implicitItem#0~receiver:Item? -> Function:Api.kt:text#0~receiver:Item?',
      'Function:Use.kt:presentString#0~receiver:String -> Function:Strict.kt:width#0~receiver:String',
      'Function:Use.kt:presentItem#0~receiver:Item -> Function:Strict.kt:text#0~receiver:Item',
    ],
  );
}, 120_000);

it('reads star-projected loop elements at their upper bound and keeps nested stars', async () => {
  await assertCachedCalls(
    {
      'Types.kt': `package stars
class Box<T> : Iterable<T> { override fun iterator(): Iterator<T> = TODO() }
class Maybe<T> : Iterable<T?> { override fun iterator(): Iterator<T?> = TODO() }
class Nested<T> : Iterable<List<T>> { override fun iterator(): Iterator<List<T>> = TODO() }
class Mark { fun run() = 1 }
class Bound<T : Mark> : Iterable<T> { override fun iterator(): Iterator<T> = TODO() }
fun Any?.read() = 1
fun Any.bad() = 2
fun List<*>.deep() = 3
fun pick(x: Any?) = 1
fun pick(x: String) = 2`,
      'Use.kt': `package stars
fun standard(xs: Iterable<*>) { for (v in xs) { v.read(); pick(v) } }
fun custom(xs: Box<*>) { for (v in xs) { v.read(); pick(v) } }
fun nullable(xs: Maybe<*>) { for (v in xs) { v.read(); pick(v) } }
fun nested(xs: Nested<*>) { for (v in xs) v.deep() }
fun bound(xs: Bound<*>) { for (v in xs) { v.run(); v.bad() } }
fun invalid(xs: Box<*>) { for (v in xs) v.bad() }
fun incorrect(xs: Iterable<*>) { for (v in xs) v.bad() }`,
    },
    [
      'Function:Use.kt:bound#1~Bound -> Function:Types.kt:bad#0~receiver:Any',
      'Function:Use.kt:bound#1~Bound -> Method:Types.kt:Mark.run#0',
      'Function:Use.kt:custom#1~Box -> Function:Types.kt:pick#1~Any',
      'Function:Use.kt:custom#1~Box -> Function:Types.kt:read#0~receiver:Any?',
      'Function:Use.kt:nested#1~Nested -> Function:Types.kt:deep#0~receiver:List<*>',
      'Function:Use.kt:nullable#1~Maybe -> Function:Types.kt:pick#1~Any',
      'Function:Use.kt:nullable#1~Maybe -> Function:Types.kt:read#0~receiver:Any?',
      'Function:Use.kt:standard#1~Iterable -> Function:Types.kt:pick#1~Any',
      'Function:Use.kt:standard#1~Iterable -> Function:Types.kt:read#0~receiver:Any?',
    ],
  );
}, 120_000);

it('separates inherited member extensions from regular overloads and inaccessible methods', async () => {
  await assertCachedCalls(
    {
      'Use.kt': `package dispatch
class Piece
fun Piece.inspect() = 1
open class Base {
    fun Piece.show() = 2
    private fun Piece.secret() = 0
    fun hidden(p: Piece) = p.secret()
    fun Piece.inspect() = 3
    fun Piece.retell() = show()
    fun inside(p: Piece) = p.show()
    fun near(p: Piece) = p.inspect()
    fun invalid() = show()
    fun wrong(p: String) = p.show()
    fun show(n: Int) = n
    fun plain() = show(3)
}
class Child : Base() {
    fun inherited(p: Piece) = p.show()
    fun rejected(p: Piece) = p.secret()
    fun String.show() = 5
    fun more(s: String) = s.show()
    fun shadow(p: Piece) = p.inspect()
    fun ordinary() = show(1)
}
fun leak(p: Piece) = p.show()
fun leakBase(b: Base) = b.show()
fun leakChild(c: Child) = c.show()
fun outside(p: Piece) = p.inspect()
fun plain(b: Base) = b.show(3)
fun plainChild(c: Child) = c.show(3)`,
    },
    [
      'Function:Use.kt:outside#1~Piece -> Function:Use.kt:inspect#0~receiver:Piece',
      'Function:Use.kt:plain#1~Base -> Method:Use.kt:Base.show#1',
      'Function:Use.kt:plainChild#1~Child -> Method:Use.kt:Base.show#1',
      'Method:Use.kt:Base.hidden#1 -> Method:Use.kt:Base.secret#0~receiver:Piece',
      'Method:Use.kt:Base.inside#1 -> Method:Use.kt:Base.show#0~receiver:Piece',
      'Method:Use.kt:Base.near#1 -> Method:Use.kt:Base.inspect#0~receiver:Piece',
      'Method:Use.kt:Base.plain#0 -> Method:Use.kt:Base.show#1',
      'Method:Use.kt:Base.retell#0~receiver:Piece -> Method:Use.kt:Base.show#0~receiver:Piece',
      'Method:Use.kt:Child.inherited#1 -> Method:Use.kt:Base.show#0~receiver:Piece',
      'Method:Use.kt:Child.more#1 -> Method:Use.kt:Child.show#0~receiver:String',
      'Method:Use.kt:Child.ordinary#0 -> Method:Use.kt:Base.show#1',
      'Method:Use.kt:Child.shadow#1 -> Method:Use.kt:Base.inspect#0~receiver:Piece',
    ],
  );
}, 120_000);

it('rejects a lone member extension without both receivers', async () => {
  await assertCachedCalls(
    {
      'Use.kt': `package solo
class Card
class Host {
    fun Card.render() = 1
    fun good(c: Card) = c.render()
    fun invalid() = render()
}
fun outside(c: Card) = c.render()
fun leak(h: Host) = h.render()
fun Card.invalid() = render()
fun free() = render()`,
    },
    ['Method:Use.kt:Host.good#1 -> Method:Use.kt:Host.render#0~receiver:Card'],
  );
}, 120_000);

it('selects an override and retains its inherited extension overload', async () => {
  await assertCachedCalls(
    {
      'Use.kt': `package over
class Part
open class Parent {
    open fun Part.paint() = 1
    fun Part.paint(n: Int) = n
}
class Sub : Parent() {
    override fun Part.paint() = 2
    fun run(p: Part) = p.paint()
    fun specific(p: Part) = p.paint(1)
}
fun Part.paint() = 3
fun outside(p: Part) = p.paint()`,
    },
    [
      'Function:Use.kt:outside#1~Part -> Function:Use.kt:paint#0~receiver:Part',
      'Method:Use.kt:Sub.run#1 -> Method:Use.kt:Sub.paint#0~receiver:Part',
      'Method:Use.kt:Sub.specific#1 -> Method:Use.kt:Parent.paint#1~Int~receiver:Part',
    ],
  );
}, 120_000);

it('checks local extensions before member and package extensions', async () => {
  await assertCachedCalls(
    {
      'Use.kt': `package priority
class Part
class Context {
    fun Part.draw() = 1
    fun check(p: Part): Int {
        fun Part.draw() = 2
        return p.draw()
    }
    fun alone(p: Part) = p.draw()
}
class Other {
    fun rejected(p: Part) = p.draw()
}`,
    },
    [
      'Method:Use.kt:Context.alone#1 -> Method:Use.kt:Context.draw#0~receiver:Part',
      'Method:Use.kt:Context.check#1 -> Method:Use.kt:Context.check.draw@5:8#0~receiver:Part',
    ],
  );
}, 120_000);

it('dispatches String extensions through CharSequence after filtering overloads', async () => {
  await assertCachedCalls(
    {
      'Ext.kt': `package builtins
fun CharSequence.custom() = 1
fun CharSequence.kind() = 1
fun String.kind() = 2
fun Any.kind() = 3
fun Any.describe() = 4
fun CharSequence.describe() = 5
fun CharSequence?.maybe() = 6
fun CharSequence.probe(n: Int) = 7
fun String.probe(s: String) = 8
fun CharSequence.onlyText() = 9
fun CharSequence.result() = 10`,
      'Use.kt': `package builtins
fun declared(s: String) = s.custom()
fun literal() = "abc".custom()
fun implicitReceiver(s: CharSequence) = s.result()
fun String.inside() = custom()
fun exact(s: String) = s.kind()
fun supertype(s: String) = s.describe()
fun nullable(s: String?) = s.maybe()
fun safe(s: String?) = s?.custom()
fun mismatch(s: String) = s.probe(1)
fun same(s: String) = s.probe("x")
fun invalid(s: String?) = s.onlyText()
fun wrong(c: Char) = c.onlyText()`,
    },
    [
      'Function:Use.kt:declared#1~String -> Function:Ext.kt:custom#0~receiver:CharSequence',
      'Function:Use.kt:exact#1~String -> Function:Ext.kt:kind#0~receiver:String',
      'Function:Use.kt:implicitReceiver#1~CharSequence -> Function:Ext.kt:result#0~receiver:CharSequence',
      'Function:Use.kt:inside#0~receiver:String -> Function:Ext.kt:custom#0~receiver:CharSequence',
      'Function:Use.kt:literal#0 -> Function:Ext.kt:custom#0~receiver:CharSequence',
      'Function:Use.kt:mismatch#1~String -> Function:Ext.kt:probe#1~Int~receiver:CharSequence',
      'Function:Use.kt:nullable#1~String -> Function:Ext.kt:maybe#0~receiver:CharSequence?',
      'Function:Use.kt:safe#1~String -> Function:Ext.kt:custom#0~receiver:CharSequence',
      'Function:Use.kt:same#1~String -> Function:Ext.kt:probe#1~String~receiver:String',
      'Function:Use.kt:supertype#1~String -> Function:Ext.kt:describe#0~receiver:CharSequence',
    ],
  );
}, 120_000);

it('applies Number extensions only to signed numeric receivers', async () => {
  await assertCachedCalls(
    {
      'Ext.kt': `package primitive
fun Number.id() = 1
fun Number?.optional() = 2
fun Number.select() = 3
fun Any.select() = 4
fun Int.select() = 5`,
      'Use.kt': `package primitive
fun byte(b: Byte) = b.id()
fun short(s: Short) = s.id()
fun integer(i: Int) = i.id()
fun long(l: Long) = l.id()
fun float(f: Float) = f.id()
fun double(d: Double) = d.id()
fun declared(n: Number) = n.id()
fun nullable(i: Int?) = i.optional()
fun choose(i: Int) = i.select()
fun decimal(f: Float) = f.select()
fun unsigned(u: UInt) = u.select()
fun invalid(c: Char) = c.id()
fun wrong(u: ULong) = u.id()
fun wrongNull(n: Int?) = n.id()`,
    },
    [
      'Function:Use.kt:byte#1~Byte -> Function:Ext.kt:id#0~receiver:Number',
      'Function:Use.kt:choose#1~Int -> Function:Ext.kt:select#0~receiver:Int',
      'Function:Use.kt:decimal#1~Float -> Function:Ext.kt:select#0~receiver:Number',
      'Function:Use.kt:declared#1~Number -> Function:Ext.kt:id#0~receiver:Number',
      'Function:Use.kt:double#1~Double -> Function:Ext.kt:id#0~receiver:Number',
      'Function:Use.kt:float#1~Float -> Function:Ext.kt:id#0~receiver:Number',
      'Function:Use.kt:integer#1~Int -> Function:Ext.kt:id#0~receiver:Number',
      'Function:Use.kt:long#1~Long -> Function:Ext.kt:id#0~receiver:Number',
      'Function:Use.kt:nullable#1~Int -> Function:Ext.kt:optional#0~receiver:Number?',
      'Function:Use.kt:short#1~Short -> Function:Ext.kt:id#0~receiver:Number',
      'Function:Use.kt:unsigned#1~UInt -> Function:Ext.kt:select#0~receiver:Any',
    ],
  );
}, 120_000);

it('respects variance and bounds for collections of built-in subtypes', async () => {
  await assertCachedCalls(
    {
      'Ext.kt': `package generic
fun List<CharSequence>.texts() = 1
fun MutableList<CharSequence>.mutate() = 2
fun <T : CharSequence> Iterable<T>.countTexts() = 3
fun List<Number>.numbers() = 4
fun List<CharSequence?>.nullable() = 5`,
      'Use.kt': `package generic
fun read(xs: List<String>) = xs.texts()
fun sub(xs: MutableList<String>) = xs.texts()
fun generic(xs: List<String>) = xs.countTexts()
fun number(xs: List<Long>) = xs.numbers()
fun nullable(xs: List<String?>) = xs.nullable()
fun invalid(xs: MutableList<String>) = xs.mutate()
fun wrong(xs: List<String?>) = xs.texts()
fun wrongBound(xs: List<Char>) = xs.countTexts()`,
    },
    [
      'Function:Use.kt:generic#1~List -> Function:Ext.kt:countTexts#0~receiver:Iterable<T>',
      'Function:Use.kt:nullable#1~List -> Function:Ext.kt:nullable#0~receiver:List<CharSequence?>',
      'Function:Use.kt:number#1~List -> Function:Ext.kt:numbers#0~receiver:List<Number>',
      'Function:Use.kt:read#1~List -> Function:Ext.kt:texts#0~receiver:List<CharSequence>',
      'Function:Use.kt:sub#1~MutableList -> Function:Ext.kt:texts#0~receiver:List<CharSequence>',
    ],
  );
}, 120_000);

it('distinguishes qualified built-ins from local String and Int classes', async () => {
  await assertCachedCalls(
    {
      'Library.kt': `package library
fun CharSequence.custom() = 1
fun Number.intValue() = 2`,
      'Use.kt': `package user
import library.custom
import library.intValue
class String
class Int
fun invalid(s: String) = s.custom()
fun wrong(n: Int) = n.intValue()
fun qualified(s: kotlin.String) = s.custom()
fun qualifiedNumber(n: kotlin.Int) = n.intValue()`,
    },
    [
      'Function:Use.kt:qualified#1~kotlin -> Function:Library.kt:custom#0~receiver:CharSequence',
      'Function:Use.kt:qualifiedNumber#1~kotlin.Int -> Function:Library.kt:intValue#0~receiver:Number',
    ],
  );
}, 120_000);

it('selects member extensions on built-in supertypes only in their host', async () => {
  await assertCachedCalls(
    {
      'Use.kt': `package member
class Formatter {
    fun CharSequence.label() = 1
    fun Number.label() = 2
    fun text(s: String) = s.label()
    fun number(i: Int) = i.label()
}
fun invalid(s: String) = s.label()`,
    },
    [
      'Method:Use.kt:Formatter.number#1 -> Method:Use.kt:Formatter.label#0~receiver:Number',
      'Method:Use.kt:Formatter.text#1 -> Method:Use.kt:Formatter.label#0~receiver:CharSequence',
    ],
  );
}, 120_000);

it('keeps qualified CharSequence and Number separate from local names', async () => {
  await assertCachedCalls(
    {
      'Ext.kt': `package builtins
class CharSequence
class Number
fun CharSequence.fake() = 1
fun Number.fake() = 2
fun kotlin.CharSequence.q() = 3
fun kotlin.Number.q() = 4
fun String.test() = q()`,
      'Use.kt': `package builtins
fun txt(t: String) = t.q()
fun num(t: Int) = t.q()
fun wrong(t: String) = t.fake()
fun invalid(t: Int) = t.fake()
fun builder(t: StringBuilder) = t.q()
fun explicit(t: kotlin.text.StringBuilder) = t.q()`,
    },
    [
      'Function:Ext.kt:test#0~receiver:String -> Function:Ext.kt:q#0~receiver:kotlin.CharSequence',
      'Function:Use.kt:builder#1~StringBuilder -> Function:Ext.kt:q#0~receiver:kotlin.CharSequence',
      'Function:Use.kt:explicit#1~kotlin -> Function:Ext.kt:q#0~receiver:kotlin.CharSequence',
      'Function:Use.kt:num#1~Int -> Function:Ext.kt:q#0~receiver:kotlin.Number',
      'Function:Use.kt:txt#1~String -> Function:Ext.kt:q#0~receiver:kotlin.CharSequence',
    ],
  );
}, 120_000);

it('excludes foreign classes with built-in receiver names', async () => {
  await assertCachedCalls(
    {
      'Library.kt': `package custom
class String
class Int
class CharSequence
class StringBuilder
class Number`,
      'Use.kt': `package builtin
fun CharSequence.x() = 1
fun Number.x() = 2
fun custom.CharSequence.y() = 3
fun custom.Number.y() = 4
fun invalid(a: custom.String) = a.x()
fun wrong(a: custom.Int) = a.x()
fun wrongBuilder(a: custom.StringBuilder) = a.x()
fun wrongChar(a: String) = a.y()
fun wrongNum(a: Int) = a.y()
fun text(a: String) = a.x()
fun number(a: Int) = a.x()`,
    },
    [
      'Function:Use.kt:number#1~Int -> Function:Use.kt:x#0~receiver:Number',
      'Function:Use.kt:text#1~String -> Function:Use.kt:x#0~receiver:CharSequence',
    ],
  );
}, 120_000);

it('preserves core types but lets a star import shadow StringBuilder', async () => {
  await assertCachedCalls(
    {
      'Library.kt': `package custom
class String
class Int
class StringBuilder
class Number`,
      'Use.kt': `package builtin
import custom.*
fun CharSequence.x() = 1
fun kotlin.Number.x() = 2
fun stringValue(a: String) = a.x()
fun intValue(a: Int) = a.x()
fun wrongBuilder(a: StringBuilder) = a.x()
fun text(a: kotlin.String) = a.x()
fun number(a: kotlin.Int) = a.x()`,
    },
    [
      'Function:Use.kt:intValue#1~Int -> Function:Use.kt:x#0~receiver:kotlin.Number',
      'Function:Use.kt:number#1~kotlin.Int -> Function:Use.kt:x#0~receiver:kotlin.Number',
      'Function:Use.kt:stringValue#1~String -> Function:Use.kt:x#0~receiver:CharSequence',
      'Function:Use.kt:text#1~kotlin -> Function:Use.kt:x#0~receiver:CharSequence',
    ],
  );
}, 120_000);

it('lets named imports shadow built-in receiver types', async () => {
  await assertCachedCalls(
    {
      'Library.kt': `package custom
class String
class Int
class StringBuilder
class Number`,
      'Use.kt': `package builtin
import custom.String
import custom.Int
import custom.StringBuilder
import custom.Number
fun CharSequence.x() = 1
fun kotlin.Number.x() = 2
fun invalid(a: String) = a.x()
fun wrong(a: Int) = a.x()
fun wrongBuilder(a: StringBuilder) = a.x()
fun text(a: kotlin.String) = a.x()
fun number(a: kotlin.Int) = a.x()`,
    },
    [
      'Function:Use.kt:number#1~kotlin.Int -> Function:Use.kt:x#0~receiver:kotlin.Number',
      'Function:Use.kt:text#1~kotlin -> Function:Use.kt:x#0~receiver:CharSequence',
    ],
  );
}, 120_000);

it('substitutes supplied arguments in star-projected bounds in their own scope', async () => {
  await assertCachedCalls(
    {
      'Loop.kt': `package loop
class Rows<A, B : List<A>> : Iterable<B> { override fun iterator(): Iterator<B> = TODO() }
class Direct<A, B : A> : Iterable<B> { override fun iterator(): Iterator<B> = TODO() }
class Item { fun mark() = 0 }
class Ranked<A, B : Comparable<A>> : Iterable<B> { override fun iterator(): Iterator<B> = TODO() }
class Plain<Any, B> : Iterable<B> { override fun iterator(): Iterator<B> = TODO() }`,
      'Use.kt': `package client
import loop.Rows
import loop.Direct
import loop.Ranked
import loop.Plain
class Item { fun mark() = 1 }
fun List<Item>.save() = 2
fun List<String>.text() = 3
fun nested(xs: Rows<Item, *>) { for (v in xs) v.save() }
fun direct(xs: Direct<Item, *>) { for (v in xs) v.mark() }
fun kotlin.Comparable<String>.label() = 4
fun comparable(xs: Ranked<String, *>) { for (v in xs) v.label() }
fun broader(xs: Ranked<Any, *>) { for (v in xs) v.label() }
fun nestedInput(xs: Ranked<List<Any>, *>) { for (v in xs) v.process() }
fun Comparable<List<String>>.process() = 5
fun String?.asText() = 6
fun shadow(xs: Plain<String, *>) { for (v in xs) v.asText() }
fun mismatch(xs: Ranked<Int, *>) { for (v in xs) v.label() }
fun wrong(xs: Rows<Item, *>) { for (v in xs) v.text() }`,
    },
    [
      'Function:Use.kt:broader#1~Ranked -> Function:Use.kt:label#0~receiver:kotlin.Comparable<String>',
      'Function:Use.kt:comparable#1~Ranked -> Function:Use.kt:label#0~receiver:kotlin.Comparable<String>',
      'Function:Use.kt:direct#1~Direct -> Method:Use.kt:Item.mark#0',
      'Function:Use.kt:nested#1~Rows -> Function:Use.kt:save#0~receiver:List<Item>',
      'Function:Use.kt:nestedInput#1~Ranked -> Function:Use.kt:process#0~receiver:Comparable<List<String>>',
    ],
  );
}, 120_000);

it('reads projected loop elements at the accessible upper type on replay', async () => {
  await assertCachedCalls(
    {
      'Rows.kt': `package loop
open class Account { fun base() = 0 }
class User : Account() { fun mark() = 1 }
class Rows<T> : Iterable<T> { override fun iterator(): Iterator<T> = TODO() }
class Bounded<T : Account> : Iterable<T> { override fun iterator(): Iterator<T> = TODO() }
fun User.read() = 2
fun asUser(xs: Rows<out User>) { for (v in xs) v.mark() }
fun ext(xs: Rows<out User>) { for (v in xs) v.read() }
fun maybe(xs: Rows<out User?>) { for (v in xs) v?.mark() }
fun bound(xs: Bounded<in User>) { for (v in xs) v.base() }
fun fromList(xs: MutableList<out User>) { for (v in xs) v.mark() }
fun fromMap(xs: MutableMap<Int, out User>) { for (v in xs.values) v.mark() }`,
      'Invalid.kt': `package loop
fun unsafe(xs: Rows<in User>) { for (v in xs) v.mark() }
fun hidden(xs: Bounded<in User>) { for (v in xs) v.mark() }
fun list(xs: MutableList<in User>) { for (v in xs) v.mark() }`,
    },
    [
      'Function:Rows.kt:asUser#1~Rows -> Method:Rows.kt:User.mark#0',
      'Function:Rows.kt:bound#1~Bounded -> Method:Rows.kt:Account.base#0',
      'Function:Rows.kt:ext#1~Rows -> Function:Rows.kt:read#0~receiver:User',
      'Function:Rows.kt:fromList#1~MutableList -> Method:Rows.kt:User.mark#0',
      'Function:Rows.kt:fromMap#1~MutableMap -> Method:Rows.kt:User.mark#0',
      'Function:Rows.kt:maybe#1~Rows -> Method:Rows.kt:User.mark#0',
    ],
  );
}, 120_000);

it('looks up projected elements and upper bounds in their respective scopes', async () => {
  await assertCachedCalls(
    {
      'Defs.kt': `package lib
class User { fun go() = 123 }
open class Account { fun base() = 1 }
class Bound<T : Account> : Iterable<T> { override fun iterator(): Iterator<T> = TODO() }
class Rows<T> : Iterable<T> { override fun iterator(): Iterator<T> = TODO() }`,
      'Use.kt': `package client
import lib.Bound
import lib.Rows
class Account { fun base() = 3 }
class User : lib.Account() { fun go() = 4 }
fun fromBound(r: Bound<in User>) { for (v in r) v.base() }
fun fromOut(r: Rows<out User>) { for (v in r) v.go() }
fun fromQualified(r: Rows<out lib.User>) { for (v in r) v.go() }`,
    },
    [
      'Function:Use.kt:fromBound#1~Bound -> Method:Defs.kt:Account.base#0',
      'Function:Use.kt:fromOut#1~Rows -> Method:Use.kt:User.go#0',
      'Function:Use.kt:fromQualified#1~Rows -> Method:Defs.kt:User.go#0',
    ],
  );
}, 120_000);
