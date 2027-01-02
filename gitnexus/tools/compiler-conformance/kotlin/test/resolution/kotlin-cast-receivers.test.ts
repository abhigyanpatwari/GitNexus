import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

const MODELS = `package app.models

interface Swimmer { fun swim() {} }
open class Animal { fun eat() {} }
class Dog : Animal() {
    var age: Int = 0
    val friend: Dog = this
    fun next(): Dog = this
    fun bark() {}
    fun take(age: Int) {}
    companion object { fun make(): Dog = Dog() }
}
class Cat : Animal() {
    var age: Int = 0
    fun bark() {}
}
class Box<T> { fun bark() {} }
fun Swimmer.dive() {}
fun Dog?.orBark() {}
fun String.shout() {}
`;

/** Function name, its parameters, its body, and the functions it calls. */
const CALLS: [string, string, string, string[]][] = [
  // The cast decides the type.
  ['cast', 'x: Any', '(x as Dog).bark()', ['Dog.bark#0']],
  ['safe', 'x: Any', '(x as? Dog)?.bark()', ['Dog.bark#0']],
  ['asserted', 'x: Any', '(x as? Dog)!!.bark()', ['Dog.bark#0']],
  ['assertedInside', 'x: Any', '((x as? Dog)!!).bark()', ['Dog.bark#0']],
  ['nullable', 'x: Any', '(x as Dog?)?.bark()', ['Dog.bark#0']],
  ['doubled', 'x: Any', '((x as Dog)).bark()', ['Dog.bark#0']],
  ['commented', 'x: Any', '(/* a */ x /* b */ as /* c */ Dog).bark()', ['Dog.bark#0']],
  ['lines', 'x: Any', '(x\n as Dog)\n .bark()', ['Dog.bark#0']],
  ['qualified', 'x: Any', '(x as app.models.Dog).bark()', ['Dog.bark#0']],
  ['alias', 'x: Any', '(x as Hound).bark()', ['Dog.bark#0']],
  ['generic', 'x: Any', '(x as Box<*>).bark()', ['Box.bark#0']],
  ['genericInt', 'x: Any', '(x as Box<Int>).bark()', ['Box.bark#0']],
  ['otherOperand', 'x: Cat', '(x as Any as Dog).bark()', ['Dog.bark#0']],
  ['argument', 'x: Any', '(x as Dog).take(1)', ['Dog.take#1']],
  ['inherited', 'x: Any', '(x as Dog).eat()', ['Animal.eat#0']],
  ['inLambda', 'xs: List<Any>', 'xs.forEach { (it as Dog).bark() }', ['Dog.bark#0']],
  ['bareArm', 'x: Any, c: Any', 'if (c is Cat) (x as Dog).bark()', ['Dog.bark#0']],
  ['operandCall', '', '(load() as Dog).bark()', ['Dog.bark#0', 'load#0']],
  // Extensions on the cast type.
  ['extension', 'x: Any', '(x as Swimmer).dive()', ['dive#0~receiver:Swimmer']],
  ['nullExtension', 'x: Any', '(x as? Dog).orBark()', ['orBark#0~receiver:Dog?']],
  ['text', 'x: Any', '(x as String).shout()', ['shout#0~receiver:String']],
  // Each cast types only its own expression.
  ['two', 'x: Any', '(x as? Dog)?.bark(); (x as? Cat)?.bark()', ['Cat.bark#0', 'Dog.bark#0']],
  ['inner', 'x: Any', '((x as Dog).next() as Cat).bark()', ['Cat.bark#0', 'Dog.next#0']],
  // A longer chain that starts at a cast.
  ['member', 'x: Any', '(x as Dog).friend.bark()', ['Dog.bark#0']],
  ['result', 'x: Any', '(x as Dog).next().bark()', ['Dog.bark#0', 'Dog.next#0']],
  ['safeChain', 'x: Any', '(x as? Dog)?.friend?.next()?.bark()', ['Dog.bark#0', 'Dog.next#0']],
  ['parenStep', 'x: Any', '((x as Dog).friend).next().bark()', ['Dog.bark#0', 'Dog.next#0']],
  ['element', 'x: Any', '(x as List<Dog>)[0].bark()', ['Dog.bark#0']],
  // A local that holds the cast value.
  ['local', 'x: Any', 'val d = x as Dog; d.bark()', ['Dog.bark#0']],
  ['localSafe', 'x: Any', 'val d = x as? Dog; d?.bark()', ['Dog.bark#0']],
  ['localChecked', 'x: Any', 'val d = x as? Dog; if (d != null) d.bark()', ['Dog.bark#0']],
  ['localElvis', 'x: Any', 'val d = x as? Dog ?: return; d.bark()', ['Dog.bark#0']],
  ['localParen', 'x: Any', 'val d = (x as Dog); d.bark()', ['Dog.bark#0']],
  ['localQualified', 'x: Any', 'val d = x as app.models.Dog; d.bark()', ['Dog.bark#0']],
  ['localCopy', 'x: Any', 'val d = x as Dog; val e = d; e.bark()', ['Dog.bark#0']],
  ['shadow', 'x: Cat', 'val x = x as Dog; x.bark()', ['Dog.bark#0']],
  ['shadowOther', 'x: Cat', 'val x = x as Swimmer; x.swim()', ['Swimmer.swim#0']],
  ['property', '', 'field.bark()', ['Dog.bark#0']],
  ['writtenType', 'x: Any', 'val d: Animal = x as Dog; d.eat()', ['Animal.eat#0']],
  // A smart cast of the operand.
  ['smart', 'x: Any', 'x as Dog; x.bark()', ['Dog.bark#0']],
  ['smartLocal', '', 'val x = load(); x as Dog; x.bark()', ['Dog.bark#0', 'load#0']],
  ['smartValue', 'x: Any', 'val d = x as Dog; x.bark()', ['Dog.bark#0']],
  ['smartCall', 'x: Any', '(x as Dog).next(); x.bark()', ['Dog.bark#0', 'Dog.next#0']],
  ['smartDown', 'x: Animal', 'x as Dog; x.bark(); x.eat()', ['Animal.eat#0', 'Dog.bark#0']],
  ['smartAgain', 'x: Any', 'x as Animal; x as Dog; x.bark()', ['Dog.bark#0']],
  // The cast type lacks the members of the declared one, which stays.
  ['smartBeside', 'x: Animal', 'x as Swimmer; x.eat()', ['Animal.eat#0']],
  ['smartUp', 'x: Dog', 'x as Animal; x.bark()', ['Dog.bark#0']],
  ['smartBefore', 'x: Cat', 'x.bark(); x as Animal as Dog', ['Cat.bark#0']],
  ['smartBlock', 'x: Any, c: Boolean', 'if (c) { x as Dog }; x.bark()', []],
  ['smartMaybe', 'x: Any, c: Cat?', 'c?.equals(x as Dog); x.bark()', []],
  ['smartFailed', 'x: Any', 'x as? Dog; x.bark()', []],
  ['smartAssigned', 'x: Any', 'var y = x; y as Dog; y = load(); y.bark()', ['load#0']],
  // A type that is not in the repository must not fall back to the operand's.
  ['unknown', 'x: Dog', '(x as Missing).bark()', []],
  ['unknownSafe', 'x: Dog', '(x as? Missing)?.bark()', []],
  ['unknownQualified', 'x: Dog', '(x as vendor.Dog).bark()', []],
  ['unknownChain', 'x: Dog', '(x as Missing).friend.bark()', []],
  ['unknownLocal', 'x: Dog', 'val d = x as Missing; d.bark()', []],
  ['function', 'x: Any', '(x as () -> Dog).bark()', []],
];

