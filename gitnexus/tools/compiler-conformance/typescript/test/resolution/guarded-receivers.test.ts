import { test } from 'node:test';
import { locatedCalls } from '../../../native/graph.mjs';
import { comparePublishedCalls } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';

test('uses the nearest written predicate or assertion through callable copies', async () => {
  const tests = [
    ['direct', 'isBlue', 'Blue'],
    ['inferred', 'copy', 'Blue'],
    ['predicate', 'written', 'Blue'],
    ['erased', 'masked', 'Red'],
    ['nested', 'twice', 'Red'],
    ['outer', 'again', 'Red'],
    ['indirect', 'named', 'Red'],
    ['kept', 'query', 'Blue'],
    ['qualified', 'fromNamespace', 'Red'],
    ['qualifiedCopy', 'copiedNamespace', 'Red'],
    ['qualifiedPlain', 'raw', 'Blue'],
    ['defaultCopy', 'fromDefault', 'Red'],
    ['positive', 'typedArrow', 'Blue', 'typedArrow'],
    ['negative', 'plainArrow', 'Red', 'plainArrow'],
  ];
  const assertions = [
    ['narrowed', 'check', 'Blue', 'log'],
    ['discarded', 'ignored', 'Red', 'assertBlue'],
  ];
  const bodies = [
    ...tests.map(
      ([name, call]) => `export function ${name}(x: Red | Blue) { if (${call}(x)) x.save(); }`,
    ),
    ...assertions.map(
      ([name, call]) => `export function ${name}(x: Red | Blue) { ${call}(x); x.save(); }`,
    ),
  ];
  await assertCachedCalls(
    {
      'owners.ts': `export class Red { readonly tag = 'red'; save() {} }
export class Blue { readonly tag = 'blue'; save() {} }
export function isBlue(x: Red | Blue): x is Blue { return x.tag === 'blue'; }
export function assertBlue(x: Red | Blue): asserts x is Blue { if (x.tag !== 'blue') throw 1; }
export function log(x: Red | Blue) {}
export const typedArrow: (x: Red | Blue) => x is Blue = x => x.tag === 'blue';
export const plainArrow: (x: Red | Blue) => boolean = (x): x is Blue => x.tag === 'blue';
export default isBlue;`,
      'app.ts': `import choose, { Red, Blue, isBlue, assertBlue, log, typedArrow, plainArrow } from './owners.js';
import * as owners from './owners.js';
type Test = (x: Red | Blue) => boolean;
const copy = isBlue;
const written: (x: Red | Blue) => x is Blue = copy;
const masked: (x: Red | Blue) => boolean = isBlue;
const twice = masked;
const again: (x: Red | Blue) => boolean = written;
const named: Test = isBlue;
const query: typeof isBlue = isBlue;
const fromNamespace: (x: Red | Blue) => boolean = owners.isBlue;
const copiedNamespace = fromNamespace;
const raw = owners.isBlue;
const fromDefault: (x: Red | Blue) => boolean = choose;
const check: (x: Red | Blue) => asserts x is Blue = log;
const ignored: (x: Red | Blue) => void = assertBlue;
${bodies.join('\n')}`,
    },
    [...tests, ...assertions].flatMap(([name, , owner, target = 'isBlue']) => [
      `Function:app.ts:${name} -> Function:owners.ts:${target}`,
      `Function:app.ts:${name} -> Method:owners.ts:${owner}.save#0`,
    ]),
    ({ graph, repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS, publishedCalls } = compilerReport(repoPath);
      const selected = CALLS.sites.flatMap((site, i) =>
        publishedCalls[i].member ? [{ ...site, caller: publishedCalls[i].caller }] : [],
      );
      comparePublishedCalls(selected, locatedCalls(graph, new Set(['save'])), []);
    },
  );
});

