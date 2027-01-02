import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

const MODELS = `package app.models

interface Swimmer { fun swim() {} }
open class Animal { fun eat() {} }
open class Dog : Animal(), Swimmer {
    val friend: Dog = this
    val cat: Cat = Cat()
    fun next(): Dog = this
    fun bark() {}
    fun bark(times: Int) {}
    fun feed(food: Cat) {}
    fun chosen(): Cat = Cat()
    fun unsure(): Cat = Cat()
    fun unsure(times: Int): Dog = this
    private fun hide() {}
    protected fun guard() {}
    companion object { fun make(): Dog = Dog() }
}
class Cat {
    fun bark() {}
    fun meow() {}
}
class Pup {
    fun bark() {}
    fun run(times: Int) {}
    fun apply(cat: Cat) {}
}
open class Cat2 { fun bark() {} }
class Task {
    fun run() {}
    fun apply(block: (Int, Int) -> Unit) {}
    fun step() {}
}
class Runner2 {
    fun run(block: () -> Unit) { block() }
    fun apply(block: (Runner2) -> Unit) { block(this) }
    fun step() {}
}
open class Barker { fun yap() {} }
class Job {
    val run: Boolean = true
    fun step() {}
}
class Callable {
    val run: (() -> Unit) -> Unit = {}
    fun step() {}
}
class Hidden {
    private fun run(block: () -> Unit) { block() }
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
const CAT2 = ['Cat2.bark#0'];
const YAP = ['Barker.yap#0'];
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
  ['protected_', 'dog: Dog', 'dog.run { guard() }', ['Owner.guard#0']],
  ['filePrivate', 'dog: Dog', 'dog.run { brush() }', ['brush#0~receiver:Dog']],
  ['filePrivateWith', 'dog: Dog', 'with(dog) { brush() }', ['brush#0~receiver:Dog']],
  // A member comes before a local extension, which comes before the class around it.
  ['localMember', 'dog: Dog', 'fun Dog.bark() {}; dog.run { bark() }', DOG],
  [
    'localExtension',
    'dog: Dog',
    'fun Dog.step() {}; dog.run { step() }',
    ['Owner.localExtension.step#0~receiver:Dog'],
  ],
  ['localOther', 'dog: Dog', 'fun Cat.eat() {}; dog.run { eat() }', ['Animal.eat#0']],
  // A function type in a property takes the lambda, and so does a class with `invoke`.
  // The receiver of an inner call is looked up in the same order.
  ['chosen_', 'dog: Dog', 'dog.run { chosen().run { bark() } }', ['Cat.bark#0', 'Dog.chosen#0']],
  [
    'chosenOwn',
    'cat: Cat',
    'cat.run { chosen().run { bark() } }',
    ['Dog.bark#0', 'Owner.chosen#0'],
  ],
  ['unsure_', 'dog: Dog', 'dog.run { unsure().run { this.bark() } }', ['Dog.unsure#0']],
  ['callableProperty', 'task: Callable', 'task.run { step() }', ['Callable.run', 'Owner.step#0']],
  ['inheritedProperty', '', 'basePet.run { bark() }', DOG],
  ['inheritedOuter', 'cat: Cat', 'cat.run { baseOnly() }', ['Base.baseOnly#0']],
  // Named arguments, in any order.
  ['named', 'dog: Dog', 'with(receiver = dog) { bark() }', DOG],
  ['namedBoth', 'dog: Dog', 'with(receiver = dog, block = { bark() })', DOG],
  ['namedSwapped', 'dog: Dog', 'with(block = { bark() }, receiver = dog)', DOG],
  ['namedRun', 'dog: Dog', 'dog.run(block = { bark() })', DOG],
  // `kotlin` can be a variable. Otherwise it is the package.
  ['kotlinParameter', 'kotlin: Dog', 'kotlin.run { bark() }', DOG],
  ['kotlinLocal', '', 'val kotlin = Dog(); kotlin.apply { bark() }', DOG],
  ['kotlinPackage', '', 'kotlin.run { bark() }', OWN],
  ['kotlinWith', 'dog: Dog', 'kotlin.with(dog) { bark() }', DOG],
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

/** A member of that name that cannot take the lambda does not replace the standard function. */
const NOT_REPLACED: Call[] = [
  ['otherParameter', 'pup: Pup', 'pup.run({ bark() })', ['Pup.bark#0']],
  ['otherClass', 'pup: Pup', 'pup.apply({ bark() })', ['Pup.bark#0']],
  ['otherCount', 'task: Task', 'task.apply { step() }', ['Task.step#0']],
  ['otherProperty', 'job: Job', 'job.run { step() }', ['Job.step#0']],
  ['otherPrivate', 'hidden: Hidden', 'hidden.run { step() }', ['Hidden.step#0']],
];

/** As above, but the calls are in a function inside the lambda, which has the row's name. */
const NESTED: Call[] = [
  ['inFunction', 'dog: Dog', 'dog.run { fun inFunction() { bark() } }', DOG],
  ['inFunctionThis', 'dog: Dog', 'dog.run { fun inFunctionThis() { this.bark() } }', DOG],
  [
    'inFunctionOwn',
    'dog: Dog',
    'dog.run { fun inFunctionOwn() { ownOnly() } }',
    ['Owner.ownOnly#0'],
  ],
  ['inFunctionTwice', 'dog: Dog', 'dog.run { fun f() { fun inFunctionTwice() { bark() } } }', DOG],
  ['inFunctionUnknown', '', 'with(missing()) { fun inFunctionUnknown() { this.bark() } }', []],
  ['aroundFunction', 'dog: Dog', 'fun aroundFunction() { dog.run { bark() } }', DOG],
  ['outsideFunction', 'dog: Dog', 'fun outsideFunction() { this.bark() }; dog.run { }', OWN],
  [
    'inFunctionField',
    'dog: Dog',
    'dog.run { fun inFunctionField() { cat.run { meow() } } }',
    ['Cat.meow#0'],
  ],
  // The receiver of a function, a class or an object in the lambda comes first.
  ['inExtension', 'dog: Dog', 'dog.run { fun Cat.inExtension() { bark() } }', ['Cat.bark#0']],
  [
    'inExtensionThis',
    'dog: Dog',
    'dog.run { fun Cat.inExtensionThis() { this.bark() } }',
    ['Cat.bark#0'],
  ],
  [
    'inExtensionOuter',
    'dog: Dog',
    'dog.run { fun Cat.inExtensionOuter() { eat() } }',
    ['Animal.eat#0'],
  ],
  ['inClass', 'dog: Dog', 'dog.run { class L1 { fun inClass() { bark() } } }', DOG],
  [
    'inInner',
    'dog: Dog',
    'dog.run { class L2 { inner class M { fun inInner() { bark() } } } }',
    DOG,
  ],
  [
    'inClassOwn',
    'dog: Dog',
    'dog.run { class L3 { fun bark() {}; fun inClassOwn() { bark() } } }',
    ['L3.bark#0'],
  ],
  [
    'inClassBase',
    'dog: Dog',
    'dog.run { class L4 : Cat2() { fun inClassBase() { bark() } } }',
    CAT2,
  ],
  [
    'inClassThis',
    'dog: Dog',
    'dog.run { class L5 : Cat2() { fun inClassThis() { this.bark() } } }',
    CAT2,
  ],
  ['inObject', 'dog: Dog', 'dog.run { object { fun inObject() { bark() } } }', DOG],
  [
    'inObjectOuter',
    'dog: Dog',
    'dog.run { object : Barker() { fun inObjectOuter() { bark() } } }',
    DOG,
  ],
  [
    'inObjectBase',
    'dog: Dog',
    'dog.run { object : Barker() { fun inObjectBase() { yap() } } }',
    YAP,
  ],
  [
    'inObjectFirst',
    'dog: Dog',
    'dog.run { object : Cat2() { fun inObjectFirst() { bark() } } }',
    CAT2,
  ],
];

const body = (calls: readonly Call[]) =>
  calls.map(([name, parameters, code]) => `fun ${name}(${parameters}) { ${code} }`).join('\n    ');

const SOURCE = `package app

