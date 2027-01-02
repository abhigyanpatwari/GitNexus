import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

const MODELS = `package app.models

interface Swimmer { fun swim() {} }
open class Animal { fun eat() {} }
class Dog : Animal(), Swimmer {
    val friend: Dog = this
    val cat: Cat = Cat()
    fun next(): Dog = this
    fun bark() {}
    fun bark(times: Int) {}
    fun feed(food: Cat) {}
    private fun hide() {}
    companion object { fun make(): Dog = Dog() }
}
class Cat {
    fun bark() {}
    fun meow() {}
}
class Task {
    fun run() {}
    fun step() {}
}
class Runner2 {
    fun run(block: () -> Unit) { block() }
    fun apply(block: (Runner2) -> Unit) { block(this) }
    fun step() {}
}
fun Dog.groom() {}
fun Dog?.orBark() {}
fun String.shout() {}
fun makeDog(): Dog = Dog()
fun findDog(): Dog? = null
fun bark() {}
fun topLevel() {}
`;

/** Function name, its parameters, its body, and the functions it calls. */
type Call = [string, string, string, string[]];

const DOG = ['Dog.bark#0'];
const OWN = ['Owner.bark#0'];

const CALLS: Call[] = [
  // The receiver is `this`, for a bare call as for a written one.
  ['with_', 'dog: Dog', 'with(dog) { bark() }', DOG],
  ['run_', 'dog: Dog', 'dog.run { bark() }', DOG],
  ['apply_', 'dog: Dog', 'dog.apply { bark() }', DOG],
  ['withThis', 'dog: Dog', 'with(dog) { this.bark() }', DOG],
  ['runThis', 'dog: Dog', 'dog.run { this.bark() }', DOG],
  ['applyThis', 'dog: Dog', 'dog.apply { this.bark() }', DOG],
  ['thisChain', 'dog: Dog', 'dog.run { this.friend.bark() }', DOG],
  ['inParens', 'dog: Dog', 'dog.run({ bark() })', DOG],
  ['withInParens', 'dog: Dog', 'with(dog, { bark() })', DOG],
  ['typeArguments', 'dog: Dog', 'dog.run<Dog, Unit> { bark() }', DOG],
  ['labelled', 'dog: Dog', 'dog.run here@{ bark() }', DOG],
  ['overload', 'dog: Dog', 'dog.run { bark(2) }', ['Dog.bark#1']],
  ['inherited', 'dog: Dog', 'dog.run { eat(); swim() }', ['Animal.eat#0', 'Swimmer.swim#0']],
  ['nestedBlock', 'dog: Dog, c: Boolean', 'dog.run { if (c) { bark() } }', DOG],
  ['plainLambda', 'dog: Dog, xs: List<Int>', 'dog.run { xs.forEach { bark() } }', DOG],
  // `let` and `also` pass the receiver as a parameter and keep `this`.
  ['let_', 'dog: Dog', 'dog.let { it.bark() }', DOG],
  ['also_', 'dog: Dog', 'dog.also { it.bark() }', DOG],
  ['letNamed', 'dog: Dog', 'dog.let { d -> d.bark() }', DOG],
  ['letBare', 'dog: Dog', 'dog.let { bark() }', OWN],
  ['letThis', 'dog: Dog', 'dog.let { this.bark() }', OWN],
  // Where the receiver's type comes from.
  ['safe', 'dog: Dog?', 'dog?.run { bark() }', DOG],
  ['checked', 'dog: Dog?', 'if (dog != null) with(dog) { bark() }', DOG],
  ['asserted', 'dog: Dog?', 'with(dog!!) { bark() }', DOG],
  ['constructed', '', 'Dog().apply { bark() }', ['Dog.bark#0']],
  ['made', '', 'makeDog().apply { bark() }', ['Dog.bark#0', 'makeDog#0']],
  ['found', '', 'findDog()?.apply { bark() }', ['Dog.bark#0', 'findDog#0']],
  ['ownMethod', '', 'with(make()) { meow() }', ['Cat.meow#0', 'Owner.make#0']],
  ['local', '', 'val d = Dog(); d.apply { bark() }', DOG],
  ['field', '', 'pet.run { bark() }', DOG],
  ['thisField', '', 'this.pet.run { bark() }', DOG],
  ['member', 'dog: Dog', 'with(dog.friend.cat) { meow() }', ['Cat.meow#0']],
  ['result', 'dog: Dog', 'dog.next().run { bark() }', ['Dog.bark#0', 'Dog.next#0']],
  ['cast', 'x: Any', 'with(x as Dog) { bark() }', DOG],
  ['castSafe', 'x: Any', '(x as? Dog)?.run { bark() }', DOG],
  ['smartCast', 'x: Any', 'x as Dog; x.run { bark() }', DOG],
  ['loop', 'dogs: List<Dog>', 'for (d in dogs) d.run { bark() }', DOG],
  ['element', 'dogs: List<Dog>', 'dogs.forEach { it.apply { bark() } }', DOG],
  ['self', '', 'with(this) { bark() }', OWN],
  // Extensions on the receiver.
  ['extension', 'dog: Dog', 'dog.run { groom() }', ['groom#0~receiver:Dog']],
  ['nullable', 'dog: Dog?', 'with(dog) { orBark() }', ['orBark#0~receiver:Dog?']],
  ['text', 'name: String', 'name.run { shout() }', ['shout#0~receiver:String']],
  // The innermost receiver that has the member wins.
  ['inner', 'dog: Dog, cat: Cat', 'with(dog) { with(cat) { bark() } }', ['Cat.bark#0']],
  ['outer', 'dog: Dog, cat: Cat', 'with(dog) { with(cat) { eat() } }', ['Animal.eat#0']],
  ['fromOuter', 'dog: Dog', 'with(dog) { cat.run { meow() } }', ['Cat.meow#0']],
  ['after', 'dog: Dog', 'with(dog) { eat() }; bark()', ['Animal.eat#0', 'Owner.bark#0']],
  [
    'siblings',
    'd: Dog, c: Cat',
    'd.run { bark() }; c.run { bark() }',
    ['Cat.bark#0', 'Dog.bark#0'],
  ],
  ['argument', 'dog: Dog', 'dog.run { feed(make()) }', ['Dog.feed#1', 'Owner.make#0']],
  // Without such a member the call goes to the class around it, or to the package.
  ['own', 'dog: Dog', 'dog.run { ownOnly() }', ['Owner.ownOnly#0']],
  ['package_', 'dog: Dog', 'dog.run { topLevel() }', ['topLevel#0']],
  ['private_', 'dog: Dog', 'dog.run { hide() }', ['Owner.hide#0']],
  ['static', 'cat: Dog', 'cat.run { make() }', ['Owner.make#0']],
  ['wrongArguments', 'dog: Dog', 'dog.run { bark("a", 1) }', ['Owner.bark#2']],
  ['localFirst', 'dog: Dog', 'fun eat() {}; dog.run { eat() }', ['Owner.localFirst.eat#0']],
  // `it` still belongs to the lambda further out.
  ['outerIt', 'dog: Dog, cat: Cat', 'dog.let { cat.run { it.bark() } }', DOG],
  // A receiver of unknown type is not the class around the lambda.
  ['unknownThis', '', 'with(missing()) { this.bark() }', []],
  ['unknownType', 'x: Missing', 'x.run { this.bark() }', []],
  ['unknownBare', '', 'with(missing()) { bark() }', OWN],
  ['unknownMember', 'dog: Dog', 'dog.missing.run { this.bark() }', []],
  ['unknownChain', '', 'with(missing()) { this.pet.bark() }', []],
  // A member that takes the lambda is called instead of the standard function.
  ['memberRun', 'r: Runner2', 'r.run { step() }', ['Owner.step#0', 'Runner2.run#1']],
  ['memberApply', 'r: Runner2', 'r.apply { step() }', ['Owner.step#0', 'Runner2.apply#1']],
  ['otherRun', 'task: Task', 'task.run { step() }', ['Task.step#0']],
  // `run` without a receiver keeps `this`.
  ['plainRun', '', 'run { bark() }', OWN],
];