test('follows published immutable callable copies without confusing equal source ranges', async () => {
  const owners = {
    local: 'isRed',
    direct: 'isBlue',
    copied: 'isBlue',
    named: 'isBlue',
    namespace: 'isBlue',
    saved: 'isBlue',
    twice: 'isBlue',
    again: 'isBlue',
    lambda: 'more',
  };
  await assertCachedCalls(
    {
      'owners.ts': `export class Red { readonly tag='r'; save() {} }
export class Blue { readonly tag='b'; save() {} }
export function isBlue(x: Red | Blue): x is Blue { return x.tag === 'b'; }
export const selected = isBlue;
export function isRed(x: Red | Blue): x is Red { return x.tag === 'r'; }
export const second = selected;
const internal = selected;
export { internal as renamed };
export const more = (x: Red | Blue): x is Blue => x.tag === 'b';
export const arrow = more;`,
      'barrel.ts': "export { selected as visible, second, renamed, arrow } from './owners.js';",
      'app.ts': `import { Red, Blue, isRed, selected } from './owners.js';
import { visible, second, renamed, arrow } from './barrel.js';
import * as ns from './barrel.js';
export const unrelated = isRed;
const copy = selected;
const alias = ns.visible;
export function local(x: Red | Blue) { if (unrelated(x)) x.save(); }
export function direct(x: Red | Blue) { if (selected(x)) x.save(); }
export function copied(x: Red | Blue) { if (copy(x)) x.save(); }
export function named(x: Red | Blue) { if (visible(x)) x.save(); }
export function namespace(x: Red | Blue) { if (ns.visible(x)) x.save(); }
export function saved(x: Red | Blue) { if (alias(x)) x.save(); }
export function twice(x: Red | Blue) { if (second(x)) x.save(); }
export function again(x: Red | Blue) { if (renamed(x)) x.save(); }
export function lambda(x: Red | Blue) { if (arrow(x)) x.save(); }
export function shadow(x: Red | Blue, selected: (y: Red | Blue) => boolean) { if (selected(x)) x.save(); }`,
    },
    [
      ...Object.entries(owners).flatMap(([name, target]) => [
        `Function:app.ts:${name} -> Function:owners.ts:${target}`,
        `Function:app.ts:${name} -> Method:owners.ts:${target === 'isRed' ? 'Red' : 'Blue'}.save#0`,
      ]),
      'Function:app.ts:shadow -> Method:owners.ts:Red.save#0',
    ],
    ({ graph, repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS, publishedCalls } = compilerReport(repoPath);
      const calls = CALLS.sites.map((site, i) => ({ ...site, caller: publishedCalls[i].caller }));
      comparePublishedCalls(
        calls,
        locatedCalls(graph, new Set(['isBlue', 'isRed', 'more', 'save'])),
        [],
      );
    },
  );
});

test('receiver guards survive file-result replay and do not leak to unguarded uses', async () => {
  await assertCachedCalls(
    {
      'owners.ts': `
        export class First { readonly tag = "first"; run() {} }
        export class Second { readonly tag = "second"; run() {} }
        export class Other { run() {} }
        export function isSecond(v: First | Second): v is Second { return v.tag === "second"; }
      `,
      'app.ts': `
        import { First, Second, Other, isSecond as choose } from './owners.js';
        export function tagged(v: First | Second) {
          if (v.tag === "second") v.run();
        }
        export function checked(v: First | Second) {
          if (choose(v)) v.run();
        }
        export function shadowed(v: First | Second, other: Other) {
          if (v.tag === "second") { const v = other; v.run(); }
        }
        export function joined(v: First | Second) {
          if (v.tag === "second") void v;
          v.run();
        }
        export function afterSwitch(v: First | Second) {
          switch (v.tag) { case "first": return; }
          v.run();
        }
        export function reachedByBreak(v: First | Second) {
          switch (v.tag) { case "first": break; }
          v.run();
        }
        export function reassigned(v: First | Second, replacement: First) {
          if (v.tag === "second") { v = replacement; v.run(); }
        }
        export function alias(v: First | Second) {
          const { tag: kind } = v;
          if (kind === "second") v.run();
        }
        export function changed(v: First | Second, replacement: First) {
          const selected = choose(v);
          v = replacement;
          if (selected) v.run();
        }
        export function inside(v: First | Second, replacement: Second) {
          if (v.tag === "first" && (v = replacement)) v.run();
        }
        export function updated(v: First | Second, replacement: Second) {
          if (v instanceof First && (v = replacement)) v.run();
        }
        export function earlier(v: First | Second, replacement: Second) {
          v instanceof First && v.run();
          v instanceof First && (v = replacement) && v.run();
        }
        export function opposite(v: First | Second, replacement: First) {
          if (!(v instanceof First) && (v = replacement)) v.run();
        }
      `,
    },
    [
      'Function:app.ts:tagged -> Method:owners.ts:Second.run#0',
      'Function:app.ts:checked -> Function:owners.ts:isSecond',
      'Function:app.ts:checked -> Method:owners.ts:Second.run#0',
      'Function:app.ts:shadowed -> Method:owners.ts:Other.run#0',
      'Function:app.ts:joined -> Method:owners.ts:First.run#0',
      'Function:app.ts:afterSwitch -> Method:owners.ts:Second.run#0',
      'Function:app.ts:reachedByBreak -> Method:owners.ts:First.run#0',
      'Function:app.ts:reassigned -> Method:owners.ts:First.run#0',
      'Function:app.ts:alias -> Method:owners.ts:Second.run#0',
      'Function:app.ts:changed -> Function:owners.ts:isSecond',
      'Function:app.ts:changed -> Method:owners.ts:First.run#0',
      'Function:app.ts:inside -> Method:owners.ts:Second.run#0',
      'Function:app.ts:updated -> Method:owners.ts:Second.run#0',
      'Function:app.ts:earlier -> Method:owners.ts:First.run#0',
      'Function:app.ts:earlier -> Method:owners.ts:Second.run#0',
      'Function:app.ts:opposite -> Method:owners.ts:First.run#0',
    ],
  );
});