import app.models.*

open class Base {
    val basePet: Dog = Dog()
    fun baseOnly() {}
}
class Owner : Base() {
    private val pet: Dog = Dog()
    val ready = makeDog().apply { bark() }
    fun bark() {}
    fun bark(text: String, times: Int) {}
    fun step() {}
    fun hide() {}
    fun guard() {}
    fun ownOnly() {}
    fun make(): Cat = Cat()
    fun chosen(): Dog = Dog()
    fun unsure(): Dog = Dog()
    ${body(CALLS)}
    ${body(NESTED.map(([name, ...call]) => [`${name}_`, ...call]))}
    ${body(NOT_REPLACED)}
}
private fun Dog.brush() {}
fun top(dog: Dog) { dog.run { bark() } }
fun Cat.extended(dog: Dog) { dog.run { bark() } }
fun Cat.around(dog: Dog) { dog.run { meow() } }
class Puppy : Dog() { fun guarded(puppy: Puppy) { puppy.run { guard() } } }
class Outer : Base() {
    fun topLevel() {}
    class Nested { fun nested(dog: Dog) { dog.run { baseOnly() } } }
    inner class Inner { fun inner(dog: Dog) { dog.run { baseOnly(); topLevel() } } }
}
`;

/** Each call reaches a project function, declared in the file or imported from another. */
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
  'Supertype.kt': `package eleven