const body = (calls: readonly Call[]) =>
  calls.map(([name, parameters, code]) => `fun ${name}(${parameters}) { ${code} }`).join('\n    ');

const SOURCE = `package app

import app.models.*

class Owner {
    private val pet: Dog = Dog()
    val ready = makeDog().apply { bark() }
    fun bark() {}
    fun bark(text: String, times: Int) {}
    fun step() {}
    fun hide() {}
    fun ownOnly() {}
    fun make(): Cat = Cat()
    ${body(CALLS)}
}
fun top(dog: Dog) { dog.run { bark() } }
fun Cat.extended(dog: Dog) { dog.run { bark() } }
`;

/** Each file declares its own scope function, so none of these is the standard one. */
const REPLACED: Record<string, string> = {
  'Extension.kt': `package one
import app.models.Dog
fun Dog.run(block: () -> Unit) { block() }
class Owner {
    fun bark() {}
    fun call(dog: Dog) { dog.run { bark() } }
}
`,
  'Generic.kt': `package two
import app.models.Dog
fun <T> T.apply(block: (T) -> Unit) { block(this) }
class Owner {
    fun bark() {}
    fun call(dog: Dog) { dog.apply { this.bark() } }
}
`,
  'TopLevel.kt': `package three
import app.models.Dog
fun with(dog: Dog, block: () -> Unit) { block() }
class Owner {
    fun bark() {}
    fun call(dog: Dog) { with(dog) { bark() } }
}
`,
  'Inherited.kt': `package four
import app.models.Dog
open class Base { fun with(dog: Dog, block: () -> Unit) { block() } }
class Owner : Base() {
    fun bark() {}
    fun call(dog: Dog) { with(dog) { bark() } }
}
`,
  'Imported.kt': `package five
import app.models.Dog
import three.with
class Owner {
    fun bark() {}
    fun call(dog: Dog) { with(dog) { bark() } }
}
`,
};

