import { it } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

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