test('constructor guards apply to direct member calls without a generic result', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Base { run() {} }
class Child extends Base { run() {} }
export function loop(v: Base) {
  while (v instanceof Child) { v.run(); break; }
}
export function matched(v: Base) {
  switch (true) { case v instanceof Child: v.run(); break; }
}
export function fallthrough(v: Base, flag: boolean) {
  switch (true) { case flag: case v instanceof Child: v.run(); break; }
}
export function alias(v: Base) {
  const ok = v instanceof Child;
  if (ok) v.run();
}
export function changed(v: Base, replacement: Base) {
  const ok = v instanceof Child;
  v = replacement;
  if (ok) v.run();
}`,
    },
    [
      'Function:app.ts:loop -> Method:app.ts:Child.run#0',
      'Function:app.ts:matched -> Method:app.ts:Child.run#0',
      'Function:app.ts:fallthrough -> Method:app.ts:Base.run#0',
      'Function:app.ts:alias -> Method:app.ts:Child.run#0',
      'Function:app.ts:changed -> Method:app.ts:Base.run#0',
    ],
  );
});

test('assignments narrow only incompatible union arms and retain no invalid constructors', async () => {
  await assertCachedCalls(
    {
      'models.ts': `
        export class A { kind = 'a' as const; run() {} }
        export class B { kind = 'b' as const; run() {} }
        export class C { kind = <const>'c'; run() {} }
        export class D { constructor(readonly id: number) {} run() {} }
        export class Other { other = true; run() {} }
      `,
      'app.ts': `
        import { type A, type B, B as Factory, C, D, Other } from './models.js';
        export function saved(x: A | B | C) {
          const fresh = new Factory();
          x = fresh;
          const copy = x;
          x = new C();
          copy.run();
          x.run();
        }
        export function conditional(x: A | B, flag: boolean) { if (flag) x = new Factory(); x.run(); }
        export function changed(x: A | D) { x = new D(1); x.run(); }
        export function invalid(x: A | D) { x = new D('bad'); x.run(); }
        export function alias(x: A | D) { const v = new D(); x = v; x.run(); }
        export function wrong(x: A | B) { x = new Other(); x.run(); }
        export function wrongArgument(x: A | B, y: Other) { x = y; x.run(); }
        export function copied(x: A | D) { x = new D(); const saved = x; saved.run(); }
        export function uninitialized() { let x: A | B; x.run(); }
      `,
    },
    [
      'Function:app.ts:saved -> Class:models.ts:B',
      'Function:app.ts:saved -> Class:models.ts:C',
      'Function:app.ts:saved -> Method:models.ts:B.run#0',
      'Function:app.ts:saved -> Method:models.ts:C.run#0',
      'Function:app.ts:conditional -> Class:models.ts:B',
      'Function:app.ts:conditional -> Method:models.ts:A.run#0',
      'Function:app.ts:changed -> Class:models.ts:D',
      'Function:app.ts:changed -> Method:models.ts:D.run#0',
      'Function:app.ts:wrong -> Class:models.ts:Other',
    ],
  );
});

test('uses incompatible method results while preserving compatible union owners', async () => {
  await assertCachedCalls(
    {
      'models.ts': `
        export type Label = string;
        export class Count { run() { return 1; } }
        export class Action { run() {} }
        export class Broad { run(): unknown { return 1; } }
        export class Tag { run(): 'tag' { return 'tag'; } }
        export class Text { run(): Label { return 'value'; } }
        export class AsyncCount { run(): Promise<number> { return Promise.resolve(1); } }
        export class AsyncText { run(): Promise<string> { return Promise.resolve('ok'); } }
      `,
      'app.ts': `
        import { Text, Count, Action, Broad, Tag, AsyncCount, AsyncText } from './models.js';
        export function distinct(x: Count | Text) { x = new Text(); x.run(); }
        export function peer(x: Action | Text) { x = new Text(); x.run(); }
        export function open(x: Broad | Text) { x = new Text(); x.run(); }
        export function direct(x: Tag | Text) { x = new Text(); x.run(); }
        export function narrow(x: Text | Tag) { x = new Tag(); x.run(); }
        export function asyncResult(x: AsyncCount | AsyncText) { x = new AsyncText(); x.run(); }
        export function earlier() {
          var x: Count | Text = new Text();
          x.run();
          var x: Count | Text = new Count();
          x.run();
        }
      `,
    },
    [
      'Function:app.ts:distinct -> Class:models.ts:Text',
      'Function:app.ts:distinct -> Method:models.ts:Text.run#0',
      'Function:app.ts:peer -> Class:models.ts:Text',
      'Function:app.ts:peer -> Method:models.ts:Action.run#0',
      'Function:app.ts:open -> Class:models.ts:Text',
      'Function:app.ts:open -> Method:models.ts:Broad.run#0',
      'Function:app.ts:direct -> Class:models.ts:Text',
      'Function:app.ts:direct -> Method:models.ts:Text.run#0',
      'Function:app.ts:narrow -> Class:models.ts:Tag',
      'Function:app.ts:narrow -> Method:models.ts:Tag.run#0',
      'Function:app.ts:asyncResult -> Class:models.ts:AsyncText',
      'Function:app.ts:asyncResult -> Method:models.ts:AsyncText.run#0',
      'Function:app.ts:earlier -> Class:models.ts:Text',
      'Function:app.ts:earlier -> Class:models.ts:Count',
      'Function:app.ts:earlier -> Method:models.ts:Text.run#0',
      'Function:app.ts:earlier -> Method:models.ts:Count.run#0',
    ],
  );
});

for (const ext of ['js', 'ts']) {
  test(`a token touching a closed block sees the outer receiver in .${ext}`, async () => {
    await assertCachedCalls(
      {
        [`models.${ext}`]: `
          export class Inner { run() {} }
          export class Outer { run() {} }
          export class Decoy { run() {} }
        `,
        [`app.${ext}`]: `
          import { Inner, Outer } from './models.js';
          export function touching() {
            const x = new Outer();
            { const x = new Inner(); }x.run();
          }
          export function inside() {
            const x = new Outer();
            { const x = new Inner(); x.run(); }
          }
        `,
      },
      [
        `Function:app.${ext}:touching -> Class:models.${ext}:Inner`,
        `Function:app.${ext}:touching -> Class:models.${ext}:Outer`,
        `Function:app.${ext}:touching -> Method:models.${ext}:Outer.run#0`,
        `Function:app.${ext}:inside -> Class:models.${ext}:Inner`,
        `Function:app.${ext}:inside -> Class:models.${ext}:Outer`,
        `Function:app.${ext}:inside -> Method:models.${ext}:Inner.run#0`,
      ],
    );
  });
}