const SOURCE = `package app

import app.models.*
import app.models.Box
import app.models.Dog as Hound

fun load(): Any = Dog.make()
class Runner(source: Any) {
    private val field = source as Dog
    ${CALLS.map(([name, parameters, body]) => `fun ${name}(${parameters}) { ${body} }`).join('\n    ')}
    fun read(x: Any): Int = (x as Dog).age
    fun write(x: Any) { (x as Cat).age = 1 }
}
`;

describe('Kotlin cast receivers', () => {
  const result = useFixture(
    'kotlin-cast-receivers',
    { 'Models.kt': MODELS, 'Runner.kt': SOURCE },
    { skipGraphPhases: true },
  );

  const targets = (type: string, caller: string) =>
    getRelationships(result(), type)
      .filter(({ rel }) => rel.sourceId.startsWith(`Method:Runner.kt:Runner.${caller}#`))
      .map(({ rel }) => rel.targetId)
      .filter((id) => !id.startsWith('Class:'))
      .map((id) => id.replace(/^\w+:\w+\.kt:/, ''))
      .sort();

  it.each(CALLS)('%s(%s) { %s }', (caller, _parameters, _body, expected) => {
    const callers = [...result().graph.iterNodes()].filter(({ id }) =>
      id.startsWith(`Method:Runner.kt:Runner.${caller}#`),
    );
    expect(callers).toHaveLength(1);
    expect(targets('CALLS', caller)).toEqual(expected);
  });

  it.each([
    ['read', 'Dog.age'],
    ['write', 'Cat.age'],
  ])('%s accesses %s', (caller, field) => {
    expect(targets('ACCESSES', caller)).toEqual([field]);
  });
});