import app.models.Animal
import app.models.Dog
fun Animal.run(block: () -> Unit) { block() }
class Owner {
    fun bark() {}
    fun call(dog: Dog) { dog.run { bark() } }
}
`,
  'Star.kt': `package twelve
import app.models.Dog
import three.*
class Owner {
    fun bark() {}
    fun call(dog: Dog) { with(dog) { bark() } }
}
`,
  'PastOther.kt': `package thirteen
import app.models.Cat
import app.models.Dog
fun with(dog: Dog, block: () -> Unit) { block() }
class Owner {
    fun bark() {}
    fun with(cat: Cat, block: () -> Unit) { block() }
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

/** Each file can see a scope function of the project that does not take a `Dog`. */
const UNRELATED: Record<string, string> = {
  'OtherReceiver.kt': `package six
import app.models.Dog
fun String.run(block: () -> Unit) { block() }
class Owner {
    fun bark() {}
    fun call(dog: Dog) { dog.run { bark() } }
}
`,
  'OtherBound.kt': `package seven
import app.models.Cat
import app.models.Dog
fun <T : Cat> T.apply(block: () -> Unit) { block() }
class Owner {
    fun bark() {}
    fun call(dog: Dog) { dog.apply { bark() } }
}
`,
  'OtherArgument.kt': `package eight
import app.models.Cat
import app.models.Dog
fun with(cat: Cat, block: () -> Unit) { block() }
class Owner {
    fun bark() {}
    fun call(dog: Dog) { with(dog) { bark() } }
}
`,
  'OtherNullable.kt': `package fourteen
import app.models.Animal
import app.models.Dog
fun Animal.run(block: () -> Unit) { block() }
class Owner {
    fun bark() {}
    fun call(dog: Dog?) { dog.run { this?.bark() } }
}
`,
  'OtherLambda.kt': `package nine
import app.models.Dog
fun Dog.run(times: Int) {}
class Owner {
    fun bark() {}
    fun call(dog: Dog) { dog.run({ bark() }) }
}
`,
  'MemberExtension.kt': `package ten
import app.models.Dog
class Owner {
    fun bark() {}
    fun String.run(block: () -> Unit) { block() }
    fun call(dog: Dog) { dog.run { bark() } }
}
`,
};

describe('Kotlin scope function receivers', () => {
  const result = useFixture(
    'kotlin-scope-function-receivers',
    { 'Models.kt': MODELS, 'Owner.kt': SOURCE, ...REPLACED, ...UNRELATED },
    { skipGraphPhases: true },
  );

  const calls = (caller: string | RegExp) => {
    const callers = [...result().graph.iterNodes()].filter(({ id }) =>
      typeof caller === 'string' ? id.startsWith(caller) : caller.test(id),
    );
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

  it.each(NESTED)('%s(%s) { %s }', (caller, _parameters, _body, expected) => {
    expect(calls(new RegExp(`^(Function|Method):Owner\\.kt:.*\\b${caller}[@#]`))).toEqual(expected);
  });

  it.each(NOT_REPLACED)('%s(%s) { %s }', (caller, _parameters, _body, expected) => {
    const found = calls(`Method:Owner.kt:Owner.${caller}#`);
    expect(found).toContain(expected[0]);
    expect(found.some((id) => id.startsWith('Owner.'))).toBe(false);
  });

  it('reads the receiver in a function outside a class', () => {
    expect(calls('Function:Owner.kt:top#')).toEqual(DOG);
    expect(calls('Function:Owner.kt:extended#')).toEqual(DOG);
    expect(calls('Function:Owner.kt:around#')).toEqual(['Cat.meow#0']);
  });

  it('reads a protected member in a subclass', () => {
    expect(calls('Method:Owner.kt:Puppy.guarded#')).toEqual(['Dog.guard#0']);
  });

  it('reads the class around an inner class only', () => {
    expect(calls('Method:Owner.kt:Inner.inner#')).toEqual(['Base.baseOnly#0', 'Outer.topLevel#0']);
    expect(calls('Method:Owner.kt:Nested.nested#')).toEqual([]);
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

  it.each(Object.keys(UNRELATED))('%s uses the standard function', (file) => {
    expect(calls(`Method:${file}:Owner.call#`)).toContain('Dog.bark#0');
    expect(calls(`Method:${file}:Owner.call#`).includes('Owner.bark#0')).toBe(false);
  });
});
