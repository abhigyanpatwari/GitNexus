import { it } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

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