test('assignments narrow destructured union parameters at the selected leaf', async () => {
  await assertCachedCalls(
    {
      'models.ts': `
        export class Left { left = true; run() {} }
        export class Right { right = true; run() {} }
        export class Decoy { run() {} }
      `,
      'app.ts': `
        import { Left, Right } from './models.js';
        export function nested({ pair: { x: v } }: { pair: { x: Right | Left } }) {
          v = new Left();
          v.run();
        }
        export function named([v]: [value: Left | Right]) {
          v = new Right();
          v.run();
        }
        export function commonSignature({ v }: { v: Right | Left }) {
          v.run();
        }
        export function dynamic({ v }: { v: any }) {
          v.run();
        }
      `,
    },
    [
      'Function:app.ts:nested -> Class:models.ts:Left',
      'Function:app.ts:nested -> Method:models.ts:Left.run#0',
      'Function:app.ts:named -> Class:models.ts:Right',
      'Function:app.ts:named -> Method:models.ts:Right.run#0',
      // The checker selects the first compatible declaration, even in reversed source order.
      'Function:app.ts:commonSignature -> Method:models.ts:Left.run#0',
    ],
  );
});

test('distinguishes grouped bigint guards and normalizes predicate parameter names', async () => {
  await assertCachedCalls(
    {
      'app.ts': String.raw`
class Numeric { readonly kind = -1; run() {} }
class Large { readonly kind = -1n; run() {} }
export function grouped(x: Numeric | Large) {
  if (x.kind === -(1n)) x.run();
}
export function numeric(x: Numeric | Large) {
  if (x.kind === -(1)) x.run();
}
function isLarge(x: Numeric | Large): \u0078 is Large { return x.kind === -1n; }
function checkLarge(\u0078: Numeric | Large): x is Large { return x.kind === -1n; }
export function checked(x: Numeric | Large) {
  if (isLarge(x)) x.run();
}
export function reversed(x: Numeric | Large) {
  if (checkLarge(x)) x.run();
}
`,
    },
    [
      'Function:app.ts:grouped -> Method:app.ts:Large.run#0',
      'Function:app.ts:numeric -> Method:app.ts:Numeric.run#0',
      'Function:app.ts:checked -> Function:app.ts:isLarge',
      'Function:app.ts:checked -> Method:app.ts:Large.run#0',
      'Function:app.ts:reversed -> Function:app.ts:checkLarge',
      'Function:app.ts:reversed -> Method:app.ts:Large.run#0',
    ],
  );
});