describe('Kotlin scope function receivers', () => {
  const result = useFixture(
    'kotlin-scope-function-receivers',
    { 'Models.kt': MODELS, 'Owner.kt': SOURCE, ...REPLACED },
    { skipGraphPhases: true },
  );

  const calls = (caller: string) => {
    const callers = [...result().graph.iterNodes()].filter(({ id }) => id.startsWith(caller));
    expect(callers).toHaveLength(1);
    return getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.sourceId === callers[0].id)
      .map(({ rel }) => rel.targetId)
      .filter((id) => !id.startsWith('Class:'))
      .map((id) => id.replace(/^\w+:\w+\.kt:|@\d+:\d+/g, ''))
      .sort();
  };

  it.each(CALLS)('%s(%s) { %s }', (caller, _parameters, _body, expected) => {
    expect(calls(`Method:Owner.kt:Owner.${caller}#`)).toEqual(expected);
  });

  it('reads the receiver in a function outside a class', () => {
    expect(calls('Function:Owner.kt:top#')).toEqual(DOG);
    expect(calls('Function:Owner.kt:extended#')).toEqual(DOG);
  });

  it('reads the receiver in a property initializer', () => {
    const sources = (target: string) =>
      getRelationships(result(), 'CALLS')
        .filter(({ rel }) => rel.targetId.endsWith(target))
        .map(({ rel }) => rel.sourceId);
    const initializer = sources(':makeDog#0').filter((id) => !id.includes('Owner.made#'));
    expect(initializer).toHaveLength(1);
    expect(sources(':Dog.bark#0')).toContain(initializer[0]);
    expect(sources(':Owner.bark#0').includes(initializer[0])).toBe(false);
  });

  it.each(Object.keys(REPLACED))('%s does not use the standard function', (file) => {
    expect(calls(`Method:${file}:Owner.call#`)).toContain('Owner.bark#0');
    expect(calls(`Method:${file}:Owner.call#`).includes('Dog.bark#0')).toBe(false);
  });
});