test('matches discriminants before choosing an owner in nullable unions', async () => {
  await assertCachedCalls(
    {
      'pets.ts': `export class Cat { readonly kind = 'cat'; speak() {} }
export class Dog { readonly kind = 'dog'; speak() {} }
export type Pet = Cat | Dog | null;`,
      'app.ts': `import { Cat, Dog, Pet } from './pets';
function checked(x: Cat | Dog | null) {
  if (x && x.kind === 'dog') x.speak();
}
function optional(x: Cat | Dog | undefined) {
  if (x?.kind === 'dog') x.speak();
}
function aliased(x: Pet) {
  if (!x) return;
  if (x.kind === 'dog') x.speak();
}
function shadow(x: Cat | Dog | null, cat: Cat) {
  if (x && x.kind === 'dog') { const x = cat; x.speak(); }
}
function aliasedWrite(x: Pet, dog: Dog) {
  if (x?.kind === 'cat') { x = dog; x.speak(); }
}
function conditional(x: Pet, dog: Dog, flag: boolean) {
  if (x && x.kind === 'cat') { if (flag) x = dog; x.speak(); }
}
function consume(x: Cat | Dog | null) { return x?.kind; }
function reset(x: Cat | Dog | null, dog: Dog) {
  consume(x);
  if (x && x.kind === 'cat') { x = dog; x.speak(); }
}`,
    },
    [
      'Function:app.ts:checked -> Method:pets.ts:Dog.speak#0',
      'Function:app.ts:optional -> Method:pets.ts:Dog.speak#0',
      'Function:app.ts:aliased -> Method:pets.ts:Dog.speak#0',
      'Function:app.ts:shadow -> Method:pets.ts:Cat.speak#0',
      'Function:app.ts:aliasedWrite -> Method:pets.ts:Dog.speak#0',
      'Function:app.ts:reset -> Function:app.ts:consume',
      'Function:app.ts:reset -> Method:pets.ts:Dog.speak#0',
    ],
  );
});
