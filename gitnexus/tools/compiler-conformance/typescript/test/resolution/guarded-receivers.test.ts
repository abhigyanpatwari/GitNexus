import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { bundledParseWorker, runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { createFileResultsFixture } from '../../../../../test/helpers/file-results-fixture.js';
import { locatedCalls } from '../../../native/graph.mjs';
import { compareProject, comparePublishedCalls } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { runPipelineFromRepo, writeFixtureRepo } from '../../../support/fixtures.js';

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

test('subtracts the selected constructor from JSDoc and TypeScript unions on replay', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-instance-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const storage = path.join(root, 'store');
  const cases = [
    ['after', 'User | Admin', 'if (v instanceof Admin) return v.grant(); return v.save()'],
    ['opposite', 'Admin | User', 'return v instanceof Admin ? v.grant() : v.save()'],
    ['aliased', 'Admin | User', 'if (!(v instanceof Actual)) return v.save()'],
    ['namespace', 'User | Admin', 'if (v instanceof api.Admin) return; return v.save()'],
    ['derived', 'Child | User', 'if (v instanceof Admin) return; return v.save()'],
    ['parent', 'Child | Admin', 'if (v instanceof Child) return; return v.common()'],
    [
      'chain',
      'Guest | User | Admin',
      'if (v instanceof Actual) return; if (v instanceof Guest) return; return v.save()',
    ],
    ['sameName', 'Admin | Other', 'if (v instanceof Admin) return; return v.common()'],
    ['sameShape', 'Admin | Twin', 'if (v instanceof Actual) return; return v.common()'],
    ['nullable', 'User | Admin | null', 'if (v instanceof Actual) return; return v?.save()'],
    [
      'snapshot',
      'User | Admin',
      'if (v instanceof Admin) return; const copy = v; v = new Admin(); return copy.save()',
    ],
    [
      'rewritten',
      'User | Admin',
      'if (v instanceof Actual) return; v = new Admin(); return v.grant()',
    ],
    [
      'shadow',
      'Admin | User',
      'const Admin = Guest; if (v instanceof Admin) return; return v.save()',
    ],
    ['predicate', 'Custom | User', 'if (v instanceof Custom) return; return v.save()'],
    ['computed', 'Opaque | User', 'if (v instanceof Opaque) return; return v.save()'],
  ];
  const imports = `import { User, Admin, Admin as Actual, Child, Guest, Twin, Custom, Opaque, Holder } from './owners.js';
import * as api from './owners.js';
import { Admin as Other } from './decoy.js';
`;
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        allowJs: true,
        checkJs: true,
        strict: true,
        noEmit: true,
        target: 'ES2023',
        module: 'ESNext',
        types: [],
      },
    }),
    'owners.ts': `export class Admin { grant() {} common() {} }
export class User { save() {} }
export class Child extends Admin { child() {} common() {} }
export class Guest { view() {} }
export class Twin { grant() {} common() {} }
export class Custom { static [Symbol.hasInstance](x: unknown): x is User { return x instanceof User } }
const key: typeof Symbol.hasInstance = Symbol.hasInstance;
export class Opaque { static [key](x: unknown): x is { save(): void } { return x instanceof User } }
export class Holder { inside = new User() }`,
    'decoy.ts': `export class Admin { grant() {} common() {} }
export class User { save() {} }`,
    'typed.ts':
      imports +
      cases
        .map(([name, union, body]) => `export function ${name}(v: ${union}) { ${body} }`)
        .join('\n') +
      `
function id<T>(value: T): T { return value; }
export function generic(v: Admin | User) { if (v instanceof Admin) return; return id(v).save() }
export function copied(v: Admin | User) { if (v instanceof Admin) return; const copy = v; return id(copy).save() }
export function base(v: Child | Admin) { if (v instanceof Child) return; return id(v).common() }
export function replaced(v: Admin | User) { if (v instanceof Admin) return; v = new Admin(); return id(v).grant() }
export function property(v: Admin | Holder) { if (v instanceof Admin) return; return v.inside.save() }
export function opaque(v: Custom | User) { if (v instanceof Custom) return; return id(v).save() }
export function genericChain(v: Admin | User | Guest) { if (v instanceof Admin) return; if (v instanceof Guest) return; return id(v).save() }`,
    'plain.js':
      imports +
      cases
        .map(
          ([name, union, body]) =>
            `/** @param {${union}} v */\nexport function ${name}(v) { ${body} }`,
        )
        .join('\n'),
  });
  // Neither the shadowing value nor a custom Symbol.hasInstance excludes
  // Admin or proves User. Each final save() is rejected at its exact span.
  const diagnostics = [
    'plain.js:29:90 TS2339',
    'plain.js:31:73 TS2339',
    'plain.js:33:72 TS2339',
    'typed.ts:16:104 TS2339',
    'typed.ts:17:88 TS2339',
    'typed.ts:18:87 TS2339',
    'typed.ts:25:89 TS2339',
  ];
  const identity = await runtimeParseIdentity();
  const cache = await loadParseCache(storage, identity, storage);
  const cold = await compareProject(repo, { parseCache: cache, workerPoolSize: 1 }, diagnostics);
  t.assert.equal(cold.pipeline.usedWorkerPool, true);
  t.assert.equal(cold.counts.CALLS, 46);
  await saveParseCache(storage, cache);
  const replay = await loadParseCache(storage, identity, storage);
  const warm = await compareProject(repo, { parseCache: replay, workerPoolSize: 1 }, diagnostics);
  t.assert.equal(warm.pipeline.usedWorkerPool, false);
  t.assert.equal(warm.pipeline.parseCacheHitFileCount, 4);
  t.assert.deepEqual(warm.counts, cold.counts);
});

test('uses predicate subtype declarations and preserves compatible parent arms on replay', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-union-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const storage = path.join(root, 'store');
  writeFixtureRepo(repo, {
    'owners.ts': `export class Base { readonly base = 0; save() {} }
export class Child extends Base { readonly child = 0; save() {} }
export class Grand extends Child { readonly grand = 0; save() {} }
export class Twin extends Base { static marker = 0; save() {} }
export class Extra extends Base { item?: number; save() {} }
export class WithOption extends Base { help?(): void; save() {} }
export function isOption(v: Choice): v is WithOption { return v instanceof WithOption; }
export class Other { readonly other = 0; save() {} }
export class Leaf extends Child { save() {} }
export class Changed extends Base { save() { return 1; } }
export function isLeaf(v: Choice): v is Leaf { return v instanceof Leaf; }
export function isChanged(v: Choice): v is Changed { return v instanceof Changed; }
export type Choice = Base | Other;
export function isChild(v: Choice): v is Child { return v instanceof Child; }
export function isBase(v: unknown): v is Base { return v instanceof Base; }
export function isOther(v: Choice): v is Other { return v instanceof Other; }
export function isTwin(v: Choice): v is Twin { return v instanceof Twin; }
export function isExtra(v: Choice): v is Extra { return v instanceof Extra; }
export function check(v: Choice): asserts v is Child { if (!(v instanceof Child)) throw 0; }`,
    'app.ts': `import { Base as Root, Child as Actual, Grand, Other, Choice,
  isChild as pick, isBase, isOther, isTwin, isExtra, isLeaf, isChanged, isOption, check } from './owners.js';
class Child { save() {} }
export function direct(v: Root | Other) { if (pick(v)) v.save(); }
export function alias(v: Choice) { if (!pick(v)) return; v.save(); }
export function assertion(v: Other | Root) { check(v); v.save(); }
export function descendant(v: Grand | Other) { if (pick(v)) v.save(); }
export function wider(v: Actual | Other) { if (isBase(v)) v.save(); }
export function excluded(v: Actual | Other) { if (!isBase(v)) v.save(); }
export function remaining(v: Root | Other) { if (!pick(v) && !isOther(v)) v.save(); }
export function equivalent(v: Root | Other) { if (isTwin(v)) v.save(); }
export function negated(v: Root | Other) { if (!isTwin(v)) v.save(); }
export function optional(v: Root | Other) { if (isExtra(v)) v.save(); }
export function maybe(v: Choice) { if (isOption(v)) v.save(); }
export function stillParent(v: Choice) { if (!isOption(v)) v.save(); }
export function inverse(v: Root | Other) { if (!pick(v)) v.save(); }
export function exact(v: Grand | Actual | Other) { if (pick(v)) v.save(); }
export function inherited(v: Root | Other) { if (isLeaf(v)) v.save(); }
export function override(v: Root | Other) { if (isChanged(v)) v.save(); }
class First { save() {} }
class Peer { readonly child = 0; save() {} }
class Parent { save() {} }
class Identical extends Parent { save() {} }
class Derived extends Parent { readonly child = 0; save() {} }
class Last { readonly child = 0; save() {} }
function same(v: unknown): v is Identical { return v instanceof Identical; }
function derived(v: unknown): v is Derived { return v instanceof Derived; }
export function left(v: First | Parent) { if (same(v)) v.save(); }
export function right(v: Parent | First) { if (same(v)) v.save(); }
export function implicit(v: Parent | Peer) { if (derived(v)) v.save(); }
export function reversed(v: Peer | Parent) { if (derived(v)) v.save(); }
export function explicit(v: Derived | Peer) { if (derived(v)) v.save(); }
export function swapped(v: Peer | Derived) { if (derived(v)) v.save(); }
export function declaredLast(v: Last | Parent) { if (derived(v)) v.save(); }
export function excludedPeer(v: Peer | Parent) { if (!derived(v)) v.save(); }
export function excludedLast(v: Last | Parent) { if (!derived(v)) v.save(); }
class Earlier { score = 0; save() {} }
class Different { score = 'none'; save() {} }
class MaybeScore { score?: number; save() {} }
class Scored extends Parent { score = 1; save() {} }
class OptionalScore extends Parent { score?: number; save() {} }
function scored(v: unknown): v is Scored { return v instanceof Scored; }
function optionalScore(v: unknown): v is OptionalScore { return v instanceof OptionalScore; }
export function mutable(v: Parent | Earlier) { if (scored(v)) v.save(); }
export function mutableInverse(v: Parent | Earlier) { if (!scored(v)) v.save(); }
export function mismatch(v: Parent | Different) { if (scored(v)) v.save(); }
export function mismatchInverse(v: Scored | Different) { if (!scored(v)) v.save(); }
export function optionalPeer(v: Parent | MaybeScore) { if (optionalScore(v)) v.save(); }
export function optionalInverse(v: Parent | MaybeScore) { if (!optionalScore(v)) v.save(); }`,
  });
  const identity = await runtimeParseIdentity();
  const cache = await loadParseCache(storage, identity, storage);
  const cold = await compareProject(repo, { parseCache: cache, workerPoolSize: 1 });
  t.assert.equal(cold.pipeline.usedWorkerPool, true);
  t.assert.equal(cold.counts.CALLS, 63);
  await saveParseCache(storage, cache);
  const replay = await loadParseCache(storage, identity, storage);
  const warm = await compareProject(repo, { parseCache: replay, workerPoolSize: 1 });
  t.assert.equal(warm.pipeline.usedWorkerPool, false);
  t.assert.equal(warm.pipeline.parseCacheHitFileCount, 2);
  t.assert.deepEqual(warm.counts, cold.counts);
});

test('declines unrelated and conflicting predicates on a union receiver', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Base { readonly base = 0; save() {} }
class Child extends Base { readonly child = 0; save() {} }
class Other { readonly other = 0; save() {} }
class Third { readonly third = 0; save() {} }
function isChild(v: unknown): v is Child { return v instanceof Child; }
function isOther(v: unknown): v is Other { return v instanceof Other; }
function isThird(v: unknown): v is Third { return v instanceof Third; }
export function unrelated(v: Base | Other) { if (isThird(v)) v.save(); }
export function conflicting(v: Base | Other) { if (isChild(v) && isOther(v)) v.save(); }`,
    },
    [
      'Function:app.ts:unrelated -> Function:app.ts:isThird',
      'Function:app.ts:conflicting -> Function:app.ts:isChild',
      'Function:app.ts:conflicting -> Function:app.ts:isOther',
    ],
  );
});

test('keeps required methods and private fields distinct in both predicate branches', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-peers-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `class Maybe { check?(): void; save() {} }
class Checked { check() {} save() {} }
interface MaybeApi { check?(): void; save(): void }
interface CheckedApi { check(): void; save(): void }
class First { readonly #id = 0; save() {} }
class Second { readonly #id = 0; save() {} }
class Origin { #id = 0; }
class Left extends Origin { save() {} }
class Right extends Origin { save() {} }
class Shadow extends Origin { #id = 0; save() {} }
class Other { readonly other = 0; save() {} }
function checked(v: unknown): v is Checked { return v instanceof Checked; }
function api(v: unknown): v is CheckedApi { return v instanceof Checked; }
function maybe(v: unknown): v is Maybe { return v instanceof Maybe; }
function second(v: unknown): v is Second { return v instanceof Second; }
function right(v: unknown): v is Right { return v instanceof Right; }
function shadow(v: unknown): v is Shadow { return v instanceof Shadow; }
export function required(v: Maybe | Checked | Other) { if (checked(v)) v.save(); else v.save(); }
export function structural(v: MaybeApi | CheckedApi | Other) { if (api(v)) v.save(); else v.save(); }
export function optional(v: Checked | Maybe | Other) { if (maybe(v)) v.save(); else v.save(); }
export function distinct(v: First | Second | Other) { if (second(v)) v.save(); else v.save(); }
export function shared(v: Left | Right | Other) { if (right(v)) v.save(); else v.save(); }
export function separate(v: Left | Shadow | Other) { if (shadow(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 18);
});

test('resolves private and protected predicates by their declaring class', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-access-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `class First { private readonly id = 0; save() {} }
class Second { private readonly id = 0; save() {} }
class Visible { readonly id = 0; save() {} }
class Family { protected check() {} }
class Left extends Family { protected check() {} save() {} }
class Right extends Family { protected check() {} save() {} }
class Open extends Family { check() {} save() {} }
class Inherited extends Family { save() {} }
class Other { readonly other = 0; save() {} }
function second(v: unknown): v is Second { return v instanceof Second; }
function visible(v: unknown): v is Visible { return v instanceof Visible; }
function right(v: unknown): v is Right { return v instanceof Right; }
function open(v: unknown): v is Open { return v instanceof Open; }
function inherited(v: unknown): v is Inherited { return v instanceof Inherited; }
export function distinct(v: First | Second | Other) { if (second(v)) v.save(); else v.save(); }
export function hidden(v: First | Visible | Other) { if (visible(v)) v.save(); else v.save(); }
export function reverse(v: Visible | Second | Other) { if (second(v)) v.save(); else v.save(); }
export function siblings(v: Left | Right | Other) { if (right(v)) v.save(); else v.save(); }
export function widened(v: Left | Open | Other) { if (open(v)) v.save(); else v.save(); }
export function common(v: Left | Inherited | Other) { if (inherited(v)) v.save(); else v.save(); }
export function exposed(v: Open | Inherited | Other) { if (inherited(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 21);
});

test('checks optional and inherited parameter properties in both predicate branches', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-parameters-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `class Ordinary { constructor(id?: number) {} save() {} }
class First { constructor(private id?: number) {} save() {} }
class Second { constructor(private id?: number) {} save() {} }
class Family { constructor(protected id: number) {} }
class Left extends Family { save() {} }
class Right extends Family { constructor(public override id: number) { super(id); } save() {} }
class Fixed { constructor(readonly id: number) {} save() {} }
class Defaulted { constructor(readonly id = 0) {} save() {} }
class Extra { extra = 0; constructor(readonly id: number) {} save() {} }
class Zero { constructor(public id: 0) {} save() {} }
class Visible { private static id() {} constructor(public id: number) {} save() {} }
class Constant { readonly id = 0; save() {} }
class Optional { constructor(readonly id?: number) {} save() {} }
class Overload { constructor(id: number); constructor(private id: number) {} save() {} }
class Other { readonly other = 0; save() {} }
function second(v: unknown): v is Second { return v instanceof Second; }
function right(v: unknown): v is Right { return v instanceof Right; }
function visible(v: unknown): v is Visible { return v instanceof Visible; }
function constant(v: unknown): v is Constant { return v instanceof Constant; }
function optional(v: unknown): v is Optional { return v instanceof Optional; }
function overload(v: unknown): v is Overload { return v instanceof Overload; }
export function fixed(v: Fixed | Visible | Other) { if (visible(v)) v.save(); else v.save(); }
export function initialized(v: Defaulted | Visible | Other) { if (visible(v)) v.save(); else v.save(); }
export function narrower(v: Extra | Visible | Other) { if (visible(v)) v.save(); else v.save(); }
export function literal(v: Zero | Visible | Other) { if (visible(v)) v.save(); else v.save(); }
export function exact(v: Visible | Constant | Other) { if (constant(v)) v.save(); else v.save(); }
export function separate(v: First | Second | Other) { if (second(v)) v.save(); else v.save(); }
export function missing(v: Ordinary | Optional | Other) { if (optional(v)) v.save(); else v.save(); }
export function widened(v: Left | Right | Other) { if (right(v)) v.save(); else v.save(); }
export function exposed(v: Right | Visible | Other) { if (visible(v)) v.save(); else v.save(); }
export function required(v: Optional | Visible | Other) { if (visible(v)) v.save(); else v.save(); }
export function present(v: Visible | Optional | Other) { if (optional(v)) v.save(); else v.save(); }
export function hidden(v: Visible | Overload | Other) { if (overload(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 37);
});

test('checks static method collisions and overloaded declarations in both predicate branches', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-methods-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `class Mixed { private static check() {} check() {} save() {} }
class Optional { check?(): void; static check() {} save() {} }
class Required { check() {} save() {} }
class First { private check(n: number): number; private check(n: number) { return n; } save() {} }
class Second { private check(n: number): number; private check(n: number) { return n; } save() {} }
class Visible { check(n: number): number; check(n: number) { return n; } save() {} }
class Broad { check(n: number): number; check(n: unknown) { return 0; } save() {} }
class Other { readonly other = 0; save() {} }
function required(v: unknown): v is Required { return v instanceof Required; }
function optional(v: unknown): v is Optional { return v instanceof Optional; }
function second(v: unknown): v is Second { return v instanceof Second; }
function visible(v: unknown): v is Visible { return v instanceof Visible; }
function broad(v: unknown): v is Broad { return v instanceof Broad; }
export function match(v: Mixed | Required | Other) { if (required(v)) v.save(); else v.save(); }
export function absent(v: Optional | Required | Other) { if (required(v)) v.save(); else v.save(); }
export function present(v: Mixed | Optional | Other) { if (optional(v)) v.save(); else v.save(); }
export function hidden(v: First | Second | Other) { if (second(v)) v.save(); else v.save(); }
export function publicPeer(v: First | Visible | Other) { if (visible(v)) v.save(); else v.save(); }
export function signatures(v: Visible | Broad | Other) { if (broad(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 18);
});

test('distinguishes primitive method results in both predicate branches', async (t) => {
  for (const strictNullChecks of [true, false]) {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-results-'));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { strictNullChecks, types: [] } }),
      'app.ts': `class Numeric { check(): number { return 2; } save() {} }
class Same { check() { return 1; } save() {} }
class BooleanResult { check() { return true; } save() {} }
class Last { check(): never { throw 1; } save() {} }
class Empty { check() {} save() {} }
class Generic { check<T>() {} save() {} }
class Unknown { check(): unknown { return 1; } save() {} }
class Optional { check?(): number; save() {} }
class Nil { check(): null { return null; } save() {} }
class Dynamic { check(): any { return 1; } save() {} }
class Extra { id = 1; check(): any { return 1; } save() {} }
class Read { readonly id: number = 0; check(): unknown { return 1; } save() {} }
class Write { id = 0; check() {} save() {} }
class Declared { check(): number; check(): unknown { return 1; } save() {} }
class Other { readonly other = 0; save() {} }
function numeric(v: unknown): v is Numeric { return v instanceof Numeric; }
function empty(v: unknown): v is Empty { return v instanceof Empty; }
function generic(v: unknown): v is Generic { return v instanceof Generic; }
function optional(v: unknown): v is Optional { return v instanceof Optional; }
function unknownResult(v: unknown): v is Unknown { return v instanceof Unknown; }
function writable(v: unknown): v is Write { return v instanceof Write; }
export function inferred(v: Same | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function conflict(v: BooleanResult | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function unused(v: Empty | Generic | Other) { if (generic(v)) v.save(); else v.save(); }
export function bottom(v: Last | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function discarded(v: Same | Empty | Other) { if (empty(v)) v.save(); else v.save(); }
export function unknown(v: Same | Unknown | Other) { if (unknownResult(v)) v.save(); else v.save(); }
export function optionalPeer(v: Optional | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function optionalTarget(v: Same | Optional | Other) { if (optional(v)) v.save(); else v.save(); }
export function safer(v: Dynamic | Unknown | Other) { if (unknownResult(v)) v.save(); else v.save(); }
export function extra(v: Extra | Unknown | Other) { if (unknownResult(v)) v.save(); else v.save(); }
export function readonlyKey(v: Read | Write | Other) { if (writable(v)) v.save(); else v.save(); }
export function overloaded(v: Declared | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function nullable(v: Nil | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }`,
    });
    const { counts } = await compareProject(repo);
    t.assert.equal(counts.CALLS, 39);
  }
});

test('retains empty method results for erased receivers and ordinary scalar inputs', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-empty-method-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [] } }),
    'app.ts': `class Count { check(this: {count: number}) {} save() {} }
class Message { check(this: {count: string}) {} save() {} }
class Numeric { check(id: number) {} save() {} }
class Required { check(id: number): void {} save() {} }
class Text { check(id: string) {} save() {} }
class Optional { check(id?: number) {} save() {} }
class Literal { check(id: number) { return 1; } save() {} }
class Flag { check(id: number) { return true; } save() {} }
class Other { readonly other = 0; save() {} }
function count(v: unknown): v is Count { return v instanceof Count; }
function numeric(v: unknown): v is Numeric { return v instanceof Numeric; }
function literal(v: unknown): v is Literal { return v instanceof Literal; }
export function receiver(v: Message | Count | Other) { if (count(v)) v.save(); else v.save(); }
export function compatible(v: Required | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function distinct(v: Text | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function optional(v: Optional | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function scalar(v: Flag | Literal | Other) { if (literal(v)) v.save(); else v.save(); }
export function returns(v: Numeric | Literal | Other) { if (literal(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 18);
});

test('keeps explicit receiver constraints on constructor overload arguments', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-constructor-receiver-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [] } }),
    'app.ts': `class Left { marker(this: number) {} }
class Right { marker(this: string) {} }
class Explicit { marker(this: number): number { return 1; } }
class Label { marker(this: string): number { return 1; } }
class Good { left = 1; save() {} }
class Alternate { right = 1; save() {} }
function select(v: typeof Left): Good;
function select(v: typeof Right): Alternate;
function select(v: typeof Left | typeof Right): Good | Alternate { return new Alternate(); }
function typed(v: typeof Explicit): Good;
function typed(v: typeof Label): Alternate;
function typed(v: typeof Explicit | typeof Label): Good | Alternate { return new Alternate(); }
export function inferred() { return select(Right).save(); }
export function matching() { return select(Left).save(); }
export function annotated() { return typed(Label).save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 8);
});

test('checks explicit receiver types before accepting a zero-argument method', async (t) => {
  for (const strictNullChecks of [true, false]) {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-this-'));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { strictNullChecks, types: [] } }),
      'app.ts': `class Numeric { check(this: number) { return 1; } save() {} }
class BooleanValue { check(this: boolean) { return 1; } save() {} }
class Open { check() { return 1; } save() {} }
class AnyValue { check(this: unknown) { return 1; } save() {} }
class Nil { check(this: null) { return 1; } save() {} }
class Unbound { check(this: void) { return 1; } save() {} }
class Other { readonly other = 0; save() {} }
function numeric(v: unknown): v is Numeric { return v instanceof Numeric; }
function unbound(v: unknown): v is Unbound { return v instanceof Unbound; }
export function conflict(v: BooleanValue | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function implicit(v: Open | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function wider(v: AnyValue | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function nullable(v: Nil | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function required(v: Numeric | Unbound | Other) { if (unbound(v)) v.save(); else v.save(); }
export function optional(v: Unbound | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }`,
    });
    const { counts } = await compareProject(repo);
    t.assert.equal(counts.CALLS, 18);
  }
});

test('resolves explicit receiver fields in the signature declaration scope', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-receiver-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [] } }),
    'peer.ts': `type Payload = { readonly count: number; index: number };
type PartialPayload = {count?: number; index: number};
export class Peer { check(this: Payload) { return 1; } save() {} }
export class PartialPeer { check(this: PartialPayload) { return 1; } save() {} }
export class Different { check(this: {flag: boolean}) { return 1; } save() {} }
export class Numeric { check(this: {count: number}) { return 1; } save() {} }
export class Text { check(this: {count:string}) { return 1; } save() {} }
export class Broad { check(this: object) { return 1; } save() {} }
export class Other { readonly other = 0; save() {} }`,
    'app.ts': `import {Peer,PartialPeer,Different,Numeric,Text,Broad,Other} from './peer';
export type Payload={count:string};
function numeric(v: unknown): v is Numeric { return v instanceof Numeric; }
function text(v: unknown): v is Text { return v instanceof Text; }
export function extra(v: Peer | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function optional(v: PartialPeer | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function separate(v: Different | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function local(v: Peer | Text | Other) { if (text(v)) v.save(); else v.save(); }
export function broad(v: Broad | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 15);
});

test('distinguishes disjoint explicit method receivers without following recursive fields', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-receiver-fields-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [] } }),
    'peer.ts': `type List = { next: List };
export class Linked { check(this: List) { return 1; } save() {} }
export class Numeric { check(this: number) { return 1; } save() {} }
export class Text { check(this: string) { return 1; } save() {} }
export class Key { check(this: {constructor: number}) { return 1; } save() {} }
export class Method { check(this: {toString: number}) { return 1; } save() {} }
class Parent { check(this: this) { return 1; } save() {} }
export class Concrete extends Parent { count = 1; save() {} }`,
    'app.ts': `import { Linked, Numeric, Text, Key, Method, Concrete } from './peer';
class Counted { check(this: {count: number}) { return 1; } save() {} }
class Self { check(this: this) { return 1; } save() {} }
class Sized { check(this: {length: number}) { return 1; } save() {} }
class Other { readonly other = 0; save() {} }
function counted(v: unknown): v is Counted { return v instanceof Counted; }
function self(v: unknown): v is Self { return v instanceof Self; }
function sized(v: unknown): v is Sized { return v instanceof Sized; }
export function recursive(v: Linked | Counted | Other) { if (counted(v)) v.save(); else v.save(); }
export function primitive(v: Numeric | Counted | Other) { if (counted(v)) v.save(); else v.save(); }
export function inherited(v: Method | Counted | Other) { if (counted(v)) v.save(); else v.save(); }
export function key(v: Key | Self | Other) { if (self(v)) v.save(); else v.save(); }
export function own(v: Self | Counted | Other) { if (counted(v)) v.save(); else v.save(); }
export function match(v: Concrete | Counted | Other) { if (counted(v)) v.save(); else v.save(); }
export function length(v: Text | Sized | Other) { if (sized(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 21);
});

test('preserves an explicit receiver alongside a scalar method input', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-method-input-receiver-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [] } }),
    'app.ts': `class Numeric { marker(this: number, x: number): number { return 1; } save() {} }
class Text { marker(this: string, x: number): number { return 1; } save() {} }
class Copy { marker(this: number, x: number): number { return 1; } save() {} }
class Tagged { marker(/*receiver*/ this: string, x: number) { return 1; } save() {} }
class Plain { marker(x: number): number { return 1; } save() {} }
class Rest { marker(this: number, ...x: number[]): number { return 1; } save() {} }
class TextRest { marker(this: string, ...x: number[]): number { return 1; } save() {} }
class Tuple { marker(this: string, ...x: [id: number]): number { return 1; } save() {} }
class Other { readonly other = 0; save() {} }
function numeric(v: unknown): v is Numeric { return v instanceof Numeric; }
function text(v: unknown): v is Text { return v instanceof Text; }
function rest(v: unknown): v is Rest { return v instanceof Rest; }
export function distinct(v: Numeric | Text | Other) { if (text(v)) v.save(); else v.save(); }
export function reverse(v: Text | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function same(v: Copy | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function comment(v: Tagged | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function variadic(v: TextRest | Rest | Other) { if (rest(v)) v.save(); else v.save(); }
export function tuple(v: Tuple | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function tupleMatch(v: Tuple | Text | Other) { if (text(v)) v.save(); else v.save(); }
export function implicit(v: Plain | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 24);
});

test('checks explicit receivers on abstract signatures in both predicate branches', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-abstract-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [] } }),
    'app.ts': `abstract class Flag { abstract check(this: boolean): number; save() {} }
abstract class Numeric { abstract check(/* receiver */ this: number): number; save() {} }
class Concrete { check(this: boolean) { return 1; } save() {} }
class Open { check() { return 1; } save() {} }
class Other { readonly other = 0; save() {} }
function numeric(v: unknown): v is Numeric { return v instanceof Numeric; }
function concrete(v: unknown): v is Concrete { return v instanceof Concrete; }
export function distinct(v: Flag | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function different(v: Concrete | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function equivalent(v: Flag | Concrete | Other) { if (concrete(v)) v.save(); else v.save(); }
export function plain(v: Open | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 12);
});

test('distinguishes constructors from instance keys with the same spelling in predicates', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-constructor-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [] } }),
    'app.ts': `type Count = { constructor: number };
type Label = { readonly constructor: string };
class Counted { check(this: Count) { return 1; } save() {} }
class Labeled { check(this: Label) { return 1; } save() {} }
class Built { constructor() {} save() {} }
class Quoted { "constructor"() {} save() {} }
class Hidden { private ["constructor"](): number { return 1; } save() {} }
class Protected { protected ["constructor"](): number { return 1; } save() {} }
class Numeric { ["constructor"]() { return 1; } save() {} }
class Text { ["constructor"](): string { return "a"; } save() {} }
class Same { ["constructor"](): number { return 1; } save() {} }
class Mixed { constructor() {} ["constructor"](): number { return 1; } save() {} }
class Later { ["constructor"]() { return "a"; } constructor() {} save() {} }
class Other { readonly other = 0; save() {} }
function labeled(v: unknown): v is Labeled { return v instanceof Labeled; }
function numeric(v: unknown): v is Numeric { return v instanceof Numeric; }
function text(v: unknown): v is Text { return v instanceof Text; }
function same(v: unknown): v is Same { return v instanceof Same; }
function later(v: unknown): v is Later { return v instanceof Later; }
export function alias(v: Counted | Labeled | Other) { if (labeled(v)) v.save(); else v.save(); }
export function plain(v: Built | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function quoted(v: Quoted | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function hidden(v: Hidden | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function restricted(v: Protected | Numeric | Other) { if (numeric(v)) v.save(); else v.save(); }
export function result(v: Numeric | Text | Other) { if (text(v)) v.save(); else v.save(); }
export function shadow(v: Mixed | Later | Other) { if (later(v)) v.save(); else v.save(); }
export function reverse(v: Later | Text | Other) { if (later(v)) v.save(); else v.save(); }
export function compatible(v: Numeric | Same | Other) { if (same(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 27);
});

test('distinguishes scalar getters from methods and writable fields in predicates', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-getters-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'library.ts': `export class Inferred { get marker() { return /* value */ 1; } save() {} }
export class Typed { get marker(): number { return 2; } save() {} }
export class BooleanValue { get marker() { return true; } save() {} }
export class Read { readonly marker: number = 1; save() {} }
export class Write { marker = 1; save() {} }
export class Callable { marker(): number { return 1; } save() {} }
export class Optional { marker?: number; save() {} }
export class Mixed { private static marker() {} get marker() { return 1; } save() {} }
export class Overloaded { marker(): number; marker() { return 2; } save() {} }
export class Other { readonly other = 0; save() {} }`,
    'app.ts': `import { Inferred, Typed, BooleanValue, Read, Write, Callable, Optional, Mixed, Overloaded, Other } from './library.js';
class Extended extends Inferred {}
function typed(v: unknown): v is Typed { return v instanceof Typed; }
function callable(v: unknown): v is Callable { return v instanceof Callable; }
function writable(v: unknown): v is Write { return v instanceof Write; }
export function inferred(v: Inferred | Typed | Other) { if (typed(v)) v.save(); else v.save(); }
export function inherited(v: Extended | Typed | Other) { if (typed(v)) v.save(); else v.save(); }
export function mismatch(v: BooleanValue | Typed | Other) { if (typed(v)) v.save(); else v.save(); }
export function read(v: Read | Typed | Other) { if (typed(v)) v.save(); else v.save(); }
export function write(v: Inferred | Write | Other) { if (writable(v)) v.save(); else v.save(); }
export function getter(v: Callable | Typed | Other) { if (typed(v)) v.save(); else v.save(); }
export function method(v: Typed | Callable | Other) { if (callable(v)) v.save(); else v.save(); }
export function mixed(v: Mixed | Typed | Other) { if (typed(v)) v.save(); else v.save(); }
export function overloaded(v: Overloaded | Typed | Other) { if (typed(v)) v.save(); else v.save(); }
export function optional(v: Optional | Typed | Other) { if (typed(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 30);

  // File order can change which compatible save() the compiler selects.
  // Only the negative branch has a unique owner across these modules.
  await assertCachedCalls(
    {
      'left.ts': 'export class Inferred { get marker() { return 1; } save() {} }',
      'right.ts': 'export class Typed { get marker(): number { return 2; } save() {} }',
      'app.ts': `import { Inferred } from './left.js';
import { Typed } from './right.js';
class Other { other = 0; save() {} }
function typed(v: unknown): v is Typed { return v instanceof Typed; }
export function inferred(v: Inferred | Typed | Other) { if (typed(v)) v.save(); else v.save(); }`,
    },
    [
      'Function:app.ts:inferred -> Function:app.ts:typed',
      'Function:app.ts:inferred -> Method:app.ts:Other.save#0',
    ],
  );
});

test('separates callable members from scalar fields without comparing unknown signatures', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-callables-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'library.ts': `export class Scalar { marker = 1; save() {} }
export class Getter { get marker() { return (n: number) => n; } save() {} }
export class Method { static get marker() { return 2; } marker(n: number) { return n; } save() {} }
export class Field { marker = (n: number) => n; save() {} }
export class Written { marker!: (n: number) => number; save() {} }
export class Overloaded { marker(n: number): number; marker(n: unknown) { return 3; } save() {} }
export class Other { other = 0; save() {} }`,
    'app.ts': `import { Scalar, Getter, Method, Field, Written, Overloaded, Other } from './library.js';
function scalar(v: unknown): v is Scalar { return v instanceof Scalar; }
function callback(v: unknown): v is Getter { return v instanceof Getter; }
export function getter(v: Scalar | Getter | Other) { if (scalar(v)) v.save(); else v.save(); }
export function reversed(v: Scalar | Getter | Other) { if (callback(v)) v.save(); else v.save(); }
export function method(v: Method | Scalar | Other) { if (scalar(v)) v.save(); else v.save(); }
export function arrow(v: Field | Scalar | Other) { if (scalar(v)) v.save(); else v.save(); }
export function written(v: Written | Scalar | Other) { if (scalar(v)) v.save(); else v.save(); }
export function overloaded(v: Overloaded | Scalar | Other) { if (scalar(v)) v.save(); else v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 18);
});

test('tracks typed assignments across applied union arms', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-applied-union-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const storage = path.join(root, 'store');
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2023', module: 'ESNext', types: [] },
    }),
    'models.ts': `export class First { first!:string; info(){return 1} }
export class Last { last!:number; info(){return 2} }
export class Box<T> { boxed!:T; read():T{return this.boxed} }
export class Peer { other!:Last; read():Last{return this.other} }
export class Final<T> { end!:T; read():T{return this.end} }
export type Row<T> = {field?:T|undefined|null}
export class Twin { boxed!:First; read():First{return this.boxed} }`,
    'app.ts': `import {Box,Peer,Final,Row,First as F,Last as L,Twin} from './models.js'
import * as Models from './models.js'
class First { info(){return 4} }
function read() {return 6}
export function basic(x:Box<F>|Peer,v:Peer){x=v;return x.read()}
export function reverse(x:Peer|Box<F>,v:Peer){x=v;return x.read()}
export function maybe(x:Box<F>|Peer|null,v:Peer){x=v;return x?.read()}
export function definite(x:Box<F>|Peer|undefined,v:Peer){x=v;return x.read()}
export function letTyped(x:Row<Box<F>>,v:Peer){let y:Box<F>|Peer|undefined|null=x.field;y=v;return y?.read()}
export function local(x:Row<Box<F>>,v:Peer){let y:Box<F>|Peer|undefined|null=x.field;y=v;return y.read()}
export function typed(x:Box<F>|Peer,v:Box<F>){x=v;return x.read()}
export function second(x:Box<F>|Final<L>,v:Final<L>){x=v;return x.read()}
export function reused(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;const a=x.read();x=w;return [a,x.read()]}
export function saved(x:Box<F>|Peer,v:Peer){x=v;const y=x;return y.read()}
export function qualifiedPeer(x:Box<F>|Models.Peer,v:Models.Peer){x=v;return x.read()}
export function qualified(x:Models.Box<Models.First>|Peer,v:Peer){x=v;return x.read()}
export function prior(x:Box<F>|Peer,v:Peer){const a=x.read();x=v;return [a,x.read()]}
export function captured(x:Box<F>|Peer,v:Peer){x=v;return ()=>x.read()}
export function matching(x:Box<F>|Twin,v:Twin){x=v;return x.read()}
export function branch(x:Box<F>|Peer,v:Peer,flag:boolean){if(flag)x=v;return x.read()}
export function inside(x:Box<F>|Peer,v:Peer,flag:boolean){if(flag){x=v;return x.read()}}
export function shadow(x:Box<F>|Peer,v:Peer){class Peer { read(){return 'bad'} };x=v;return x.read()}
export function decoy(x:Box<F>|Peer,v:Peer){x=v;{const x=v;return x.read()}}
export function genericRhs(x:Peer|Final<L>,v:Final<L>){x=v;return x.read()}`,
    'timing.ts': `import {Box,Peer,Final,Row,First as F,Last as L,Twin} from './models.js'
import * as Models from './models.js'
class First { info(){return 4} }
function read() {return 6}
export function nested(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(()=>{x=w})();return x.read()}
export function inverse(x:Box<F>|Peer,v:Peer,w:Box<F>){x=w;(()=>{x=v})();return x.read()}
export function immediate(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(function(){x=w})();return x.read()}
export function delayed(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;const task=()=>{x=w};return [x.read(),task]}
export function awaited(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(async()=>{await 0;x=w})();return x.read()}
export function deep(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(()=>{(()=>{x=w})()})();return x.read()}
export function before(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;const a=x.read();(()=>{x=w})();return [a,x.read()]}
export function after(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(()=>{x=w})();x=v;return x.read()}
export function next(x:Box<F>|Peer,v:Peer,w:Box<F>,flag:boolean){x=v;if(flag){x=w;return x.read()}return x.read()}
export function writtenBefore(x:Box<F>|Peer,v:Peer,w:Peer){v=w;x=v;return x.read()}
export function writtenAfter(x:Box<F>|Peer,v:Peer,w:Peer){x=v;v=w;return x.read()}
export function saved(x:Box<F>|Peer,v:Peer){const z=v;x=z;return x.read()}
export function variable(x:Box<F>|Peer,v:Peer){let z:Peer=v;x=z;return x.read()}
export function immediateExpr(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(()=>x=w)();return x.read()}
export function asyncPrior(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(async()=>{x=w;await 0})();return x.read()}
export function deferredGenerator(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(function*(){x=w})();return x.read()}
export function calledFunction(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(function swap(){x=w})();return x.read()}
export function parameter(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;((n:Box<F>)=>{x=n})(w);return x.read()}
export function overwritten(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(()=>{x=w;x=v})();return x.read()}
export function falseBranch(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;if(false)(()=>{x=w})();return x.read()}
export function trueBranch(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;if(true)(()=>{x=w})();return x.read()}
export function changeVisibility(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(()=>{x=w;x.read()})();return x.read()}
export function delayedInner(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;const later=()=>{(()=>{x=w})()};return [x.read(),later]}
export function shadowRhs(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(()=>{const w:Peer=v;x=w})();return x.read()}
export function wrapped(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;((()=>{x=w}))();return x.read()}
export function concise(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(()=> (x=w))();return x.read()}
export function voided(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;void (()=>{x=w})();return x.read()}
export function branchSwap(x:Box<F>|Peer,v:Peer,w:Box<F>,flag:boolean){x=v;if(flag){(()=>{x=w})();return x.read()}return x.read()}
export function generic(x:Peer|Final<L>,v:Final<L>){const z=v;x=z;return x.read()}
export function aliasPrior(x:Box<F>|Peer,v:Peer,w:Peer){const z=v;v=w;x=z;return x.read()}
export function aliasChange(x:Box<F>|Peer,v:Peer,w:Peer){v=w;const z=v;x=z;return x.read()}
export function rebound(x:Box<F>|Peer,v:Peer,w:Peer){let y:Peer=v;y=w;x=y;return x.read()}
export function priorCopy(x:Box<F>|Peer,v:Peer,w:Peer){let y:Peer=v;x=y;y=w;return x.read()}
export function savedShadow(x:Box<F>|Peer,v:Peer,w:Box<F>){const z=v;{const v=w;x=z;return x.read()}}
export function savedBlock(x:Box<F>|Peer,v:Peer,w:Box<F>){const z=v;{const z=w;x=z;return x.read()}}
export function qualified(x:Box<F>|Models.Peer,v:Models.Peer){const z=v;x=z;return x.read()}
export function untyped(x:Box<F>|Peer,v:Peer){const z=v;const a=z;x=a;return x.read()}
export function side(x:Box<F>|Peer,v:Peer,w:Box<F>){const z=v;(()=>{x=w})();x=z;return x.read()}`,
    'overlap.ts': `class A { a=1; info(){return 1} }
class B { b=2; info(){return 2} }
class C extends A { extra=3 }
class Wide<T> { read(x:A):T{throw 0} save(){} }
class Narrow<T> { read(x:C):T{throw 0} save(){} }
class Other { read(x:B):A{throw 0} save(){} }
class Plain { read(x:C):A{throw 0} save(){} }
class Scalar<T> { read(x:number):T{throw 0} save(){} }
class StringMember { read(x:string):A{throw 0} save(){} }
class Arm<T> { value!:T;read():T{return this.value} save(){} }
class OtherArm { value!:B;read():B{return this.value} save(){} }
class CompatibleArm { value!:A;read():A{return this.value} save(){} }
class DifferentPrivate<T> { private value!:T;read():T{return this.value} save(){} }
class Hidden { private value!:A;read():A{return this.value} save(){} }
class ReturnOnly<T> {read():T{throw 0} save(){} }
class ReturnA {read():A{throw 0} save(){} }
class ReturnB {read():B{throw 0} save(){} }
class NeedSecond { read(x:A,y:B):A{throw 0} save(){} }
class NeedOptional { read(x:A,y?:B):A{throw 0} save(){} }
class Extra<T> {kind!:T; read():A{throw 0} save(){} }
class NoExtra { read():A{throw 0} save(){} }
export function methodVariance(x:Wide<A>|Plain,v:Plain){x=v;x.save()}
export function methodConflict(x:Wide<A>|Other,v:Other){x=v;x.save()}
export function primitive(x:Scalar<A>|StringMember,v:StringMember){x=v;x.save()}
export function typeField(x:Arm<A>|OtherArm,v:OtherArm){x=v;x.save()}
export function compatible(x:Arm<A>|CompatibleArm,v:CompatibleArm){x=v;x.save()}
export function privateMembers(x:DifferentPrivate<A>|Hidden,v:Hidden){x=v;x.save()}
export function differentResult(x:ReturnOnly<A>|ReturnB,v:ReturnB){x=v;x.save()}
export function sameResult(x:ReturnOnly<A>|ReturnA,v:ReturnA){x=v;x.save()}
export function methodArity(x:Wide<A>|NeedSecond,v:NeedSecond){x=v;x.save()}
export function optionalArity(x:Wide<A>|NeedOptional,v:NeedOptional){x=v;x.save()}
export function missingField(x:Extra<A>|NoExtra,v:NoExtra){x=v;x.save()}
export function returnsVoid(x:ReturnOnly<void>|ReturnB,v:ReturnB){x=v;x.save()}
export function returnsAny(x:ReturnOnly<any>|ReturnB,v:ReturnB){x=v;x.save()}
export function returnsNever(x:ReturnOnly<never>|ReturnB,v:ReturnB){x=v;x.save()}
export function reverseCompatible(x:CompatibleArm|Arm<A>,v:CompatibleArm){ x=v; x.save() }
export function reversePeer(x:CompatibleArm|Arm<A>,v:Arm<A>){ x=v; x.save() }
export function covariant(x:ReturnOnly<C>|ReturnA,v:ReturnA){ x=v; x.save() }
export function genericInputReverse(x:Narrow<A>|Wide<A>,v:Wide<A>){ x=v; x.save() }
export function staleInput(x:Arm<A>|OtherArm,v:OtherArm,w:Arm<A>){ x=v; x=w; x.save() }
export function prior(x:Arm<A>|OtherArm,v:OtherArm){ x.save();x=v;x.save() }`,
  });
  const identity = await runtimeParseIdentity();
  const cache = await loadParseCache(storage, identity, storage);
  const cold = await compareProject(repo, { workerPoolSize: 1, parseCache: cache });
  t.assert.equal(cold.counts.CALLS, 109);
  t.assert.equal(cold.pipeline.usedWorkerPool, true);
  await saveParseCache(storage, cache);
  const replay = await loadParseCache(storage, identity, storage);
  const warm = await compareProject(repo, { workerPoolSize: 1, parseCache: replay });
  t.assert.equal(warm.pipeline.parseCacheHitFileCount, 4);
  t.assert.equal(warm.pipeline.usedWorkerPool, false);
  t.assert.deepEqual(warm.counts, cold.counts);
});

test('does not equate opaque callable properties by arity on assignment', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-applied-callback-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2023', module: 'ESNext', types: [] },
    }),
    'app.ts': `class Base { base=1 }
class Sub extends Base { extra=2 }
class Other { other=3 }
class Box<T> { invoke!:(x:Base)=>T; save(){} }
class Narrow { invoke!:(x:Sub)=>Base; save(){} }
class Peer { invoke!:(x:Other)=>Base; save(){} }
export function narrow(x:Box<Base>|Narrow,v:Narrow){x=v;x.save()}
export function peer(x:Box<Base>|Peer,v:Peer){x=v;x.save()}
export function stable(x:Narrow|Box<Base>,v:Box<Base>){x=v;x.save()}
class Bare<T=Base> { invoke!:(x:Base)=>T; save(){} }
class Unrelated { invoke!:(x:Other)=>Base; save(){} }
export function unresolved(x:Bare|Unrelated,v:Unrelated){x=v;x.save()}
export function resolved(x:Unrelated|Bare,v:Bare){x=v;x.save()}`,
  });
  const { CALLS, publishedCalls } = compilerReport(repo);
  t.assert.deepEqual(
    CALLS.sites.map((s) => s.target),
    ['app.ts#5:38', 'app.ts#6:38', 'app.ts#4:36', 'app.ts#11:43', 'app.ts#10:42'],
  );
  const { graph } = await runPipelineFromRepo(repo, () => {}, { workerPoolSize: 1 });
  // Property arity alone cannot establish variance. The third and fifth
  // calls retain the same owner even if the wider peer remains in the union.
  const calls = locatedCalls(graph, new Set(['save']));
  for (const index of [2, 4]) {
    const stable = CALLS.sites[index];
    comparePublishedCalls(
      [{ ...stable, caller: publishedCalls[index].caller }],
      calls.filter((c) => c.start === stable.start),
      [],
    );
  }
  for (const call of calls) {
    const index = CALLS.sites.findIndex((site) => site.start === call.start);
    t.assert.equal(index >= 0, true);
    comparePublishedCalls(
      [{ ...CALLS.sites[index], caller: publishedCalls[index].caller }],
      [call],
      [],
    );
  }
});

test('rejects stale argument signatures after assigning an applied union', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-signature-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2023', module: 'ESNext', types: [] },
    }),
    'models.ts': `export class A { a=1; info(){return 1} }
export class B { b=2; info(){return 2} }
export class Box<T> { box!:T; read(s:string):T{return this.box} }
export class Peer { peer!:B; read(n:number):B{return this.peer} }
export class Small<T> {read(n:number):T{throw 0}}
export class Wide { read(s:string):B{throw 0} }`,
    'app.ts': `import {A,Box,Peer,Small,Wide} from './models.js'
import * as M from './models.js'
class Other { read(){return 0} }
function read(){return 1}
export function badString(x:Box<A>|Peer,v:Peer){x=v;return x.read('bad')}
export function badLiteral(x:Box<A>|Peer,v:Peer){x=v;return x.read()}
export function badQualified(x:Box<A>|M.Peer,v:M.Peer){x=v;return x.read()}
export function badNominal(x:Small<A>|Wide,v:Wide){x=v;return x.read(1)}
export function rhsChanged(x:Box<A>|Peer,v:Peer,w:Box<A>){x=v;x=w;return x.read(1)}`,
  });
  compilerReport(repo, [
    'app.ts:5:66 TS2345',
    'app.ts:6:62 TS2554',
    'app.ts:7:68 TS2554',
    'app.ts:8:69 TS2345',
    'app.ts:9:80 TS2345',
  ]);
  const { graph } = await runPipelineFromRepo(repo, () => {}, { workerPoolSize: 1 });
  t.assert.deepEqual(locatedCalls(graph), []);
});

test('preserves the selected return type after a typed union assignment', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-results-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'models.ts': `export class First { first!:string; info(){return 1} onlyFirst(){return this.first} }
export class Last { last!:number; info(){return 2} onlyLast(){return this.last} }
export class Box<T> { boxed!:T; read():T{return this.boxed} }
export class Peer { other!:Last; read():Last{return this.other} }
export class Final<T> { end!:T; read():T{return this.end} }
export type Row<T> = {field?:T|undefined|null}
export class Default<T=Last>{ field!:T; read():T{return this.field} }
export class Dual<T,U>{ a!:T; b!:U; read():U{return this.b} }
export class Child<T> extends Box<T> { inherited=1 }`,
    'app.ts': `import {Box,Peer,Final,Row,First as F,Last as L,Default,Dual,Child} from './models.js'
import * as Models from './models.js'
class First { info(){return 4} }
class Last { info(){return 9} }
function read() {return 6}
export function basic(x:Box<F>|Peer,v:Peer){x=v;return x.read().info()}
export function reverse(x:Peer|Box<F>,v:Peer){x=v;return x.read().info()}
export function maybe(x:Box<F>|Peer|null,v:Peer){x=v;return x?.read().info()}
export function definite(x:Box<F>|Peer|undefined,v:Peer){x=v;return x.read().info()}
export function letTyped(x:Row<Box<F>>,v:Peer){let y:Box<F>|Peer|undefined|null=x.field;y=v;return y?.read().info()}
export function local(x:Row<Box<F>>,v:Peer){let y:Box<F>|Peer|undefined|null=x.field;y=v;return y.read().info()}
export function typed(x:Box<F>|Peer,v:Box<F>){x=v;return x.read().info()}
export function second(x:Box<F>|Final<L>,v:Final<L>){x=v;return x.read().info()}
export function reused(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;const a=x.read().info();x=w;return [a,x.read().info()]}
export function qualifiedPeer(x:Box<F>|Models.Peer,v:Models.Peer){x=v;return x.read().info()}
export function qualified(x:Models.Box<Models.First>|Peer,v:Peer){x=v;return x.read().info()}
export function shadow(x:Box<F>|Peer,v:Peer){class Peer { read(){return 'bad'} };x=v;return x.read().info()}
export function member(x:Box<F>|Peer,v:Peer){x=v;const z=x.read();return z.info()}
export function writtenAfter(x:Box<F>|Peer,v:Peer,w:Peer){x=v;v=w;return x.read().info()}
export function inherited(x:Peer|Child<F>,v:Child<F>){x=v;return x.read().info()}
export function defaults(x:Box<F>|Default,v:Default){x=v;return x.read().info()}
export function pair(x:Box<F>|Dual<F,L>,v:Dual<F,L>){x=v;return x.read().info()}
export function priorCopy(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;const y=x;x=w;return [y.read().info(),x.read().info()]}
export function stale(x:Box<F>|Peer,v:Peer){x=v;return x.read().onlyFirst()}
export function staleReverse(x:Box<F>|Peer,w:Box<F>){x=w;return x.read().onlyLast()}
export function swap(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;const a=x.read().onlyLast();x=w;return [a,x.read().onlyFirst()]}
export function cleared(x:Box<F>|Peer|undefined,v:Peer){x=v;x=undefined;return x?.read().info()}
export function qualifiedInput(x:Peer|Models.Box<Models.First>,v:Models.Box<Models.First>){x=v;return x.read().info()}
export function alias(x:Box<F>|Peer,v:Peer){const z=v;x=z;return x.read().info()}
export function nested(x:Box<F>|Peer,v:Peer,w:Box<F>){x=v;(()=>{x=w})();return x.read().info()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 }, [
    'app.ts:24:64 TS2339',
    'app.ts:25:73 TS2339',
    'app.ts:27:82 TS2339',
  ]);
  t.assert.equal(counts.CALLS, 53);
  t.assert.equal(counts.REJECTED_CALLS, 3);
});

test('compares assigned generic fields, method inputs and results by their declaration shapes', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-slots-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'models.ts': `export class A { readonly tag!: 'a' }
export class B { readonly tag!: 'b' }
export class Secret { private id=1 }
export class Other { private id=2 }
export class Local { #id=1 }
export class Rival { #id=2 }
export class Base { protected id=1 }
export class Child extends Base { extra=1 }
export class Separate { protected id=2 }
export class Left { field?:number }
export class Right { other?:number }
export class Numbered { value(){return 42} }
export class Text { value(){return 'text'} }
export class More { field!:number; extra!:boolean }
export class Readonly { readonly field!:number }
export class Holding<T> { value!:T;save(){} }
export class Output<T> { read():T{throw 0} save(){} }
export class Input<T> { read(input:T){} save(){} }
export class BHolder { value!:B;save(){} }
export class RivalHolder { value!:Rival;save(){} }
export class SeparateHolder { value!:Separate;save(){} }
export class RightHolder { value!:Right;save(){} }
export class MoreHolder { value!:More;save(){} }
export class BOutput { read():B{throw 0} save(){} }
export class ChildOutput { read():Child{throw 0} save(){} }
export class OtherOutput { read():Other{throw 0} save(){} }
export class TextOutput { read():Text{throw 0} save(){} }
export class AnyOutput { read():any{throw 0} save(){} }
export class BInput { read(input:B){} save(){} }
export class BaseInput { read(input:Base){} save(){} }
export class AnyInput { read(input:any){} save(){} }
export class Nested { field!:A }
export class NestedTwin { field!:A; extra=1 }
export class OtherNested { field!:B }
export class NestedHolder { value!:OtherNested;save(){} }
export class TwinHolder { value!:NestedTwin;save(){} }
export class Parent { accept(x:A){} }
export class Peer { accept(x:B){} }
export class PeerInput { read(input:Peer){} save(){} }
export class SecretOutput { read():Secret{throw 0} save(){} }
export class Empty { static method(){} }
export class Instance { method(){} }
export class EmptyOutput { read():Empty{throw 0} save(){} }`,
    'app.ts': `import { A, B as BFromModels, Base, Child, Left, Local, Numbered, Readonly, Secret, Holding, Output, Input,
  BHolder, RivalHolder, SeparateHolder, RightHolder, MoreHolder, BOutput, ChildOutput, OtherOutput,
  TextOutput, AnyOutput, BInput, BaseInput, AnyInput, Nested, NestedHolder, TwinHolder,
  Parent, PeerInput, SecretOutput, Instance, EmptyOutput } from './models.js'
class B { readonly tag!: 'a' }
export function direct(x:Holding<A>|BHolder,y:BHolder){x=y; x.save()}
export function reverse(x:BHolder|Holding<A>,y:BHolder){x=y; x.save()}
export function matching(x:Holding<BFromModels>|BHolder,y:BHolder){x=y; x.save()}
export function alias(x:Holding<B>|BHolder,y:BHolder){x=y; x.save()}
export function hidden(x:Holding<Local>|RivalHolder,y:RivalHolder){x=y; x.save()}
export function protectedId(x:Holding<Base>|SeparateHolder,y:SeparateHolder){x=y; x.save()}
export function weak(x:Holding<Left>|RightHolder,y:RightHolder){x=y; x.save()}
export function optional(x:Holding<Left>|MoreHolder,y:MoreHolder){x=y; x.save()}
export function readonly(x:Holding<Readonly>|MoreHolder,y:MoreHolder){x=y; x.save()}
export function result(x:Output<A>|BOutput,y:BOutput){x=y; x.save()}
export function subtype(x:Output<Base>|ChildOutput,y:ChildOutput){x=y; x.save()}
export function privateId(x:Output<Secret>|OtherOutput,y:OtherOutput){x=y; x.save()}
export function resultMethod(x:Output<Numbered>|TextOutput,y:TextOutput){x=y; x.save()}
export function unreachable(x:Output<never>|AnyOutput,y:AnyOutput){x=y; x.save()}
export function broad(x:Output<unknown>|AnyOutput,y:AnyOutput){x=y; x.save()}
export function broadResult(x:Output<Numbered>|AnyOutput,y:AnyOutput){x=y; x.save()}
export function contra(x:Input<Child>|BaseInput,y:BaseInput){x=y; x.save()}
export function input(x:Input<A>|BInput,y:BInput){x=y; x.save()}
export function acceptsAny(x:Input<never>|AnyInput,y:AnyInput){x=y; x.save()}
export function nested(x:Holding<Nested>|NestedHolder,y:NestedHolder){x=y; x.save()}
export function twin(x:Holding<Nested>|TwinHolder,y:TwinHolder){x=y; x.save()}
export function method(x:Input<Parent>|PeerInput,y:PeerInput){x=y; x.save()}
export function samePrivate(x:Output<Secret>|SecretOutput,y:SecretOutput){x=y; x.save()}
export function staticOnly(x:Output<Instance>|EmptyOutput,y:EmptyOutput){x=y; x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 24);
});

test('compares assigned union slots in the consuming null mode', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-unions-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  for (const strictNullChecks of [true, false]) {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'ESNext',
          strict: true,
          strictNullChecks,
          noEmit: true,
          types: [],
        },
      }),
      'slots.ts': `class A { a=1 }
class B { b=2 }
class C extends A { c=3 }
class Holding<T> { value!:T; save(){} }
class Output<T> { get():T{throw 0} save(){} }
class Input<T> { use(value:T){} save(){} }
class Nullable { value!:A|null;save(){} }
class Maybe { value!:A|undefined;save(){} }
class Either { value!:A|B;save(){} }
class Plain { value!:A;save(){} }
class Other { value!:B;save(){} }
class ChildEither { value!:A|C;save(){} }
class NullableOutput { get():A|null {throw 0} save(){} }
class EitherOutput { get():A|B {throw 0} save(){} }
class NullableInput { use(value:A|null){} save(){} }
class EitherInput { use(value:A|B){} save(){} }
class OtherInput { use(value:B){} save(){} }
class Unknown { value!:unknown;save(){} }
class ScalarOutput { get():string|number{throw 0} save(){} }
class ScalarInput { use(value:string|number){} save(){} }
class Empty {}
class Soft { name?:string }
class BroadOutput { get():number|any {throw 0} save(){} }
class UnknownOutput { get():number|unknown {throw 0} save(){} }
export function nullable(x:Holding<A>|Nullable,y:Nullable){x=y;x.save()}
export function maybe(x:Holding<A>|Maybe,y:Maybe){x=y;x.save()}
export function acceptsNull(x:Holding<null|A>|Nullable,y:Nullable){x=y;x.save()}
export function acceptsUndefined(x:Holding<A|undefined>|Maybe,y:Maybe){x=y;x.save()}
export function onlyUndefined(x:Holding<A|undefined>|Nullable,y:Nullable){x=y;x.save()}
export function onlyNull(x:Holding<null|A>|Maybe,y:Maybe){x=y;x.save()}
export function actual(x:Holding<A|null>|Plain,y:Plain){x=y;x.save()}
export function different(x:Holding<A|null>|Other,y:Other){x=y;x.save()}
export function subset(x:Holding<A>|Either,y:Either){x=y;x.save()}
export function superset(x:Holding<A|B>|Plain,y:Plain){x=y;x.save()}
export function sameSet(x:Holding<B|A>|Either,y:Either){x=y;x.save()}
export function extendsEither(x:Holding<A>|ChildEither,y:ChildEither){x=y;x.save()}
export function result(x:Output<A>|NullableOutput,y:NullableOutput){x=y;x.save()}
export function resultPeer(x:Output<A>|EitherOutput,y:EitherOutput){x=y;x.save()}
export function resultBoth(x:Output<A|B>|EitherOutput,y:EitherOutput){x=y;x.save()}
export function input(x:Input<A>|NullableInput,y:NullableInput){x=y;x.save()}
export function inputPeer(x:Input<A>|EitherInput,y:EitherInput){x=y;x.save()}
export function inputBoth(x:Input<A|B>|OtherInput,y:OtherInput){x=y;x.save()}
export function inputConflict(x:Input<A|C>|OtherInput,y:OtherInput){x=y;x.save()}
export function broad(x:Holding<unknown>|Unknown,y:Unknown){x=y;x.save()}
export function any(x:Holding<any>|Unknown,y:Unknown){x=y;x.save()}
export function scalarResult(x:Output<number>|ScalarOutput,y:ScalarOutput){x=y;x.save()}
export function scalarInput(x:Input<string>|ScalarInput,y:ScalarInput){x=y;x.save()}
export function absorbed(x:Output<string>|BroadOutput,y:BroadOutput){x=y;x.save()}
export function never(x:Output<never>|BroadOutput,y:BroadOutput){x=y;x.save()}
export function empty(x:Output<Empty>|UnknownOutput,y:UnknownOutput){x=y;x.save()}
export function soft(x:Output<Soft>|UnknownOutput,y:UnknownOutput){x=y;x.save()}
export function requiresField(x:Output<A>|UnknownOutput,y:UnknownOutput){x=y;x.save()}`,
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 28);
  }
});

test('keeps each generic union member in its application or declaration scope', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-terms-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Local { library=1 }
export class Mixed<T> { value!: T | Local; save(){} }
export class Result<T> { read(): T | null {throw 0} save(){} }
export class Sink<T,U> { use(input:T | U){} save(){} }
export class Default<T=Local> { value!:T | undefined; save(){} }`,
    'app.ts': `import {Local as Other,Mixed,Result,Sink,Default} from './library.js'
class Local { here=1 }
class Third { third=1 }
class T { t=1 }
class Here { value!:Local; save(){} }
class There { value!:Other; save(){} }
class Decoy { value!:T; save(){} }
class Both { value!:Local|Other; save(){} }
class Maybe { read():Local|null{throw 0} save(){} }
class HereSink { use(input:Local){} save(){} }
class OtherSink { use(input:Other){} save(){} }
export function caller(x:Mixed<Local>|Here,y:Here){x=y;x.save()}
export function declaration(x:Mixed<Third>|There,y:There){x=y;x.save()}
export function shadow(x:Mixed<Third>|Here,y:Here){x=y;x.save()}
export function sameName(x:Mixed<Local>|Decoy,y:Decoy){x=y;x.save()}
export function localT(x:Mixed<T>|Decoy,y:Decoy){x=y;x.save()}
export function appliedUnion(x:Mixed<Third|Local>|Here,y:Here){x=y;x.save()}
export function matchBoth(x:Mixed<Local>|Both,y:Both){x=y;x.save()}
export function conflictBoth(x:Mixed<Third>|Both,y:Both){x=y;x.save()}
export function nullable(x:Result<Local>|Maybe,y:Maybe){x=y;x.save()}
export function missingReturn(x:Result<Other>|Maybe,y:Maybe){x=y;x.save()}
export function either(x:Sink<Local,Other>|OtherSink,y:OtherSink){x=y;x.save()}
export function none(x:Sink<Third,Other>|HereSink,y:HereSink){x=y;x.save()}
export function broad(x:Mixed<any>|Decoy,y:Decoy){x=y;x.save()}
export function unknown(x:Mixed<unknown>|Both,y:Both){x=y;x.save()}
export function defaulted(x:Default|There,y:There){x=y;x.save()}
export function supplied(x:Default<Local>|There,y:There){x=y;x.save()}
export function defaultShadow(x:Default|Here,y:Here){x=y;x.save()}
export function defaultOther(x:Default|Decoy,y:Decoy){x=y;x.save()}
export function defaultBoth(x:Default|Both,y:Both){x=y;x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 19);
});

test('resolves assigned aliases in the declaring module with exact shadow controls', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-alias-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class A { a=1 }
export class B { b=1 }
export type Pair=A|B
export type Maybe=A|null
export type Nil=null
export type Missing=undefined
export type Anything=any
export type Opaque=unknown
export type Impossible=never
export type Alias=B
export type Count=number
export type Text=string
export type Unit=void
export class Holding<T> { value!:T; save(){} }
export class Output<T> { get():T {throw 0} save(){} }
export class Input<T> { set(v:T){} save(){} }
export class MaybeHolder { value!:Maybe; save(){} }
export class PairHolder { value!:Pair; save(){} }
export class NilOutput { get():Nil {throw 0} save(){} }
export class MissingOutput { get():Missing {throw 0} save(){} }
export class AnyOutput { get():Anything {throw 0} save(){} }
export class UnknownOutput { get():unknown {throw 0} save(){} }
export class NeverOutput { get():Impossible {throw 0} save(){} }
export class NumberOutput { get():Count {throw 0} save(){} }
export class Absorbed { get():unknown|Anything {throw 0} save(){} }
export class AnyHolder { value!:Anything;save(){} }
export type Chain=Pair
export type More=Maybe|undefined
export type IncludesAny=Pair|Anything
export type Callback=()=>B
export type Deep<T=A>=T|null
export type Recursive=A|Recursive[]`,
    'app.ts': `import { A as Real, B as Peer, Pair, Maybe, Nil, Missing, Anything, Opaque, Impossible, Alias, Count, Text,
  Holding, Output, Input, MaybeHolder, PairHolder, NilOutput, MissingOutput, AnyOutput, UnknownOutput, NeverOutput, NumberOutput,
  Unit, Absorbed, AnyHolder, Chain, More, IncludesAny, Callback, Deep, Recursive } from './library.js'
class A { decoy=1 }
class B { other=1 }
class Plain { value!:Real; save(){} }
class Decoy { value!:A; save(){} }
class Second { value!:Peer; save(){} }
class PlainOutput { get():Real {throw 0} save(){} }
class AliasInput { set(v:Pair){} save(){} }
class PlainInput { set(v:Real){} save(){} }
export function clientMaybe(x:Holding<Maybe>|Plain,y:Plain){x=y;x.save()}
export function clientPair(x:Holding<Pair>|Second,y:Second){x=y;x.save()}
export function sourceMaybe(x:Holding<Real>|MaybeHolder,y:MaybeHolder){x=y;x.save()}
export function sourcePair(x:Holding<Peer>|PairHolder,y:PairHolder){x=y;x.save()}
export function clientDecoy(x:Holding<Maybe>|Decoy,y:Decoy){x=y;x.save()}
export function pairDecoy(x:Holding<Pair>|Decoy,y:Decoy){x=y;x.save()}
export function bothMaybe(x:Holding<Maybe>|MaybeHolder,y:MaybeHolder){x=y;x.save()}
export function bothPair(x:Holding<Pair>|PairHolder,y:PairHolder){x=y;x.save()}
export function directAlias(x:Holding<Alias>|Second,y:Second){x=y;x.save()}
export function aliasedInput(x:Input<Pair>|PlainInput,y:PlainInput){x=y;x.save()}
export function concreteInput(x:Input<Real>|AliasInput,y:AliasInput){x=y;x.save()}
export function targetAny(x:Output<Anything>|UnknownOutput,y:UnknownOutput){x=y;x.save()}
export function targetUnknown(x:Output<Opaque>|UnknownOutput,y:UnknownOutput){x=y;x.save()}
export function targetNever(x:Output<Impossible>|AnyOutput,y:AnyOutput){x=y;x.save()}
export function sourceNever(x:Output<Real>|NeverOutput,y:NeverOutput){x=y;x.save()}
export function sourceAny(x:Output<Real>|AnyOutput,y:AnyOutput){x=y;x.save()}
export function sourceNil(x:Output<Real>|NilOutput,y:NilOutput){x=y;x.save()}
export function sourceMissing(x:Output<Real>|MissingOutput,y:MissingOutput){x=y;x.save()}
export function targetNil(x:Output<Nil>|PlainOutput,y:PlainOutput){x=y;x.save()}
export function targetMissing(x:Output<Missing>|PlainOutput,y:PlainOutput){x=y;x.save()}
export function aliasCount(x:Output<Count>|NumberOutput,y:NumberOutput){x=y;x.save()}
export function aliasText(x:Output<Text>|NumberOutput,y:NumberOutput){x=y;x.save()}
export function discard(x:Output<Unit>|UnknownOutput,y:UnknownOutput){x=y;x.save()}
export function absorbsUnknown(x:Output<Real>|Absorbed,y:Absorbed){x=y;x.save()}
export function absorbsUnknownField(x:Holding<Real>|AnyHolder,y:AnyHolder){x=y;x.save()}
export function nestedSet(x:Output<Pair>|PlainOutput,y:PlainOutput){x=y;x.save()}
export function formalUnion(x:Holding<A|Pair>|PairHolder,y:PairHolder){x=y;x.save()}
class BroadInput { set(v:Opaque){} save(){} }
export function link(x:Holding<Chain>|Plain,y:Plain){x=y;x.save()}
export function expanded(x:Holding<More>|Plain,y:Plain){x=y;x.save()}
export function absorbed(x:Output<IncludesAny>|UnknownOutput,y:UnknownOutput){x=y;x.save()}
export function signature(x:Output<Callback>|AnyOutput,y:AnyOutput){x=y;x.save()}
export function broadMethod(x:Input<Deep>|BroadInput,y:BroadInput){x=y;x.save()}
export function boundedMethod(x:Input<Recursive>|BroadInput,y:BroadInput){x=y;x.save()}
export function broadTarget(x:Input<Impossible>|BroadInput,y:BroadInput){x=y;x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 34);
});

test('checks named fields and methods after assigning a union receiver', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-fields-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class A { a=1 }
export class B { b=1 }
export type Pair=A|B
export class Holding<T> { value!:T; save(){} }
export class PairHolder { value!:Pair; save(){} }
export class Reader { get():A {throw 0} save(){} }
export class Writer { set(v:A){} save(){} }`,
    'app.ts': `import { A as Real, B as Other, Holding, PairHolder, Reader, Writer } from './library.js'
class A { decoy=1 }
class Plain { value!:Real; save(){} }
class Decoy { value!:A; save(){} }
class Second { value!:Other; save(){} }
class LocalReader { get():A {throw 0} save(){} }
class LocalWriter { set(v:A){} save(){} }
class Chain { value!:Plain; save(){} }
class LocalChain { value!:Decoy; save(){} }
export function forward(x:Plain|Decoy,z:Decoy){x=z;x.save()}
export function reverse(x:Decoy|Plain,z:Plain){x=z;x.save()}
export function first(x:Plain|Decoy,z:Plain){x=z;x.save()}
export function second(x:Decoy|Plain,z:Decoy){x=z;x.save()}
export function generic(x:Holding<Real>|Plain|Decoy,y:Plain,z:Decoy){x=y;x.save();x=z;x.save()}
export function copied(x:Plain|Decoy,z:Decoy){x=z;const copy=x;copy.save()}
export function union(x:PairHolder|Second,y:Second){x=y;x.save()}
export function shadow(x:PairHolder|Decoy,y:Decoy){x=y;x.save()}
export function getter(x:Reader|LocalReader,y:LocalReader){x=y;x.save()}
export function setter(x:Writer|LocalWriter,y:LocalWriter){x=y;x.save()}
export function nested(x:Chain|LocalChain,y:LocalChain){x=y;x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 12);
});

test('keeps explicit any and unknown distinct from named and inferred instance fields', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-broad-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Real { r=1 }
export class Mark { value!:Real;save(){} }
export class Maybe { value!:any;save(){} }
export class Broad { value!:unknown;save(){} }
export class Count { value!:number;save(){} }
export class Text { value!:string;save(){} }
export class TypedAny { value:any=3;save(){} }
export class TypedUnknown { value:unknown=4;save(){} }
class Different { d=1 }
export class GivenAny { value:any=new Different();save(){} }
export class GivenOpaque { value:(unknown)=new Real();save(){} }
export class Inferred { value=new Real();save(){} }
export class Neighbour { value=new Different();save(){} }`,
    'app.ts': `import { Mark,Maybe,Broad,Count,Text,TypedAny,TypedUnknown, GivenAny, GivenOpaque, Inferred, Neighbour } from './library.js'
class Real { decoy=1 }
class Unknown { bad=0 }
class Any { other=2 }
class Named { value!:Any;save(){} }
class Different { value!:Unknown;save(){} }
class Scalar { value=1;save(){} }
export function fromAny(x:Mark|Maybe,y:Maybe){x=y;x.save()}
export function fromUnknown(x:Mark|Broad,y:Broad){x=y;x.save()}
export function toAny(x:Maybe|Count,y:Count){x=y;x.save()}
export function toUnknown(x:Broad|Count,y:Count){x=y;x.save()}
export function named(x:Named|Different,y:Different){x=y;x.save()}
export function initializedAny(x:Count|TypedAny,y:TypedAny){x=y;x.save()}
export function initializedUnknown(x:Count|TypedUnknown,y:TypedUnknown){x=y;x.save()}
export function hold(x:Count|Scalar,y:Scalar){x=y;x.save()}
export function moved(x:Mark|Maybe|Broad,y:Maybe,z:Broad){x=y;x.save();x=z;x.save()}
export function givenAny(x:Mark|GivenAny,y:GivenAny){x=y;x.save()}
export function givenOpaque(x:Mark|GivenOpaque,y:GivenOpaque){x=y;x.save()}
export function inferred(x:Mark|Inferred,y:Inferred){x=y;x.save()}
export function neighbour(x:Mark|Neighbour,y:Neighbour){x=y;x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 18);
});

test('distinguishes an empty instance contract from a primitive or callable on assignment', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-empty-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'slots.ts': `class Empty {}
class Known { own=1 }
type Callback=()=>Known
type Maybe=Callback|null
class Box<T>{ value!:T; save(){} }
class Setter<T>{ set(v:T){} save(){} }
class Fields { value!:Empty;save(){} }
class Action { value!:Callback;save(){} }
class Produce { read():Empty{throw 0} save(){} }
class Callable { read():Callback{throw 0} save(){} }
class Count { set(v:number){} save(){} }
class Text { set(v:string){} save(){} }
class Erased { set(v:Empty){} save(){} }
class Use { set(v:Callback){} save(){} }
export function field(x:Fields|Action,y:Action){x=y;x.save()}
export function getter(x:Produce|Callable,y:Callable){x=y;x.save()}
export function numberInput(x:Count|Erased,y:Erased){x=y;x.save()}
export function stringInput(x:Text|Erased,y:Erased){x=y;x.save()}
export function callbackInput(x:Erased|Use,y:Use){x=y;x.save()}
export function alias(x:Box<Empty>|Action,y:Action){x=y;x.save()}
export function empty(x:Setter<Empty>|Text,y:Text){x=y;x.save()}
export function reversed(x:Setter<Callback>|Erased,y:Erased){x=y;x.save()}
export function nullable(x:Setter<Maybe>|Erased,y:Erased){x=y;x.save()}
class Output<T>{ read():T{throw 0} save(){} }
export function incompatible(x:Output<Callback>|Produce,y:Produce){x=y;x.save()}
export function primitive(x:Box<number>|Fields,y:Fields){x=y;x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 11);
});

test('keeps namespace names inside type arguments separate from receiver qualification', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-arguments-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class A { a=1 }
export class B { b=1 }
export type Pair=A|B
export type Maybe=A|null
export type Anything=any
export class Holding<T> { value!:T; save(){} }
export class Output<T> { get():T {throw 0} save(){} }
export class Input<T> { set(v:T){} save(){} }`,
    'app.ts': `import * as Models from './library.js'
import { A as Real, Holding, Input, Output } from './library.js'
class A { decoy=1 }
type Pair=A
type Anything=never
class Plain { value!:Real; save(){} }
class Decoy { value!:A; save(){} }
class PlainInput { set(v:Real){} save(){} }
class UnknownOutput { get():unknown {throw 0} save(){} }
export function pair(x:Holding<Models.Pair>|Plain,y:Plain){x=y;x.save()}
export function reverse(x:Plain|Holding<Models.Maybe>,y:Plain){x=y;x.save()}
export function decoy(x:Holding<Models.Pair>|Decoy,y:Decoy){x=y;x.save()}
export function input(x:Input<Models.A>|PlainInput,y:PlainInput){x=y;x.save()}
export function output(x:Output<Models.Anything>|UnknownOutput,y:UnknownOutput){x=y;x.save()}
export function nested(x:Holding<A|Models.Pair>|Plain,y:Plain){x=y;x.save()}
export function replaced(x:Holding<Models.Pair>|Plain|Decoy,y:Plain,z:Decoy){x=y;x.save();x=z;x.save()}
export function copied(x:Input<Models.Pair>|PlainInput,y:PlainInput){x=y;const copy=x;copy.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 9);
});

test('retains qualified receiver arms across assignments, copies and returned values', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-qualified-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Peer { peer=1; run(){} }
export class Active { active=1; run(){} }
export class Left { left=1; save():Peer {throw 0} }
export class Right { right=1; save():Active {throw 0} }
export class Box<T> { item!:T; save():Peer {throw 0} }`,
    'app.ts': `import * as Models from './library.js'
class Peer { peerDecoy=1; run(){} }
class Active { activeDecoy=1; run(){} }
class Left { leftDecoy=1; save():Peer { throw 0 } }
class Right { rightDecoy=1; save():Active { throw 0 } }
export function both(x:Models.Left|Models.Right,y:Models.Right){x=y; x.save().run()}
export function other(x:Models.Right|Models.Left,y:Models.Left){x=y; x.save().run()}
export function first(x:Models.Left|Right,y:Right){x=y; x.save().run()}
export function last(x:Left|Models.Right,y:Models.Right){x=y;x.save().run()}
export function copied(x:Models.Left|Models.Right,y:Models.Right){x=y;const copy=x;copy.save().run()}
export function saved(x:Models.Left|Models.Right,y:Models.Right){x=y;const saved=x.save(); saved.run()}
export function fresh(x:Models.Left|Models.Right){x=new Models.Right(); x.save().run()}
export function mixed(x:Models.Box<Models.Peer>|Models.Right,y:Models.Right){x=y; x.save().run()}
export function group(x:Models.Left|Models.Right|null,y:Models.Right){x=y; x.save().run()}
export function swapped(x:Models.Left|Models.Right,y:Models.Right,z:Models.Left){x=y; x.save().run(); x=z;x.save().run()}
export function spaced(x:Models.Left|Models.Right){x=new Models /* gap */ . Right();x.save().run()}
export function prior(x:Models.Left|Models.Right,y:Models.Left){x=new Models.Right();const copy=x;x=y;copy.save().run();x.save().run()}
export function nested(x:Models.Left|Models.Right,y:Models.Right){x=y;{class Right {save(){}};class Active {run(){}};x.save().run()}}
export function escaped(x:Models.Left|Models.Right){x=new Models.R\\u0069ght();x.save().run()}
export function assignment(x:Models.Left|Models.Right,y:Models.Right,z:Models.Left){x=y;const saved=x.save();x=z;saved.run();x.save().run()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 40);
});

test('preserves qualified union owners even when a file has no guards', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-qualified-plain-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Peer { peer=1; run(){} }
export class Active { active=1; run(){} }
export class Left { left=1; save():Peer {throw 0} }
export class Right { right=1; save():Active {throw 0} }
export class Box<T> { item!:T; save():Peer {throw 0} }
export namespace Family {
  export class Peer { peer2=1; run(){} }
  export class Active { active2=1; run(){} }
  export class Left { left2=1; save():Peer {throw 0} }
  export class Right { right2=1; save():Active {throw 0} }
}`,
    'app.ts': `import * as Models from './library.js'
class Peer { peerDecoy=1; run(){} }
class Active { activeDecoy=1; run(){} }
class Left { leftDecoy=1; save():Peer { throw 0 } }
class Right { rightDecoy=1; save():Active { throw 0 } }
export function both(x:Models.Left|Models.Right){x.save().run()}
export function reverse(x:Models.Right|Models.Left){x.save().run()}
export function local(x:Models.Left|Right){x.save().run()}
export function importLast(x:Left|Models.Right){x.save().run()}
export function nested(x:Models.Family.Left|Models.Family.Right){x.save().run()}
export function duplicate(x:Models.Left|Models.Family.Left){x.save().run()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 12);
});

test('keeps namespace and alias identities across guards and local decoys', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-qualified-guards-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Left { readonly kind='left';left=1; save(){} }
export class Right { readonly kind='right';right=1; save(){} }
export namespace Family {
  export class Left { nestedLeft=1; save(){} }
  export class Right { nestedRight=1; save(){} }
}
export type Both = Left | Right`,
    'app.ts': `import * as Models from './library.js'
import type * as Types from './library.js'
class Left { localLeft=1;save(){} }
class Right { localRight=1;save(){} }
export function both(x:Models.Left|Models.Right){x.save()}
export function reverse(x:Models.Right|Models.Left){x.save()}
export function local(x:Models.Left|Right){x.save()}
export function importLast(x:Left|Models.Right){x.save()}
export function nested(x:Models.Family.Left|Models.Family.Right){x.save()}
export function duplicate(x:Models.Left|Models.Family.Left){x.save()}
export function copy(x:Models.Left|Models.Right){const y=x;y.save()}
export function optional(x:Models.Left|Models.Right|null){x?.save()}
export function whitespace(x:Models . Left | Models . Right){x.save()}
export function changedScope(x:Models.Left|Models.Right){class Models { static save(){} }; x.save()}
export function types(x:Types.Left|Types.Right){x.save()}
export function qualified(x:Models.Family.Left|Types.Right){x.save()}
export function escaped(x:Models.L\\u0065ft|Models.R\\u0069ght){x.save()}
export function alias(x:Models.Left|Models.Right){const y=x;return y.save()}
export function positive(x:Models.Left | Models.Right){if(x.kind==='right')x.save();else x.save()}
export function negative(x:Models.Left | Models.Right){if(x.kind!=='left')x.save();else x.save()}
export function optionalTag(x:Models.Left | Models.Right | null){if(x?.kind==='right')x.save()}
export function early(x:Models.Left | Models.Right){if(x.kind==='left')return; x.save()}
function left(v: Models.Left | Models.Right): v is Models.Left {return "left" in v}
function right(v: Models.Left | Models.Right): v is Models.Right {return "right" in v}
export function positiveInstance(x:Models.Left|Models.Right){if(x instanceof Models.Left)x.save();if(x instanceof Models.Right)x.save()}
export function negativeInstance(x:Models.Left|Models.Right){if(!(x instanceof Models.Left))x.save();if(!(x instanceof Models.Right))x.save()}
export function byPredicate(x:Models.Left|Models.Right){if(left(x))x.save();if(right(x))x.save()}
export function notPredicate(x:Models.Left|Models.Right){if(!left(x))x.save();if(!right(x))x.save()}
export function earlier(x:Models.Left|Models.Right){if(x instanceof Models.Left)return; x.save()}
import type { Both as Pair } from './library.js'
class Both { decoy=1; save(){} }
export function checkAlias(x:Pair){if(x instanceof Models.Left)return; x.save()}
export function checkLocal(x:Left|Right){x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 35);
});

for (const decoys of [
  '',
  `
class Item { save(){} }
class Left { save(){} }
class Right { save(){} }`,
])
  test(`checks qualified union declarations ${decoys ? 'with' : 'without'} same-name local classes`, async (t) => {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-union-visibility-'));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'ESNext',
          strict: true,
          noEmit: true,
          types: [],
        },
      }),
      'library.ts': `export class Left { readonly kind='a';left=1; save(){} }
export class Right { readonly kind='b';right=1; save(){} }
export namespace Family {
  export class Left { readonly kind='a'; nested=1; save(){} }
  export class Right { readonly kind='b'; nested=2; save(){} }
}`,
      'first.ts': `export class Item { readonly kind='a'; age=1; save(){} }`,
      'second.ts': `export class Item { readonly kind='b'; code=''; save(){} }`,
      'app.ts': `import * as M from './library.js'
import type * as A from './first.js'
import type * as B from './second.js'
export function plain(x:M.Right|M.Left){x.save()}
export function instance(x:M.Left|M.Right){if(x instanceof M.Left)return;x.save()}
export function byTag(x:M.Left|M.Right){if(x.kind==='a')x.save();else x.save()}
export function sameName(Right:M.Left|M.Right){if(Right.kind==='b')Right.save()}
export function assigned(x:M.Left|M.Right,y:M.Right){x=y;x.save()}
export function nested(x:M.Family.Left|M.Family.Right){if(x.kind==='a')x.save();else x.save()}
export function duplicate(x:A.Item|B.Item){if(x.kind==='a')x.save();else x.save()}
export function reversed(x:B.Item|A.Item){if(x.kind==='a')x.save();else x.save()}
export function value(Item:A.Item|B.Item){if(Item.kind==='b')Item.save()}
export function local(x:A.Item|B.Item){class Item {save(){}};if(x.kind==='a')x.save();else x.save()}
export function copy(x:A.Item|B.Item){const y=x;if(y.kind==='a')y.save();else y.save()}
export function spaced(x:A . Item | B . Item){if(x.kind==='b')x.save()}${decoys}`,
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 18);
  });

test('blocks conflicting star exports before a projected receiver call', async () => {
  // TS2308. The barrel exports two different Item declarations.
  await assertCachedCalls(
    {
      'first.ts': `export class Item { readonly kind='a'; age=1; save(){} }`,
      'second.ts': `export class Item { readonly kind='b'; code=''; save(){} }`,
      'barrel.ts': `export * from './first.js'
export * from './second.js'`,
      'app.ts': `import type * as A from './barrel.js'
import type * as B from './second.js'
class Item { save(){} }
export function uncertain(x:A.Item|B.Item){if(x.kind==='a')x.save();else x.save()}`,
    },
    [],
  );
});

test('narrows literal presence tests by declared instance member ownership', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-presence-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Left { left=1; save(){} }
export class Right { right=1; save(){} }
export namespace Family {
  export class Left { nestedLeft=1; save(){} }
  export class Right { nestedRight=1; save(){} }
}
export type Both=Left|Right
export class Optional { extra?:number; save(){} }
export class Action { act(){}; save(){} }
export class Numeric { 1=0; save(){} }`,
    'app.ts': `import * as Models from './library.js'
import type * as Types from './library.js'
class Left { localLeft=1;save(){} }
class Right { localRight=1;save(){} }
export function positive(x:Models.Left|Models.Right){if('left' in x)x.save();else x.save()}
export function reverse(x:Models.Right|Types.Left){if('right' in x)x.save();else x.save()}
export function negative(x:Models.Left|Models.Right){if(!('right' in x))x.save();else x.save()}
export function earlier(x:Models.Left|Models.Right){if('left' in x)return;x.save()}
export function conjunction(x:Models.Left|Models.Right,a:boolean){if(a&&'right' in x)x.save()}
export function grouped(x:Models.Left|Models.Right){if((('right')) in x)x.save()}
export function template(x:Models.Left|Models.Right){if(\`right\` in x)x.save()}
export function escaped(x:Models.Left|Models.Right){if('r\\u0069ght' in x)x.save()}
export function mixed(x:Left|Models.Right){if('right' in x)x.save();else x.save()}
export function deep(x:Models.Family.Left|Models.Family.Right){if('nestedRight' in x)x.save();else x.save()}
export function local(x:Left|Right){if('localRight' in x)x.save();else x.save()}
export function optional(x:Models.Left|Models.Optional){if('extra' in x)x.save();else x.save()}
export function method(x:Models.Left|Models.Action){if('act' in x)x.save();else x.save()}
export function numeric(x:Models.Left|Models.Numeric){if(1 in x)x.save();else x.save()}
export function shadow(x:Pair){if(!('left' in x))x.save()}
export function saved(x:Models.Left|Models.Right){const alias=x; if('right' in alias) alias.save()}
export function dynamic(x:Models.Left|Models.Right,right:string){if(right in x)x.save();else x.save()}
import type { Both as Pair } from './library.js'`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 27);
});

test('distinguishes optional and static members in presence checks', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-presence-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Maybe { key?: object; save(){} }
export class Primitive { key?:number; save(){} }
export interface Field { key?:object; save():void }
export class Public { constructor(public key?:object) {} save(){} }
export interface OptionalMethod { key?():string; save():void }
export class Getter { get key(){return 1}; save(){} }
export class Protected { protected key?:object; save(){} }
export class Literal { readonly key?:'one'; save(){} }
export class Nulls { key:object|undefined; save(){} }
export class Prototype { key(){} save(){} }
export class Fallback { static key=1; save(){} }
export class Read { readonly key=1; save(){} }
export class Loose { key?:any; save(){} }
export class MaybeChild extends Maybe {override save(){} }
export class Other {other=1; save(){}}`,
    'app.ts': `import * as Models from './library.js'
export function readMaybe(x:Models.Maybe|Models.Other){if("key" in x)x.save();else x.save()}
export function readPrimitive(x:Models.Primitive|Models.Other){if("key" in x)x.save();else x.save()}
export function readField(x:Models.Field|Models.Other){if("key" in x)x.save();else x.save()}
export function readPublic(x:Models.Public|Models.Other){if("key" in x)x.save();else x.save()}
export function readOptionalMethod(x:Models.OptionalMethod|Models.Other){if("key" in x)x.save();else x.save()}
export function readGetter(x:Models.Getter|Models.Other){if("key" in x)x.save();else x.save()}
export function readProtected(x:Models.Protected|Models.Other){if("key" in x)x.save();else x.save()}
export function readLiteral(x:Models.Literal|Models.Other){if("key" in x)x.save();else x.save()}
export function readNulls(x:Models.Nulls|Models.Other){if("key" in x)x.save();else x.save()}
export function readPrototype(x:Models.Prototype|Models.Other){if("key" in x)x.save();else x.save()}
export function readFallback(x:Models.Fallback|Models.Other){if("key" in x)x.save();else x.save()}
export function readRead(x:Models.Read|Models.Other){if("key" in x)x.save();else x.save()}
export function readLoose(x:Models.Loose|Models.Other){if("key" in x)x.save();else x.save()}
export function readMaybeChild(x:Models.MaybeChild|Models.Other){if("key" in x)x.save();else x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 28);
});

test('uses merged and indexed declaration evidence for presence checks', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-presence-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Left { left=1; save(){} }
export class Right { right=1; save(){} }
export namespace Family {
  export class Left { nestedLeft=1; save(){} }
  export class Right { nestedRight=1; save(){} }
}
export class Inherited extends Right { override save(){} }
export class Indexed { [key:string]:unknown; save(){} }
export interface Shell { right?:Left; save():void }
export class Restricted { protected right=1; save(){} }
export class PrivateKey { #left=1; save(){} }
export class Restored { get right(){ return 1}; save(){} }
export interface Late { save():void }
export interface Late { right:number }`,
    'app.ts': `import * as Models from './library.js'
import type * as Types from './library.js'
class Left { localLeft=1;save(){} }
class Right { localRight=1;save(){} }
export function inherited(x:Models.Left|Models.Inherited){if('right' in x)x.save();else x.save()}
export function indexable(x:Models.Left|Models.Indexed){if('left' in x)x.save();else x.save()}
export function variable(x:Models.Left|Models.Right){const key='right';if(key in x)x.save();else x.save()}
export function shell(x:Models.Left|Models.Shell){if('right' in x)x.save();else x.save()}
export function protectedKey(x:Models.Left|Models.Restricted){if('right' in x)x.save();else x.save()}
export function privateKey(x:Models.Left|Models.PrivateKey){if('left' in x)x.save();else x.save()}
export function viaGetter(x:Models.Left|Models.Restored){if('right' in x)x.save();else x.save()}
export function abstract(x:Models.Left|Models.Late){if('right' in x)x.save();else x.save()}
export function alias(x:Models.Left|Models.Right){if('left' in x){x=new Models.Right();x.save()}}
export function sequence(x:Models.Left|Models.Right,y:Models.Left){if('right' in x){x=y;x.save()}}
export function nullable(x:Models.Left|Models.Right|null){if(x&&'right' in x)x.save()}
export function dynamic(x:Models.Left|Models.Right,left:string){if(left in x)x.save();else x.save()}
export function dynamicT(x:Models.Left|Models.Right,k:string){if(\`\${k}\` in x)x.save();else x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 24);
});

test('checks literal and symbol keys at their lexical declarations before narrowing both branches', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-presence-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  // The same call spelling has different owners across the four modules.
  // A widened symbol cannot select the iterator branch, even if copied from it.
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Header { field=0; 1=2; save(){} }
export class Other { other=1;save(){} }
export class Signature { [Symbol.iterator]() {return [1][Symbol.iterator]()};save(){} }
export class Text { '[Symbol.iterator]'=0;save(){} }`,
    'literals.ts': `import * as M from './library.js'
export function typed(x:M.Other|M.Header){const key:'field'='field';if(key in x)x.save();else x.save()}
export function escaped(x:M.Other|M.Header){const key:'field'='f\\u0069eld';if(key in x)x.save();else x.save()}
export function numeric(x:M.Other|M.Header){const key:1=1;if(key in x)x.save();else x.save()}
export function wide(x:M.Other|M.Header){const key:string='field';if(key in x)x.save();else x.save()}
export function plain(x:M.Other|M.Header){const key='field';if(key in x)x.save();else x.save()}
export function asConst(x:M.Other|M.Header){const key='field' as const;if(key in x)x.save();else x.save()}
export function satisfiesString(x:M.Other|M.Header){const key='field' satisfies string;if(key in x)x.save();else x.save()}
export function grouped(x:M.Other|M.Header){const key:'field'=('field');if(key in x)x.save();else x.save()}
export function copied(x:M.Other|M.Header){const local='field';const key=local;if(key in x)x.save();else x.save()}
export function mutable(x:M.Other|M.Header){let key='field';if(key in x)x.save();else x.save()}
export function shadow(x:M.Other|M.Header){const key:'field'='field'; {const key='other';if(key in x)x.save();else x.save()}if(key in x)x.save();else x.save()}
export function direct(x:M.Other|M.Signature){if(Symbol.iterator in x)x.save();else x.save()}
export function widenedSymbol(x:M.Other|M.Signature){const key=Symbol.iterator;if(key in x)x.save();else x.save()}
export function explicitSymbol(x:M.Other|M.Signature){const key:typeof Symbol.iterator=Symbol.iterator;if(key in x)x.save();else x.save()}
export function groupedSymbol(x:M.Other|M.Signature){const key:typeof Symbol.iterator=(Symbol.iterator);if(key in x)x.save();else x.save()}
export function bracketSymbol(x:M.Other|M.Signature){const key:typeof Symbol.iterator=Symbol['iterator'];if(key in x)x.save();else x.save()}
export function broadSymbol(x:M.Other|M.Signature){const key:symbol=Symbol.iterator;if(key in x)x.save();else x.save()}
export function capturedSymbol(x:M.Other|M.Signature){const key=Symbol.iterator; return ()=>{if(key in x)x.save();else x.save()};}
export function literalSpelling(x:M.Other|M.Signature){const key='[Symbol.iterator]';if(key in x)x.save();else x.save()}
export function symbolText(x:M.Other|M.Text){const key=Symbol.iterator;if(key in x)x.save();else x.save()}
export function literalText(x:M.Other|M.Text){const key:'[Symbol.iterator]'='[Symbol.iterator]';if(key in x)x.save();else x.save()}`,
    'scope.ts': `import * as M from './library.js'
const key='field'
const alias=key
export function direct(x:M.Other|M.Header){if(key in x)x.save();else x.save()}
export function copy(x:M.Other|M.Header){if(alias in x)x.save();else x.save()}
export function local(x:M.Other|M.Header){const nested=key; if(nested in x)x.save();else x.save()}
export function shadow(x:M.Other|M.Header){const key='other'; if(key in x)x.save();else x.save()}
export function nested(x:M.Other|M.Header){const key='field'; {const key='other';if(key in x)x.save();else x.save()} if(key in x)x.save();else x.save()}
export function invoke(x:M.Other|M.Header){const key='field'; return ()=>{if(key in x)x.save();else x.save()}}
export function body(x:M.Other|M.Header){const key='field'; return (x:M.Other|M.Header)=>{if(key in x)x.save();else x.save()}}
export function write(x:M.Other|M.Header,y:M.Other|M.Header){const key='field';x=y; if(key in x)x.save();else x.save()}
export function changed(x:M.Other|M.Header,y:M.Other){const key='field';if(key in x){x=y;x.save()}else x.save()}
export function typed(x:M.Other|M.Header,key:'field'){if(key in x)x.save();else x.save()}
export function typedCopy(x:M.Other|M.Header,name:'field'){const key=name;if(key in x)x.save();else x.save()}
export function bracket(x:M.Other|M.Header,person:{key:'field'}){if(person.key in x)x.save();else x.save()}`,
    'shadow.ts': `import * as M from './library.js'
export function direct(x:M.Other|M.Signature,Symbol:{iterator:'other'}){if(Symbol.iterator in x)x.save();else x.save()}
export function copy(x:M.Other|M.Signature,Symbol:{iterator:'other'}){const key=Symbol.iterator;if(key in x)x.save();else x.save()}
export function bracket(x:M.Other|M.Signature,Symbol:{iterator:'other'}){if(Symbol['iterator'] in x)x.save();else x.save()}
export function grouped(x:M.Other|M.Signature,Symbol:{iterator:'other'}){if((Symbol.iterator) in x)x.save();else x.save()}
export function broad(x:M.Other|M.Signature,Symbol:{iterator:string}){if(Symbol.iterator in x)x.save();else x.save()}
export function literal(x:M.Other|M.Text,Symbol:{iterator:'[Symbol.iterator]'}){if(Symbol.iterator in x)x.save();else x.save()}
export function field(x:M.Other|M.Header,keys:{field:'field'}){const key=keys.field; if(key in x)x.save();else x.save()}
export function copied(x:M.Other|M.Signature,Symbol:{iterator:'other'}){const key=Symbol.iterator;return (Symbol:{iterator:'other'})=>{if(key in x)x.save();else x.save()}}
export function dynamic(x:M.Other|M.Signature,Symbol:{iterator:string}){const key=Symbol.iterator;if(key in x)x.save();else x.save()}
export function globalSymbol(x:M.Other|M.Signature){if(Symbol.iterator in x)x.save();else x.save()}`,
    'assertions.ts': `import * as M from './library.js'
const stable='field'
export function base(x:M.Other|M.Header){const key='field';const match=key in x; if(match)x.save();else x.save()}
export function typed(x:M.Other|M.Header){const key:'field'='field';const match=key in x; if(match)x.save();else x.save()}
export function annotation(x:M.Other|M.Signature,key:typeof Symbol.iterator){if(key in x)x.save();else x.save()}
export function grouped(x:M.Other|M.Signature){if(Symbol['iterator'] in x)x.save();else x.save()}
export function asserted(x:M.Other|M.Header){if(('field' as const) in x)x.save();else x.save()}
export function conforms(x:M.Other|M.Header){if(('field' satisfies string) in x)x.save();else x.save()}
export function wide(x:M.Other|M.Header){if(('field' as string) in x)x.save();else x.save()}
export function fixed(x:M.Other|M.Header){const key='field' as 'field';if(key in x)x.save();else x.save()}
export function closure(x:M.Other|M.Header){const key:string='field';return ()=>{if(key in x)x.save();else x.save()}}
export function shadow(x:M.Other|M.Header){const stable='other';if(stable in x)x.save();else x.save()}
export function double(x:M.Other|M.Header){const key=stable;const key2=key;if(key2 in x)x.save();else x.save()}
export function retag(x:M.Other|M.Header){const key=stable;const nested=()=>{const stable='other'; if(key in x)x.save();else x.save()};return nested()}
export function copy(x:M.Other|M.Signature){const exact:typeof Symbol.iterator=Symbol.iterator;const key=exact;if(key in x)x.save();else x.save()}
export function matched(x:M.Other|M.Header, input:{key:'field'}){const member=input.key; if(member in x)x.save();else x.save()}
export function property(x:M.Other|M.Header, input:{key:string}){const member=input.key; if(member in x)x.save();else x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 121);
});

test('checks nested namespace constructors, assignment order and both instanceof branches', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-guard-qualified-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  // Prefixes and leaf names intentionally repeat across files and namespaces.
  // The order module references a later namespace from several deferred bodies.
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Left { outer=0; save(){} }
export class Right { same=0; save(){} }
export namespace Family {
  export class Left { left=1; save(){} }
  export class Right { right=1; save(){} }
  export type Both = Left | Right;
  export namespace Inner {
    export class Left { first=1; save(){} }
    export class Right { second=1; save(){} }
  }
}
export namespace Decoy {
  export class Left { decoy=1; save(){} }
  export class Right { local=1; save(){} }
}`,
    'app.ts': `import * as M from './library.js'
import {Family as F} from './library.js'
export function positive(x:M.Family.Left|M.Family.Right){if(x instanceof M.Family.Left)x.save();else x.save()}
export function reverse(x:M.Family.Right|M.Family.Left){if(x instanceof M.Family.Left)x.save();else x.save()}
export function negative(x:M.Family.Left|M.Family.Right){if(!(x instanceof M.Family.Left))x.save();else x.save()}
export function early(x:M.Family.Left|M.Family.Right){if(x instanceof M.Family.Left)return; x.save()}
export function right(x:M.Family.Left|M.Family.Right){if(x instanceof M.Family.Right)return; x.save()}
export function exported(x:M.Family.Both){if(x instanceof M.Family.Left)x.save();else x.save()}
export function alias(x:F.Left|F.Right){if(x instanceof F.Left)x.save();else x.save()}
export function imported(x:F.Left|F.Right){if(x instanceof M.Family.Right)x.save();else x.save()}
export function changed(x:M.Family.Left|M.Family.Right,y:M.Family.Right){if(x instanceof M.Family.Left){x=y;x.save()}else x.save()}
export function combined(x:M.Family.Left|M.Family.Right|M.Left){if(!(x instanceof M.Family.Left) && !(x instanceof M.Family.Right))x.save()}
export function nested(x:M.Family.Inner.Left|M.Family.Inner.Right){if(x instanceof M.Family.Inner.Left)x.save();else x.save()}
export function nestedAlias(x:F.Inner.Left|F.Inner.Right){if(x instanceof F.Inner.Left)x.save();else x.save()}
export function short(x:M.Family.Left|M.Family.Right){if(x instanceof M.Family.Left && x.left)x.save()}
export function local(x:Family.Left|Family.Right){if(x instanceof Family.Left)x.save();else x.save()}
export function ordinary(x:M.Left|M.Right){if(x instanceof M.Left)x.save();else x.save()}
class Left { local=2; save(){} }
class Right { local=3; save(){} }
namespace Family {
  export class Left { a=1; save(){} }
  export class Right { b=1; save(){} }
}`,
    'order.ts': `export function early(x:A.Left|A.Right){if(x instanceof A.Left)x.save();else x.save()}
export function earlyNegative(x:A.Left|A.Right){if(x instanceof A.Left)return;x.save()}
export const closure=(x:A.Left|A.Right)=>{if(x instanceof A.Left)x.save();else x.save()}
export class Before { read(x:A.Left|A.Right){if(x instanceof A.Left)x.save();else x.save()} }
export namespace A {
  export class Left { left=1; save(){} }
  export class Right { right=1; save(){} }
  export type Both=Left|Right
}
export function late(x:A.Left|A.Right){if(x instanceof A.Left)x.save();else x.save()}
export function lateNegative(x:A.Left|A.Right){if(x instanceof A.Left)return;x.save()}
export function alias(x:A.Both){if(x instanceof A.Left)x.save();else x.save()}
export function copy(x:A.Left|A.Right){const saved=x; if(saved instanceof A.Left)saved.save();else saved.save()}
export function untyped(x:unknown){if(x instanceof A.Left)x.save()}
export function changed(x:A.Left|A.Right,y:A.Right){if(x instanceof A.Left){x=y;x.save()}else x.save()}
export function reassigned(x:A.Left|A.Right,y:A.Left){if(!(x instanceof A.Left)){x=y;x.save()}else x.save()}
export function created(x:A.Left|A.Right){if(x instanceof A.Left){x=new A.Right();x.save()}else x.save()}
class Left { unrelated=1; save(){} }
class Right { unrelated=1; save(){} }`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 48);
});

test('preserves source order for eager namespace checks and constructor shadows', async (t) => {
  const files = {
    'app.ts': `declare let value: A.Left|A.Right
if (value instanceof A.Left) value.save(); else value.save()
class Static {static{ if (value instanceof A.Left) value.save(); else value.save() }}
;(()=>{if (value instanceof A.Left) value.save(); else value.save()})()
export function shadow(x:A.Left|A.Right){if(x instanceof A.Left)x.save();else x.save();const A={ Left:C.Right }}
export function early(x:A.Left|A.Right){if(x instanceof A.Left)x.save();else x.save()}
namespace A {
 export class Left { left=1; save(){} }
 export class Right { right=1; save(){} }
}
namespace C { export class Right { right=1;save(){} }}
export function late(x:A.Left|A.Right){if(x instanceof A.Left)x.save();else x.save()}`,
  };
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-guard-order-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    ...files,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
  });
  compilerReport(repo, [
    'app.ts:2:23 TS2449',
    'app.ts:3:45 TS2729',
    'app.ts:3:57 TS2729',
    'app.ts:3:76 TS2729',
    'app.ts:4:30 TS2449',
    'app.ts:5:57 TS2448',
    'app.ts:5:57 TS2454',
  ]);
  await assertCachedCalls(
    files,
    [
      'File:app.ts -> Function:app.ts:fn@3:2',
      ...['early', 'late'].flatMap((name) =>
        ['Left', 'Right'].map(
          (owner) => 'Function:app.ts:' + name + ' -> Method:app.ts:A.' + owner + '.save#0',
        ),
      ),
    ],
    (result) => {
      t.assert.deepEqual(
        locatedCalls(result.graph, new Set(['save']))
          .map((site) => [site.start, site.target])
          .sort(),
        [
          ['12:62', 'app.ts#8:29'],
          ['12:76', 'app.ts#9:31'],
          ['6:63', 'app.ts#8:29'],
          ['6:77', 'app.ts#9:31'],
        ],
      );
    },
  );
});

test('keeps qualified instanceof open for custom and inherited symbol checks', async (t) => {
  const files = {
    'library.ts': `export namespace Family {
  export class Left { static [Symbol.hasInstance](x: unknown): boolean { return typeof x === 'object' }; left=1;save(){} }
  export class Right { right=1;save(){} }
  export class Child extends Left { override save(){} }
  export class Text { static '[Symbol.hasInstance]'(x:unknown):boolean {return false}; text=1;save(){} }
  export class Instance { [Symbol.hasInstance](x:unknown):boolean {return false}; independent=1; save(){} }
  export class Positive extends Left { static override [Symbol.hasInstance](v:unknown):v is Right {return v instanceof Right} override save(){} }
  export class Receiver extends Positive { override save(){} }
}`,
    'app.ts': `import * as M from './library.js'
export function custom(x:M.Family.Left|M.Family.Right){if(x instanceof M.Family.Left)x.save();else x.save()}
export function inherited(x:M.Family.Child|M.Family.Right){if(x instanceof M.Family.Child)x.save();else x.save()}
export function unknown(x:unknown){if(x instanceof M.Family.Left)x.save()}
export function direct(x:M.Family.Left|M.Family.Right){if(x instanceof M.Family.Right)x.save();else x.save()}
export function text(x:M.Family.Text|M.Family.Right){if(x instanceof M.Family.Text)x.save();else x.save()}
export function instance(x:M.Family.Instance|M.Family.Right){if(x instanceof M.Family.Instance)x.save();else x.save()}
export function declared(x:M.Family.Receiver|M.Family.Right){if(x instanceof M.Family.Receiver)x.save();else x.save()}`,
  };
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-guard-instance-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    ...files,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
  });
  const { CALLS, publishedCalls } = compilerReport(repo);
  t.assert.deepEqual(
    CALLS.sites.map((s) => s.target),
    [
      'library.ts#2:112',
      'library.ts#3:31',
      'library.ts#4:36',
      'library.ts#3:31',
      'library.ts#2:112',
      'library.ts#3:31',
      'library.ts#2:112',
      'library.ts#5:94',
      'library.ts#3:31',
      'library.ts#6:97',
      'library.ts#3:31',
      'library.ts#3:31',
      'library.ts#8:43',
    ],
  );
  // The compiler assumes a prototype check for a boolean signature. Its body can
  // accept unrelated values. Neither an instance method nor a string key overrides instanceof.
  const ordinary = CALLS.sites.flatMap((site, i) =>
    ['app.ts#5:7', 'app.ts#6:7', 'app.ts#7:7'].includes(publishedCalls[i].caller)
      ? [{ ...site, caller: publishedCalls[i].caller }]
      : [],
  );
  t.assert.equal(ordinary.length, 6);
  const declared = CALLS.sites.flatMap((site, i) =>
    publishedCalls[i].caller === 'app.ts#8:7'
      ? [{ ...site, caller: publishedCalls[i].caller }]
      : [],
  );
  t.assert.equal(declared.length, 2);
  await assertCachedCalls(
    files,
    [
      'Function:app.ts:direct -> Method:library.ts:Family.Right.save#0',
      'Function:app.ts:direct -> Method:library.ts:Family.Left.save#0',
      'Function:app.ts:text -> Method:library.ts:Family.Text.save#0',
      'Function:app.ts:text -> Method:library.ts:Family.Right.save#0',
      'Function:app.ts:instance -> Method:library.ts:Family.Instance.save#0',
      'Function:app.ts:instance -> Method:library.ts:Family.Right.save#0',
      'Function:app.ts:declared -> Method:library.ts:Family.Right.save#0',
      'Function:app.ts:declared -> Method:library.ts:Family.Receiver.save#0',
    ],
    (result) => {
      comparePublishedCalls(
        [...ordinary, ...declared],
        locatedCalls(result.graph, new Set(['save'])),
        [],
      );
    },
  );
});

test('resolves predicate targets through namespace imports and closed type aliases', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'models.ts': `export class Right { outer=1; save(){} }
export namespace Model {
 export class Right { right=1; save(){} }
 export class More extends Right { more=1; override save(){} }
}
export type Alias = Model.Right
export type Plain = Right
export class Other { other=1;save(){} }`,
    'match.ts': `import * as M from './models.js'
import type {Model as Holder, Alias, Plain} from './models.js'
class Right {local=1; save(){}}
export function direct(v:unknown):v is M.Model.Right{return v instanceof M.Model.Right}
export function alias(v:unknown):v is Holder.Right{return v instanceof M.Model.Right}
export function through(v:unknown):v is Alias{return v instanceof M.Model.Right}
export function root(v:unknown):v is Plain{return v instanceof M.Right}`,
    'app.ts': `import * as Match from './match.js'
import * as T from './models.js'
class Right {caller=1;save(){}}
export function direct(x:T.Other|T.Model.Right){if(Match.direct(x))x.save();else x.save()}
export function named(x:T.Other|T.Model.Right){if(Match.alias(x))x.save();else x.save()}
export function applied(x:T.Other|T.Model.Right){if(Match.through(x))x.save();else x.save()}
export function specific(x:T.Model.More|T.Other){if(Match.through(x))x.save();else x.save()}
export function root(x:T.Right|T.Model.Right){if(Match.root(x))x.save();else x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 15);
});

test('uses declared static hasInstance predicates through inheritance and namespace imports', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-guard-instance-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export namespace Family {
  export class Left {
    static [Symbol.hasInstance](v: unknown): v is Right { return v instanceof Right }
    left=1;save(){}
  }
  export class Right { right=1;save(){} }
  export class Child extends Left { override save(){} }
  export class Rim extends Right { stronger=1; override save(){} }
  export class Grand extends Child { override save(){} }
  export type Both = Right|Left;
}
export class Right { decoy=1;save(){} }
export type Selected = Family.Right
export class Named {
 static [Symbol.hasInstance](value:unknown):value is Selected {return value instanceof Family.Right}
 named=1;save(){}
}
export class Both {
 static '[Symbol.hasInstance]'(v:unknown):v is Right {return v instanceof Right}
 static [Symbol.hasInstance](v:unknown):v is Family.Right {return v instanceof Family.Right}
 other=1;save(){}
}`,
    'app.ts': `import * as M from './library.js'
export function custom(x:M.Family.Left|M.Family.Right){if(x instanceof M.Family.Left)x.save();else x.save()}
export function inherited(x:M.Family.Child|M.Family.Right){if(x instanceof M.Family.Child)x.save();else x.save()}
export function unknown(x:unknown){if(x instanceof M.Family.Left)x.save()}
export function direct(x:M.Family.Left|M.Family.Right){if(x instanceof M.Family.Right)x.save();else x.save()}
export function negated(x:M.Family.Right|M.Family.Left){if(!(x instanceof M.Family.Left))x.save();else x.save()}
export function early(x:M.Family.Left|M.Family.Right){if(x instanceof M.Family.Left)return x.save();return x.save()}
export function alias(x:M.Family.Both){if(x instanceof M.Family.Left)x.save();else x.save()}
export function deeper(x:M.Family.Grand|M.Family.Right){if(x instanceof M.Family.Grand)x.save();else x.save()}
export function specific(x:M.Family.Rim|M.Family.Left){if(x instanceof M.Family.Left)x.save();else x.save()}
export function nullable(x:M.Family.Left|M.Family.Right|null){if(x instanceof M.Family.Left)x.save();else x?.save()}
export function copied(x:M.Family.Left|M.Family.Right){const y=x;if(y instanceof M.Family.Left)y.save();else y.save()}
export function written(x:M.Family.Left|M.Family.Right,y:M.Family.Left){if(x instanceof M.Family.Left){x=y;x.save()}else x.save()}
class Right {local=1;save(){}}
export function aliasTarget(x:M.Named|M.Family.Right){if(x instanceof M.Named)x.save();else x.save()}
export function aliasUnknown(x:unknown){if(x instanceof M.Named)x.save()}
export function distinct(x:M.Both|M.Family.Right){if(x instanceof M.Both)x.save();else x.save()}`,
    'local.ts': `class Left {
 static [Symbol.hasInstance](value: unknown): value is Right {return value instanceof Right}
 left=1;save(){}
}
class Right {right=1;save(){}}
export function same(x:Left|Right){if(x instanceof Left)x.save();else x.save()}
export function reversed(x:Right|Left){if(!(x instanceof Left))x.save();else x.save()}
export function unknown(x:unknown){if(x instanceof Left)x.save()}
class Sibling {right=1;save(){}}
class Instance { [Symbol.hasInstance](v:unknown):v is Right {return v instanceof Right}; left=1; save(){} }
export function sibling(x:Sibling|Right){if(x instanceof Left)x.save();else x.save()}
export function instance(x:Instance|Right){if(x instanceof Instance)x.save();else x.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 37);
});

test('invalidates changed hasInstance predicates without losing ordinary static fields or construction', async (t) => {
  const files = {
    'app.ts': `class Right {right=1;save(){}}
class Base {
  static [Symbol.hasInstance](v:unknown):v is Right {return v instanceof Right}
  left=1;save(){}
}
class Direct extends Base { override save(){} }
class Wrapped extends Base { override save(){} }
class Assigned extends Base { override save(){} }
class Defined extends Base { override save(){} }
class Loose extends Base { override save(){} }
class Removed { static [Symbol.hasInstance](v:unknown):v is Right {return v instanceof Right}; gone=1;save(){} }
class Kept extends Base {static label=1; static read(){return 1}; override save(){} }
class Plain {static label=1;plain=1; save(){}}
function changed(v:unknown):boolean{return false}
export function direct(x:Direct|Right){Direct[Symbol.hasInstance]=changed as any;if(x instanceof Direct)x.save();else x.save()}
export function wrapped(x:Wrapped|Right){(Wrapped as any)[Symbol.hasInstance]=changed;if(x instanceof Wrapped)x.save();else x.save()}
export function assign(x:Assigned|Right){Object.assign(Assigned,{[Symbol.hasInstance]:changed});if(x instanceof Assigned)x.save();else x.save()}
export function define(x:Defined|Right){Object.defineProperty(Defined,Symbol.hasInstance,{value:changed});if(x instanceof Defined)x.save();else x.save()}
export function dynamic(x:Loose|Right,k:symbol){(Loose as any)[k]=changed;if(x instanceof Loose)x.save();else x.save()}
export function remove(x:Removed|Right){delete (Removed as any)[Symbol.hasInstance];if(x instanceof Removed)x.save();else x.save()}
export function field(x:Kept|Right){Kept.label=2;if(x instanceof Kept)x.save();else x.save()}
export function plain(x:Plain|Right){Plain.label=2;if(x instanceof Plain)x.save();else x.save()}
export function unaffected(){return Kept.read()}
export function construction(){return new Direct().save()}
class Alias extends Base { override save(){} }
class Text extends Base { static '[Symbol.hasInstance]'=1; override save(){} }
class Label extends Base { static label=1; override save(){} }
export function alias(x:Alias|Right){const receiver=Alias;receiver[Symbol.hasInstance]=changed as any;if(x instanceof Alias)x.save();else x.save()}
export function literal(x:Text|Right){Text['[Symbol.hasInstance]']=2;if(x instanceof Text)x.save();else x.save()}
export function label(x:Label|Right){Object.assign(Label,{label:2});if(x instanceof Label)x.save();else x.save()}
class Public extends Base { override save(){} }
class Parent extends Base { override save(){} }
class Child extends Parent { static override [Symbol.hasInstance](v:unknown):v is Right {return v instanceof Right}; override save(){} }
export function key(x:Public|Right){const k:typeof Symbol.hasInstance=Symbol.hasInstance;Public[k]=changed as any;if(x instanceof Public)x.save();else x.save()}
export function parent(x:Parent|Right){Parent[Symbol.hasInstance]=changed as any;if(x instanceof Parent)x.save();else x.save()}
export function child(x:Child|Right){if(x instanceof Child)x.save();else x.save()}`,
  };
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-replaced-instance-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    ...files,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
  });
  const { CALLS, publishedCalls } = compilerReport(repo);
  // TypeScript retains the declared predicate after these dynamic writes.
  // It cannot establish the implementation of the changed symbol at the call.
  t.assert.deepEqual(
    CALLS.sites.map((site) => site.target),
    [
      'app.ts#1:21',
      'app.ts#6:28',
      'app.ts#1:21',
      'app.ts#7:29',
      'app.ts#1:21',
      'app.ts#8:30',
      'app.ts#1:21',
      'app.ts#9:29',
      'app.ts#1:21',
      'app.ts#10:27',
      'app.ts#1:21',
      'app.ts#11:102',
      'app.ts#1:21',
      'app.ts#12:66',
      'app.ts#13:37',
      'app.ts#1:21',
      'app.ts#12:41',
      'app.ts#6:28',
      'app.ts#6:0',
      'app.ts#1:21',
      'app.ts#25:27',
      'app.ts#1:21',
      'app.ts#26:59',
      'app.ts#1:21',
      'app.ts#27:43',
      'app.ts#1:21',
      'app.ts#31:28',
      'app.ts#1:21',
      'app.ts#32:28',
      'app.ts#1:21',
      'app.ts#33:117',
    ],
  );
  const stable = new Set([
    'app.ts#21:7',
    'app.ts#22:7',
    'app.ts#23:7',
    'app.ts#24:7',
    'app.ts#29:7',
    'app.ts#30:7',
    'app.ts#36:7',
  ]);
  const methods = CALLS.sites.flatMap((site, i) =>
    publishedCalls[i].member && stable.has(publishedCalls[i].caller)
      ? [{ ...site, caller: publishedCalls[i].caller }]
      : [],
  );
  t.assert.equal(methods.length, 12);
  await assertCachedCalls(
    files,
    [
      ...[
        ['field', 'Kept'],
        ['plain', 'Plain'],
        ['literal', 'Text'],
        ['label', 'Label'],
        ['child', 'Child'],
      ].flatMap(([fn, owner]) =>
        ['Right', owner].map(
          (name) => 'Function:app.ts:' + fn + ' -> Method:app.ts:' + name + '.save#0',
        ),
      ),
      'Function:app.ts:unaffected -> Method:app.ts:Kept.read#0',
      'Function:app.ts:construction -> Class:app.ts:Direct',
      'Function:app.ts:construction -> Method:app.ts:Direct.save#0',
    ],
    (result) =>
      comparePublishedCalls(methods, locatedCalls(result.graph, new Set(['save', 'read'])), []),
  );
});

test('uses only written keys in class mutations with unresolved field types', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-declared-mutations-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Right { right=1; save(){} }
export class Gate {static [Symbol.hasInstance](v:unknown):v is Right{return v instanceof Right}; left=1;save(){}}
export class Assigned extends Gate {static read(){return 1};static keep(){return 2};override save(){}}
export class Defined extends Gate {static read(){return 1};static keep(){return 2};override save(){}}`,
    'app.ts': `import * as M from './library.js'
import {Defined as D} from './library.js'
function changed(){return 5}
export function assign(x:M.Assigned|M.Right){Object.assign(M.Assigned,{read:changed});if(x instanceof M.Assigned)x.save();else x.save();M.Assigned.keep()}
export function define(x:D|M.Right){const descriptor={value:changed};Object.defineProperties(D,{read:descriptor});if(x instanceof D)x.save();else x.save();D.keep()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 6);
});

test('preserves unrelated class methods after complete object mutations', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-static-writes-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Assigned {static label=1;static read(){return 1}; save(){}}
export class Defined {static label=1;static read(){return 1}; save(){}}
export class Local {static label=1;static read(){return 1}; save(){}}`,
    'app.ts': `import * as M from './library.js'
import {Local as C} from './library.js'
export function assign(){Object.assign(M.Assigned,{label:2});M.Assigned.read();return new M.Assigned().save()}
export function define(){Object.defineProperties(M.Defined,{label:{value:2}});M.Defined.read();return new M.Defined().save()}
export function local(){Object.assign(C,{label:2},{other:true});C.read();return new C().save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 9);
});

test('keeps namespace symbol writes on the exported constructor through replay', async (t) => {
  const files = {
    'library.ts': `export class Right { right=1; save(){} }
export class Gate {static [Symbol.hasInstance](v:unknown):v is Right{return v instanceof Right}; left=1; save(){}}
export class Wrapped extends Gate {override save(){}}
export class Assigned extends Gate {override save(){}}
export class Qualified extends Gate {override save(){}}
export class Kept extends Gate {override save(){}}
export class Child extends Assigned {static override [Symbol.hasInstance](v:unknown):v is Right{return v instanceof Right};override save(){}}
export class Text extends Gate {override save(){}}`,
    'decoy.ts': `import {Gate} from './library.js'
export class Assigned extends Gate {override save(){}}`,
    'app.ts': `import * as M from './library.js'
import * as D from './decoy.js'
import type * as T from './library.js'
function changed(v:unknown):boolean{return false}
export function wrapped(x:M.Wrapped|M.Right){(M.Wrapped as any)[Symbol.hasInstance]=changed;if(x instanceof M.Wrapped)x.save();else x.save()}
export function assigned(x:M.Assigned|M.Right){Object.assign(M.Assigned,{[Symbol.hasInstance]:changed});if(x instanceof M.Assigned)x.save();else x.save()}
export function qualified(x:M.Qualified|M.Right){const k:typeof Symbol.hasInstance=Symbol.hasInstance;M.Qualified[k]=changed as any;if(x instanceof M.Qualified)x.save();else x.save()}
export function shadow(M:{Kept:Record<symbol,unknown>}){(M.Kept as any)[Symbol.hasInstance]=changed}
export function kept(x:T.Kept|M.Right){if(x instanceof M.Kept)x.save();else x.save()}
export function child(x:M.Child|M.Right){if(x instanceof M.Child)x.save();else x.save()}
export function text(x:M.Text|M.Right){Object.defineProperty(M.Text,'[Symbol.hasInstance]',{value:changed});if(x instanceof M.Text)x.save();else x.save()}
export function decoy(x:D.Assigned|M.Right){if(x instanceof D.Assigned)x.save();else x.save()}`,
  };
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-symbol-writes-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    ...files,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
  });
  const { CALLS, publishedCalls } = compilerReport(repo);
  // The first three guards read a changed function. The compiler still
  // names the declared predicate, while callers cannot rely on its result.
  t.assert.deepEqual(
    CALLS.sites.map((s) => s.target),
    [
      'library.ts#3:35',
      'library.ts#4:36',
      'library.ts#5:37',
      'library.ts#6:32',
      'library.ts#7:123',
      'library.ts#8:32',
      'decoy.ts#2:36',
    ].flatMap((target) => ['library.ts#1:30', target]),
  );
  const stable = new Set(['app.ts#9:7', 'app.ts#10:7', 'app.ts#11:7', 'app.ts#12:7']);
  const methods = CALLS.sites.flatMap((site, i) =>
    stable.has(publishedCalls[i].caller) ? [{ ...site, caller: publishedCalls[i].caller }] : [],
  );
  t.assert.equal(methods.length, 8);
  const expected = [
    ['kept', 'library.ts:Kept'],
    ['child', 'library.ts:Child'],
    ['text', 'library.ts:Text'],
    ['decoy', 'decoy.ts:Assigned'],
  ].flatMap(([name, owner]) =>
    ['library.ts:Right', owner].map(
      (type) => 'Function:app.ts:' + name + ' -> Method:' + type + '.save#0',
    ),
  );
  await assertCachedCalls(files, expected, (result) =>
    comparePublishedCalls(methods, locatedCalls(result.graph, new Set(['save'])), []),
  );
  // TS1361. A type-only namespace cannot mutate the value exported as M.Kept.
  await assertCachedCalls(
    {
      ...files,
      'app.ts':
        files['app.ts'] +
        `
export function bad(){T.Kept[Symbol.hasInstance]=changed as any;(T.Kept as any)[Symbol.hasInstance]=changed;Object.assign(T.Kept,{[Symbol.hasInstance]:changed})}`,
    },
    expected,
  );
});

test('resolves nested namespace constructor results independently of the importing line', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-namespace-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  // The first new expression precedes the class's line number in library.ts.
  // The remaining uses follow it, with a same-named result class in each scope.
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Peer { peer=1; run(){} }
export class Active { active=1; run(){} }
export class Left { left=1; save():Peer {throw 0} }
export class Right { right=1; save():Active {throw 0} }
export class Box<T> { item!:T; save():Peer {throw 0} }
export namespace Family {
  export class Peer { peer2=1; run(){} }
  export class Active { active2=1; run(){} }
  export class Left { left2=1; save():Peer {throw 0} }
  export class Right { right2=1; save():Active {throw 0} }
}`,
    'app.ts': `import * as Models from './library.js'
class Peer { peerDecoy=1; run(){} }
class Active { activeDecoy=1; run(){} }
class Left { leftDecoy=1; save():Peer { throw 0 } }
class Right { rightDecoy=1; save():Active { throw 0 } }
export function assignedNested(x:Models.Family.Left|Models.Family.Right,y:Models.Family.Right){x=y;x.save().run()}
export function savedNested(x:Models.Family.Left|Models.Family.Right,y:Models.Family.Right){x=y;const s=x.save(); s.run()}
export function written(x:Models.Family.Left|Models.Family.Right){x=new Models.Family.Right();x.save().run()}
export function reversed(x:Models.Family.Right|Models.Family.Left){x=new Models.Family.Left();x.save().run()}
export function copy(x:Models.Family.Left|Models.Family.Right){x=new Models.Family.Right();const copy=x;copy.save().run()}
export function saved(x:Models.Family.Left|Models.Family.Right){x=new Models.Family.Right();const a=x.save();a.run()}
export function mixed(x:Models.Left|Models.Family.Right){x=new Models.Family.Right(); x.save().run()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 19);
});

for (const extension of ['ts', 'tsx'])
  test(
    'preserves the full type and terminal declaration of dotted assertions in .' + extension,
    async (t) => {
      const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-asserted-types-'));
      t.after(() => rmSync(repo, { recursive: true, force: true }));
      writeFixtureRepo(repo, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            target: 'ES2023',
            module: 'ESNext',
            strict: true,
            noEmit: true,
            types: [],
          },
        }),
        'model.ts': `export namespace Family {
  export class Right { save() {} }
  export class Left { act() {} }
}
export interface Shell { right: number }`,
        ['app.' + extension]: `import * as Models from './model.js'
class Right { save() {} }
class Left { act() {} }
export function cast(value:unknown){return value as Models.Family.Right}
export function match(value:Models.Family.Left){return value satisfies Models.Family.Left}
export function read(value:Models.Shell){return (value as Models.Shell).right}
export function grouped(value:Models.Family.Left){return (value satisfies Models.Family.Left)}
export function test(value:Models.Family.Left){return value satisfies Models . Family . Left}`,
      });
      const { counts } = await compareProject(repo, { workerPoolSize: 1 });
      t.assert.equal(counts.USES, 9);
    },
  );

test('checks qualified assertions against the assigned binding and its declaration scope', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-assigned-assertions-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'ESNext',
        strict: true,
        noEmit: true,
        types: [],
      },
    }),
    'library.ts': `export class Peer { peer=1; run(){} }
export class Active { active=1; run(){} }
export class Left { left=1; save():Peer {throw 0} }
export class Right { right=1; save():Active {throw 0} }
export class Box<T> { item!:T; save():Peer {throw 0} }
export namespace Family {
  export class Peer { peer2=1; run(){} }
  export class Active { active2=1; run(){} }
  export class Left { left2=1; save():Peer {throw 0} }
  export class Right { right2=1; save():Active {throw 0} }
}`,
    'app.ts': `import * as Models from './library.js'
class Peer { peerDecoy=1; run(){} }
class Active { activeDecoy=1; run(){} }
class Left { leftDecoy=1; save():Peer { throw 0 } }
class Right { rightDecoy=1; save():Active { throw 0 } }
export function single(x:Models.Left|Models.Right,y:Models.Right){x=y as Models.Right;x.save().run()}
export function reverse(x:Models.Left|Models.Right,y:Models.Left){x=(y as Models.Left);x.save().run()}
export function spaced(x:Models.Left|Models.Right,y:Models.Right){x=(y) as Models . Right;x.save().run()}
export function copy(x:Models.Left|Models.Right,y:Models.Right){x=y as Models.Right;const z=x;z.save().run()}
export function saved(x:Models.Left|Models.Right,y:Models.Right){x=y as Models.Right;const z=x.save();z.run()}
export function scoped(x:Models.Left|Models.Right,y:Models.Right){ {x=y as Models.Right;x.save().run()}}
export function alias(x:Models.Left|Models.Right,y:Models.Right){const a=y; x=a as Models.Right;x.save().run()}
export function inner(x:Models.Left|Models.Right,y:Models.Right){x=y as Models.Right;{class Right{};class Active{};x.save().run()}}
export function typed(x:Models.Family.Left|Models.Family.Right,y:Models.Family.Right){x=y as Models.Family.Right;x.save().run()}
export function ctor(x:Models.Left|Models.Right){const y=new Models.Right();x=y as Models.Right;x.save().run()}
export function direct(x:Models.Left|Models.Right){x=new Models.Right() as Models.Right;x.save().run()}
export function satisfies(x:Models.Left|Models.Right,y:Models.Right){x=y satisfies Models.Right;x.save().run()}
export function angle(x:Models.Left|Models.Right,y:Models.Right){x=<Models.Right>y;x.save().run()}
export function nonnullable(x:Models.Left|Models.Right,y:Models.Right|null){x=y!;x.save().run()}
export function optional(x:Models.Left|Models.Right,y:undefined|Models.Left|null){x=(y)!;x.save().run()}
export function nestedAngle(x:Models.Family.Left|Models.Family.Right,y:Models.Family.Left){x=<Models.Family.Left>y;x.save().run()}
export function nestedSatisfies(x:Models.Family.Left|Models.Family.Right,y:Models.Family.Right){x=y satisfies Models.Family.Right;x.save().run()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 36);
});

test('keeps erased and ambiguous assignment assertions out of the call graph', async () => {
  // A double cast can erase the actual receiver. A non-null assertion
  // cannot distinguish two remaining implementations.
  await assertCachedCalls(
    {
      'library.ts': `export class Peer { peer=1; run(){} }
export class Active { active=1; run(){} }
export class Left { left=1; save():Peer {throw 0} }
export class Right { right=1; save():Active {throw 0} }`,
      'app.ts': `import * as Models from './library.js'
class Peer { peerDecoy=1; run(){} }
class Active { activeDecoy=1; run(){} }
class Left { leftDecoy=1; save():Peer { throw 0 } }
class Right { rightDecoy=1; save():Active { throw 0 } }
export function assertAny(x:Models.Left|Models.Right,y:unknown){x=y as Models.Right;x.save().run()}
export function changed(x:Models.Left|Models.Right,y:Models.Left){x=y as unknown as Models.Right;x.save().run()}
export function shifting(x:Models.Left|Models.Right,y:Models.Right,z:Models.Left){y=z as unknown as Models.Right;x=y as Models.Right;x.save().run()}
export function uncertain(x:Models.Left|Models.Right,y:Models.Left|Models.Right|null){x=y!;x.save().run()}`,
    },
    [],
  );
});

test('keeps dynamic and shadowed constructors separate from imported receiver classes', async () => {
  // Neither write names one constructor. A shared call signature on the
  // union cannot identify an implementation on the caller's local decoys.
  await assertCachedCalls(
    {
      'library.ts': `export class Peer { peer=1; run(){} }
export class Active { active=1; run(){} }
export class Left { left=1; save():Peer {throw 0} }
export class Right { right=1; save():Active {throw 0} }`,
      'app.ts': `import * as Models from './library.js'
class Peer { peerDecoy=1; run(){} }
class Active { activeDecoy=1; run(){} }
class Left { leftDecoy=1; save():Peer { throw 0 } }
class Right { rightDecoy=1; save():Active { throw 0 } }
export function computed(x:Models.Left|Models.Right,k:'Left'|'Right'){x=new Models[k]();x.save().run()}
type UnknownCtor=typeof Models.Left|typeof Models.Right
export function shadow(x:Models.Left|Models.Right, Models:{Right:UnknownCtor}){x=new Models.Right();x.save().run()}`,
    },
    [],
  );
});

test('rechecks scalar and callable members after assigning a union receiver', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-reassigned-union-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'library.ts': `export class Arrow { marker = (n: number) => n; save() {} }
export class Scalar { marker = 1; save() {} }
export class Method { marker(n: number) { return n; } save() {} }
export class Getter { get marker() { return (n: number) => n; } save() {} }
export class Compatible { marker = 2; save() {} }
export class Other { other = 0; save() {} }`,
    'app.ts': `import { Arrow, Scalar, Method, Getter, Compatible, Other } from './library.js';
function scalar(v: unknown): v is Scalar { return v instanceof Scalar; }
export function direct(v: Scalar | Method | Other, m: Method) { v = m; v.save(); }
export function guarded(v: Scalar | Method | Other, m: Method) { if (scalar(v)) { v.save(); v = m; v.save(); } }
export function fresh(v: Scalar | Method | Other) { if (scalar(v)) { v = new Method(); v.save(); } }
export function getter(v: Scalar | Getter | Other, g: Getter) { if (scalar(v)) { v = g; v.save(); } }
export function reverse(v: Arrow | Scalar | Other, s: Scalar) { v = s; v.save(); }
export function conditional(v: Scalar | Method | Other, m: Method, flag: boolean) { if (flag) v = m; v.save(); }
export function overlap(v: Scalar | Compatible | Other, c: Compatible) { v = c; v.save(); }
export function shadow(v: Scalar | Method | Other, m: Method) { class Method { save() {} } v = m; v.save(); }`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 13);
});

test('retains readonly callable fields when narrowing otherwise equal predicates', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-readonly-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'library.ts': `export class Frozen {readonly marker=():number=>1;save(){}}
export class Typed {readonly marker:()=>number=()=>1;save(){}}
export class Method {marker():number{return 1}save(){}}
export class Field {marker=():number=>1;save(){}}
export class Mixed {static readonly marker=():number=>1;marker():number{return 1}save(){}}
export class Other {readonly other=0;save(){}}`,
    'app.ts': `import {Frozen,Typed,Method,Field,Mixed,Other} from './library';
declare function method(v:unknown):v is Method;
declare function field(v:unknown):v is Field;
declare function frozen(v:unknown):v is Frozen;
declare function mixed(v:unknown):v is Mixed;
export function value(v:Frozen|Field|Other){if(field(v))v.save();else v.save()}
export function signature(v:Typed|Method|Other){if(method(v))v.save();else v.save()}
export function reverse(v:Field|Frozen|Other){if(frozen(v))v.save();else v.save()}
export function both(v:Frozen|Mixed|Other){if(mixed(v))v.save();else v.save()}`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 12);
});

test('resolves scalar predicate results where the type is declared', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-method-alias-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'types.ts': `export type Count=number;`,
    'models.ts': `import type {Count as Size} from './types';
export type Count=number;
export class Nested { marker(): ((Count)) {return 1} save(){} }
export class Numeric { marker(): number {return 1} save(){} }
export class Other {readonly other=0; save(){}}
export class Imported {marker():Size{return 1}save(){}}
export class Local {marker():(number){return 1}save(){}}
export class Text {marker():string{return "1"}save(){}}`,
    'app.ts': `import {Nested,Numeric,Other,Imported,Text,Local} from './models';
type Count=string;
type Size=string;
declare function numeric(v:unknown):v is Numeric;
declare function size(v:unknown):v is Imported;
export function wrapped(v:Nested|Numeric|Other){if(numeric(v))v.save();else v.save()}
export function alias(v:Imported|Numeric|Other){if(numeric(v))v.save();else v.save()}
export function different(v:Text|Imported|Other){if(size(v))v.save();else v.save()}
export function keyword(v:Local|Numeric|Other){if(numeric(v))v.save();else v.save()}`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 12);
});

test('checks mutable and readonly array results at the declaring signature', async (t) => {
  const diagnostics = [
    'shadow.ts:11:55 TS2339',
    'shadow.ts:12:55 TS2339',
    'shadow.ts:13:55 TS2339',
    'shadow.ts:14:58 TS2339',
  ];
  for (const strictNullChecks of [true, false]) {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-arrays-'));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { strictNullChecks, types: [] } }),
      // An array alias can be the only declaration in its own file.
      'types.ts': 'export type Input = number[];',
      'read.ts': 'export type Frozen = ReadonlyArray<number>;',
      'app.ts': `import type {Input as Entries} from './types'; import type {Frozen} from './read';
type Input = string[];
class Values { marker(): number[] {return []} save(){} }
class Numbers { marker(): Entries {return []} save(){} }
class Read { marker(): readonly number[] {return []} save(){} }
class Named { marker(): Array<number> {return []} save(){} }
class Imported { marker(): Frozen {return []} save(){} }
class Words { marker(): Input {return []} save(){} }
class Scalar { marker(): number {return 1} save(){} }
class Nil { marker(): null {return null} save(){} }
class Broad { marker(): object {return {}} save(){} }
class Other { readonly other=0; save(){} }
declare function values(v:unknown):v is Values;
declare function read(v:unknown):v is Read;
declare function broad(v:unknown):v is Broad;
export function alias(v:Numbers|Values|Other){if(values(v))v.save();else v.save()}
export function mutable(v:Read|Values|Other){if(values(v))v.save();else v.save()}
export function immutable(v:Values|Read|Other){if(read(v))v.save();else v.save()}
export function named(v:Named|Values|Other){if(values(v))v.save();else v.save()}
export function imported(v:Imported|Read|Other){if(read(v))v.save();else v.save()}
export function different(v:Words|Values|Other){if(values(v))v.save();else v.save()}
export function scalar(v:Scalar|Values|Other){if(values(v))v.save();else v.save()}
export function nullable(v:Nil|Values|Other){if(values(v))v.save();else v.save()}
export function object(v:Values|Broad|Other){if(broad(v))v.save();else v.save()}`,
      // The compiler rejects save() on never in each negative branch.
      'shadow.ts': `type Array<T> = string;
type ReadonlyArray<T> = string;
type Alias = ReadonlyArray<number>;
type Select<T> = T extends number ? string : number[];
class Local { marker(): Array<number> {throw 1} save(){} }
class Hidden { marker(): Alias {throw 1} save(){} }
class Branch { marker(): number extends number ? string : number[] {throw 1} save(){} }
class Wrapped { marker(): Select<number> {throw 1} save(){} }
class Text { marker(): string {throw 1} save(){} }
declare function text(v:unknown):v is Text;
export function shadow(v:Text|Local) { if (!text(v)) v.save() }
export function named(v:Text|Hidden) { if (!text(v)) v.save() }
export function mixed(v:Text|Branch) { if (!text(v)) v.save() }
export function generic(v:Text|Wrapped) { if (!text(v)) v.save() }`,
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 }, diagnostics);
    t.assert.equal(counts.CALLS, 31);
  }
});

test('orders typed declarations through unbound script roots without publishing runtime imports', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-script-order-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = path.join(root, 'store'),
    repo = path.join(root, 'repo');
  const identity = await runtimeParseIdentity();
  writeFixtureRepo(repo, {
    'a.ts': 'export class A { save(){} }',
    'b.ts': 'export class B { save(){} }',
    'app.ts':
      "import {A} from './a'; import {B} from './b'; export function direct(v:B|A){v.save()}",
    'package.json': JSON.stringify({
      imports: { '#model': { import: './a.ts', require: './b.ts' } },
    }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        allowJs: true,
        checkJs: false,
        noEmit: true,
        target: 'ES2023',
        module: 'Preserve',
        moduleResolution: 'bundler',
        types: [],
      },
      files: ['entry.mjs', 'app.ts', 'a.ts', 'b.ts'],
    }),
  });
  const shadow = "function read(require){return require('./b')}";
  const nested =
    "/** @type {Array<import('./b').B>} */\nexport let items;\n/** @type {import('./a').A} */\nexport let item;";
  const cases = [
    [shadow, 'b'],
    [shadow, 'b'],
    [nested, 'b'],
    [nested, 'b'],
    [
      `/** @type {Array<import("#model", {with: {"resolution-mode":"import"}}).A>} */\nexport let items;`,
      'a',
    ],
    [
      `/** @type {Array<import("#model", {with: {"resolution-mode":"require"}}).B>} */\nexport let items;`,
      'b',
    ],
    ['/** @type {"import(\'./b\').B"} */\nexport let key;', 'a'],
    ['export const x=1;', 'a'],
    ["/** @typedef {import('./b').B} B */\nexport const x=1;", 'b'],
    ["/** @typedef {import('./a').A} A */\nimport './b';", 'b'],
    ["import './a';", 'a'],
    [shadow, 'b'],
  ] as const;
  for (const [i, [source, target]] of cases.entries()) {
    writeFixtureRepo(repo, { 'entry.mjs': source });
    const parseCache = await loadParseCache(storage, identity, storage);
    const result = await runPipelineFromRepo(repo, () => {}, { parseCache, workerPoolSize: 1 });
    const { CALLS, publishedCalls } = compilerReport(repo);
    const expected = CALLS.sites.flatMap((site, j) =>
      site.file === 'app.ts' ? [{ ...site, caller: publishedCalls[j].caller }] : [],
    );
    t.assert.deepEqual(
      expected.map((site) => site.target),
      [target + '.ts#1:17'],
    );
    comparePublishedCalls(expected, locatedCalls(result.graph, new Set(['save'])), []);
    t.assert.deepEqual(
      Array.from(result.graph.iterRelationshipsByType('IMPORTS')).filter(
        (edge) => edge.sourceId === 'File:entry.mjs',
      ),
      [],
    );
    const replay = i === 1 || i === 3;
    t.assert.equal(result.usedWorkerPool, !replay);
    if (i) t.assert.equal(result.parseCacheHitFileCount, replay ? 4 : 3);
    await saveParseCache(storage, parseCache);
  }
});

test('compares fixed tuple results by element order, length and mutability', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-tuples-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'types.ts': `export type Named = [head: number, tail: number];
export type Frozen = readonly [number, number];`,
    'app.ts': `import type {Named as Labels, Frozen} from './types';
type Named = [string, string];
type Maybe = [head: number, tail?: number];
class Pair { marker(): [number,number] {throw 1} save(){} }
class Labeled { marker(): Labels {throw 1} save(){} }
class Read { marker(): Frozen {throw 1} save(){} }
class One { marker(): [number] {throw 1} save(){} }
class Mixed { marker(): [number,string] {throw 1} save(){} }
class Reverse { marker(): [string,number] {throw 1} save(){} }
class Many { marker(): number[] {throw 1} save(){} }
class All { marker(): readonly number[] {throw 1} save(){} }
class Optional { marker(): Maybe {throw 1} save(){} }
class Spread { marker(): [number,...number[]] {throw 1} save(){} }
class Other { readonly other=0; save(){} }
declare function pair(v:unknown):v is Pair;
declare function read(v:unknown):v is Read;
declare function mixed(v:unknown):v is Mixed;
declare function many(v:unknown):v is Many;
declare function all(v:unknown):v is All;
declare function optional(v:unknown):v is Optional;
declare function spread(v:unknown):v is Spread;
export function alias(v:Labeled|Pair|Other){if(pair(v))v.save();else v.save()}
export function longer(v:One|Pair|Other){if(pair(v))v.save();else v.save()}
export function reverse(v:Reverse|Mixed|Other){if(mixed(v))v.save();else v.save()}
export function mutable(v:Read|Pair|Other){if(pair(v))v.save();else v.save()}
export function immutable(v:Pair|Read|Other){if(read(v))v.save();else v.save()}
export function tuple(v:Many|Pair|Other){if(pair(v))v.save();else v.save()}
export function array(v:Pair|Many|Other){if(many(v))v.save();else v.save()}
export function elements(v:Mixed|Many|Other){if(many(v))v.save();else v.save()}
export function frozen(v:Read|Many|Other){if(many(v))v.save();else v.save()}
export function view(v:Read|All|Other){if(all(v))v.save();else v.save()}
export function omitted(v:One|Optional){if(!optional(v))v.save()}
export function rest(v:Pair|Spread){if(!spread(v))v.save()}`,
  });
  // The shorter tuple matches the optional slot. A rest slot accepts the pair.
  const { counts } = await compareProject(repo, { workerPoolSize: 1 }, [
    'app.ts:32:58 TS2339',
    'app.ts:33:52 TS2339',
  ]);
  t.assert.equal(counts.CALLS, 32);
});

test('checks each primitive alternative and leaves conditional results opaque', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-alternatives-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'types.ts': 'export type Choice = string | number;',
    'app.ts': `import type {Choice as Input} from './types';
type Choice = number | boolean;
class Either { marker():number|string {throw 1} save(){} }
class Wide { marker():number|string|boolean {throw 1} save(){} }
class Alias { marker():Input {throw 1} save(){} }
class Reverse { marker():(string | number) {throw 1} save(){} }
class Values { marker():string[] {throw 1} save(){} }
class Opaque { marker():number extends never ? boolean : string|number {throw 1} save(){} }
class Other { readonly other=0; save(){} }
declare function choice(v:unknown):v is Either;
declare function wide(v:unknown):v is Wide;
export function alias(v:Alias|Either|Other){if(choice(v))v.save();else v.save()}
export function ordered(v:Reverse|Either|Other){if(choice(v))v.save();else v.save()}
export function accepts(v:Wide|Either|Other){if(wide(v))v.save();else v.save()}
export function rejects(v:Wide|Either|Other){if(choice(v))v.save();else v.save()}
export function arrays(v:Values|Either|Other){if(choice(v))v.save();else v.save()}
export function opaque(v:Opaque|Either){if(!choice(v))v.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 }, ['app.ts:17:56 TS2339']);
  t.assert.equal(counts.CALLS, 16);
});

test('compares primitive result unions in the consuming project, including cached files', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-unions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = path.join(root, 'store');
  const repo = path.join(root, 'repo');
  const identity = await runtimeParseIdentity();
  const source = `import {NumberValue, Maybe, First, Other, numeric, maybe, first} from '../types';
export function cast(v:Maybe|NumberValue|Other){if(numeric(v))v.save();else v.save()}
export function keep(v:NumberValue|Maybe|Other){if(maybe(v))v.save();else v.save()}
export function wider(v:Maybe|First|Other){if(first(v))v.save();else v.save()}
export function exact(v:NumberValue|First|Other){if(first(v))v.save();else v.save()}`;
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      files: [],
      references: [{ path: './one' }, { path: './two' }],
    }),
    'types.ts': `export class NumberValue { marker():number {return 1} save(){} }
export class Maybe { marker():number|null {return 1} save(){} }
export class First { marker():number|string {return 1} save(){} }
export class Other { readonly other=0; save(){} }
export declare function numeric(v:unknown):v is NumberValue;
export declare function maybe(v:unknown):v is Maybe;
export declare function first(v:unknown):v is First;`,
    'one/app.ts': source,
    'two/app.ts': source,
  });
  const config = (strictNullChecks: boolean) =>
    JSON.stringify({
      compilerOptions: { strictNullChecks, types: [], noEmit: true },
      files: ['app.ts'],
    });
  for (const [step, strict] of [true, false].entries()) {
    writeFixtureRepo(repo, {
      'one/tsconfig.json': config(strict),
      'two/tsconfig.json': config(!strict),
    });
    const parseCache = await loadParseCache(storage, identity, storage);
    const { counts, pipeline } = await compareProject(repo, { parseCache, workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 24);
    t.assert.equal(pipeline.usedWorkerPool, step === 0);
    if (step) t.assert.equal(pipeline.parseCacheHitFileCount, 3);
    await saveParseCache(storage, parseCache);
  }
});

test('requires the same predicate method in every program sharing a caller', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-shared-predicate-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const config = (entry: string, strictNullChecks: boolean) =>
    JSON.stringify({
      compilerOptions: { strictNullChecks, types: [], noEmit: true },
      files: ['../' + entry, '../app.ts'],
    });
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      files: [],
      references: [{ path: './strict' }, { path: './loose' }],
    }),
    'strict/tsconfig.json': config('forward.ts', true),
    'loose/tsconfig.json': config('reverse.ts', false),
    'forward.ts': "import './left'; import './right';",
    'reverse.ts': "import './right'; import './left';",
    'left.ts': 'export class Hit {marker():number {return 1}save(){}}',
    'right.ts': 'export class Hit {marker():number|null {return 1}save(){}}',
    'models.ts': `export class Fixed { marker():number {return 1} save(){} }
export class Maybe { marker():number|null {return 1} save(){} }
export class End {readonly other=0;save(){}}
export class Optional {marker():number|undefined {return 1}save(){}}
export class Last {marker():number {return 1}save(){}}`,
    'app.ts': `import {Hit as Left} from './left';
import {Hit as Right} from './right';
import {Maybe,Fixed,End,Optional,Last} from './models';
declare function fixed(v:unknown):v is Fixed;
declare function last(v:unknown):v is Last;
export function before(v:Maybe|Fixed|End){if(fixed(v)) v.save();else v.save()}
export function after(v:Optional|Last|End){if(last(v)) v.save();else v.save()}
declare function hit(v:unknown):v is Left;
export function side(v:Right|Left|End){if(hit(v)) v.save();else v.save()}`,
  });
  const calls = (project: string) => {
    const { CALLS, publishedCalls } = compilerReport(repo, [], false, {
      projects: [project + '/tsconfig.json'],
    });
    return CALLS.sites.flatMap((site, i) =>
      publishedCalls[i].member ? [{ ...site, caller: publishedCalls[i].caller }] : [],
    );
  };
  const strict = calls('strict'),
    loose = calls('loose');
  t.assert.deepEqual(
    strict.map((s) => s.target),
    [
      'models.ts#1:48',
      'models.ts#2:53',
      'models.ts#5:45',
      'models.ts#3:35',
      'left.ts#1:44',
      'right.ts#1:49',
    ],
  );
  t.assert.deepEqual(
    loose.map((s) => s.target),
    [
      'models.ts#1:48',
      'models.ts#3:35',
      'models.ts#4:59',
      'models.ts#3:35',
      'right.ts#1:49',
      'models.ts#3:35',
    ],
  );
  // Only the positive arm of before and the negative arm of after agree.
  const { graph } = await runPipelineFromRepo(repo, () => {}, { workerPoolSize: 1 });
  comparePublishedCalls([strict[0], strict[3]], locatedCalls(graph, new Set(['save'])), []);
});

test('checks script roots for aliases declared in another file, with and without guards', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-script-alias-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const storage = path.join(root, 'store');
  const identity = await runtimeParseIdentity();
  writeFixtureRepo(repo, {
    'a.ts': 'export class A { marker():number{return 1} save(){} }',
    'b.ts': 'export class B { marker():number{return 2} save(){} }',
    'types.ts': "import {A} from './a'; import {B} from './b'; export type Both = A|B;",
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        allowJs: true,
        checkJs: false,
        noEmit: true,
        target: 'ES2023',
        module: 'Preserve',
        types: [],
      },
      files: ['entry.js', 'app.ts', 'a.ts', 'b.ts', 'types.ts'],
    }),
  });
  const direct = `import {A} from './a';
import type {Both} from './types';
declare function yes(v:unknown):v is A;
export function run(v:Both){ if(yes(v))v.save() }`;
  const plain = `import {A} from './a';
import type {Both as Pair} from './types';
class B {save(){}}
export function plain(v:Pair){v.save()}`;
  const guarded =
    plain +
    `
declare function yes(v:unknown):v is A;
export function run(v:Pair){ if(yes(v))v.save() }`;
  for (const [entry, app, target, hits] of [
    ["import './b';", direct, 'b.ts#1:43', 0],
    ["import './b';", direct, 'b.ts#1:43', 5],
    ["import './a';", direct, 'a.ts#1:43', 4],
    ["import './b';", plain, 'b.ts#1:43', 3],
    ["import './b';", plain, 'b.ts#1:43', 5],
    ["import './a';", plain, 'a.ts#1:43', 4],
    ["import './b';", guarded, 'b.ts#1:43', 3],
    ["import './b';", guarded, 'b.ts#1:43', 5],
    ["import './a';", guarded, 'a.ts#1:43', 4],
  ] as const) {
    writeFixtureRepo(repo, { 'entry.js': entry, 'app.ts': app });
    const { CALLS, publishedCalls } = compilerReport(repo);
    const expected = CALLS.sites.flatMap((site, i) =>
      publishedCalls[i].member ? [{ ...site, caller: publishedCalls[i].caller }] : [],
    );
    t.assert.deepEqual(
      expected.map((s) => s.target),
      app === guarded ? [target, target] : [target],
    );
    const parseCache = await loadParseCache(storage, identity, storage);
    const result = await runPipelineFromRepo(repo, () => {}, { parseCache, workerPoolSize: 1 });
    comparePublishedCalls(expected, locatedCalls(result.graph, new Set(['save'])), []);
    t.assert.equal(result.parseCacheHitFileCount ?? 0, hits);
    await saveParseCache(storage, parseCache);
  }
});

test('validates tuple defaults against the named union before removing only undefined', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-union-default-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const files = {
    'lib.ts': `export class Box { save(){} }
export class Same { save(){} }
export type Nullable = Box | null;
export type Empty=Box|undefined;
export type Both=Box | Same | null;
export type Either=Box | Same | undefined;
export type Pair=Box|Same;
export type Maybe=Box|Same|null|undefined;
export type NullableSlot=Box|null|undefined;`,
    'app.ts': `import {Box, Same, type Nullable, type Empty, type Both, type Either, type Pair, type Maybe, type NullableSlot} from './lib.js'
class Wrong {save(id:string){}}
declare const no: Box|undefined
declare const nil: Box|null
export function defaultBad([x=new Wrong()]:[Either]){x.save()}
export function defaultGood([x=new Same()]:[Either]){x.save()}
export function defaultN([x=new Same()]:[Maybe]){x.save()}
export function defaultGuard([x=new Box()]:[NullableSlot]){if(x!==null)x.save()}
export function defaultPlain([x=new Wrong()]:[Pair]){x.save()}
export function defaultGuard2([x=new Box()]:[Maybe]){if(x!==null)x.save()}
export function defaultGuard3([x=no]:[Either]){x.save()}
export function other([x=nil]:[Nullable]){x.save()}
export function guarded(x:Maybe){if(x!==null&&x!==undefined)x.save()}
export function equals(x:Maybe){if(x!=null)x.save()}
export function partial(x:Maybe){if(x!==null)x.save()}
export function partial2(x:Maybe){if(x!==undefined)x.save()}
export function partial3(x:Maybe){if(x instanceof Box)x.save()}
export function duplicate(x:Box|Box|undefined){x?.save()}
export function adjacent(x:Maybe){if(!x)return; x.save()}
export function eqNull(x:Nullable){if(x!==undefined)x.save()}
export function opt(x:Maybe){x?.save()}
export function defBoth([x=new Box()]:[NullableSlot]){x.save()}`,
  };
  writeFixtureRepo(repo, {
    ...files,
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [], noEmit: true } }),
  });
  compilerReport(repo, [
    'app.ts:11:47 TS18048',
    'app.ts:12:42 TS18047',
    'app.ts:15:45 TS18048',
    'app.ts:16:51 TS18047',
    'app.ts:20:52 TS18047',
    'app.ts:22:54 TS18047',
    'app.ts:5:28 TS2322',
    'app.ts:7:49 TS18047',
    'app.ts:9:30 TS2322',
  ]);
  await assertCachedCalls(files, [
    ...['defaultBad', 'defaultPlain'].map(
      (name) => 'Function:app.ts:' + name + ' -> Class:app.ts:Wrong',
    ),
    ...['defaultGood', 'defaultN'].map(
      (name) => 'Function:app.ts:' + name + ' -> Class:lib.ts:Same',
    ),
    ...['defBoth', 'defaultGuard', 'defaultGuard2'].map(
      (name) => 'Function:app.ts:' + name + ' -> Class:lib.ts:Box',
    ),
    ...[
      'adjacent',
      'defaultGood',
      'defaultGuard',
      'defaultGuard2',
      'duplicate',
      'equals',
      'guarded',
      'opt',
      'partial3',
    ].map((name) => 'Function:app.ts:' + name + ' -> Method:lib.ts:Box.save#0'),
  ]);
});

test('keeps nullish alternatives when selecting a union owner across imported aliases and defaults', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-nullable-receiver-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const files = {
    'lib.ts': `export class Box { save(){} }
export class Same { save(){} }
export type Nullable = Box | null;
export type Empty=Box|undefined;
export type Both=Box | Same | null;
export type Either=Box | Same | undefined;
export type Pair=Box|Same;`,
    'app.ts': `import {Box, Same, type Nullable, type Empty, type Both, type Either, type Pair} from './lib.js'
class Box2 {save(){}}
export function plain(x:Nullable){x.save()}
export function ok(x:Nullable){x?.save()}
export function good(x:Nullable){if(x)x.save()}
export function guard(x:Nullable){if(x!==null)x.save()}
export function slot([x=new Box2()]:[Nullable]){x.save()}
export function opt([x=new Box2()]:[Nullable]){x?.save()}
export function undef([x=new Box2()]:[Empty]){x.save()}
export function wrong(x:Both){x.save()}
export function optTwo(x:Both){x?.save()}
export function two(x:Both){if(x)x.save()}
export function nil(x:Either){x.save()}
export function nilGood(x:Either){x?.save()}
export function tup([x=new Box2()]:[Both]){x.save()}
export function tupGood([x=new Box2()]:[Both]){x?.save()}
export function simple([x=new Box2()]:[Either]){x.save()}
export function names(x:Pair){x.save()}
export function regular(x:Box|Same|null){x.save()}
export function chain(x:Box|Same|null){x?.save()}`,
  };
  writeFixtureRepo(repo, files);
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: false, types: [], noEmit: true },
    }),
  });
  const loose = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(loose.counts.CALLS, 24);
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [], noEmit: true } }),
  });
  const diagnostics = [
    'app.ts:10:30 TS18047',
    'app.ts:13:30 TS18048',
    'app.ts:15:43 TS18047',
    'app.ts:19:41 TS18047',
    'app.ts:3:34 TS18047',
    'app.ts:7:48 TS18047',
  ];
  compilerReport(repo, diagnostics);
  // The checker can supply a signature even on an unsafe dereference.
  // Only the guarded reads and the defined defaults can call save here.
  await assertCachedCalls(files, [
    ...['slot', 'opt', 'undef', 'tup', 'tupGood', 'simple'].map(
      (name) => 'Function:app.ts:' + name + ' -> Class:app.ts:Box2',
    ),
    ...[
      'ok',
      'good',
      'guard',
      'opt',
      'undef',
      'optTwo',
      'two',
      'nilGood',
      'tupGood',
      'simple',
      'names',
      'chain',
    ].map((name) => 'Function:app.ts:' + name + ' -> Method:lib.ts:Box.save#0'),
  ]);
});

test('requires matching instance shapes before dispatching an unguarded union alias', async (t) => {
  await assertCachedCalls(
    {
      'app.ts': `class Left { save(){} key=1 }
class Right { save(){} key=2 }
class Extra { extra = 0; save(){} }
class Result { save(){return 1} key=1 }
class Hidden { private key = 1; save(){} }
type Pair=Right|Left;
type Different=Extra|Left;
type Divergent=Left|Result;
type Restricted=Hidden|Left;
export function direct(v:Left|Right){v.save()}
export function alias(v:Pair){v.save()}
export function shadow<Pair extends Right>(v:Pair){v.save()}
export function changed(v:Different,w:Extra){v=w;v.save()}
export function divergent(v:Divergent){v.save()}
export function hidden(v:Restricted,w:Hidden){v=w;v.save()}`,
    },
    [
      'Function:app.ts:direct -> Method:app.ts:Left.save#0',
      'Function:app.ts:alias -> Method:app.ts:Left.save#0',
      'Function:app.ts:shadow -> Method:app.ts:Right.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        t.assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map((s) => s.target),
          [
            'app.ts#1:13',
            'app.ts#1:13',
            'app.ts#2:14',
            'app.ts#3:25',
            'app.ts#1:13',
            'app.ts#5:32',
          ],
        );
    },
  );
});

test('orders equivalent cross-file method signatures using the current program', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-order-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const storage = path.join(root, 'store'),
    repo = path.join(root, 'repo');
  const identity = await runtimeParseIdentity();
  writeFixtureRepo(repo, {
    'a.ts': 'export class A {marker():number{return 1}save(){}}',
    'b.ts': 'export class B {marker():number{return 1}save(){}}',
    'app.ts':
      "import {A} from './a';\nimport {B} from './b';\nclass Other {readonly other=0;save(){}}\ndeclare function yes(v:unknown):v is A;\nexport function use(v:B|A|Other){if(yes(v))v.save();else v.save()}\nexport function direct(v:B|A){v.save()}",
    'loader.ts': "export function load(){return import('./a')}\nimport './b';",
  });
  const cases = [
    { files: ['a.ts', 'b.ts', 'loader.ts'], target: 'a.ts' },
    { files: ['b.ts', 'a.ts', 'loader.ts'], target: 'b.ts' },
    { files: ['loader.ts', 'a.ts', 'b.ts'], target: 'b.ts' },
    { files: ['loader.ts', 'a.ts', 'b.ts'], noResolve: true, target: 'a.ts' },
    { include: ['b.ts', '**/*.ts'], target: 'b.ts' },
    { include: ['**/*.ts'], target: 'a.ts' },
    { include: ['loader.ts', '**/*.ts'], target: 'b.ts' },
    { files: ['a.ts', 'b.ts', 'loader.ts'], target: 'a.ts' },
  ];
  for (const [i, { files, noResolve, include, target }] of cases.entries()) {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2023',
          module: 'ESNext',
          moduleResolution: 'bundler',
          types: [],
          noResolve,
        },
        files: files && [...files, 'app.ts'],
        include,
      }),
    });
    const parseCache = await loadParseCache(storage, identity, storage);
    const { counts, pipeline } = await compareProject(
      repo,
      { parseCache, workerPoolSize: 1 },
      [],
      ({ reference }) => {
        t.assert.deepEqual(
          reference.CALLS.sites.map((c) => c.target),
          ['app.ts#4:8', target + '#1:41', 'app.ts#3:30', target + '#1:41'],
        );
      },
    );
    t.assert.equal(counts.CALLS, 4);
    t.assert.equal(pipeline.usedWorkerPool, i === 0);
    if (i) t.assert.equal(pipeline.parseCacheHitFileCount, 4);
    await saveParseCache(storage, parseCache);
  }
});

test('keeps cross-file predicate aliases bound at their declaration', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-method-alias-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: 'ES2023',
        module: 'ESNext',
        moduleResolution: 'bundler',
        types: [],
      },
      files: ['types.ts', 'library.ts', 'app.ts'],
    }),
    'types.ts': `export type Count=number;
export class Nested { marker(): ((Count)) {return 1} save(){} }
export class Numeric { marker(): number {return 1} save(){} }
export class Other {readonly other=0; save(){}}`,
    'library.ts': `import type {Count as Size} from './types';
export class Imported {marker():Size{return 1}save(){}}`,
    'app.ts': `import {Nested,Numeric,Other} from './types';
import {Imported} from './library';
type Count=string;
type Size=string;
class Text {marker():Count{return "1"}save(){}}
class Local {marker():(number){return 1}save(){}}
declare function numeric(v:unknown):v is Numeric;
declare function size(v:unknown):v is Imported;
export function wrapped(v:Nested|Numeric|Other){if(numeric(v))v.save();else v.save()}
export function alias(v:Imported|Numeric|Other){if(numeric(v))v.save();else v.save()}
export function different(v:Text|Imported|Other){if(size(v))v.save();else v.save()}
export function keyword(v:Local|Numeric|Other){if(numeric(v))v.save();else v.save()}`,
  });
  const { counts } = await compareProject(repo);
  t.assert.equal(counts.CALLS, 12);
});

for (const [name, entry, target] of [
  ['inline template', "/** @template T @typedef {import('./a').A<T>} Alias */\nimport './b';", 'b'],
  [
    'static import tag',
    '/** @import {A} from \'./a\' with {"resolution-mode":"require"} */\nimport \'./b\';',
    'a',
  ],
  ['escaped loader', "function read(){return req\\u0075ire('./b')}", 'a'],
  ['explicit reference', '#!/usr/bin/node\n/// <reference path="./b.ts" />\nimport \'./a\';', 'b'],
  ['extensionless reference', '/// <reference path="./b" />\nimport \'./a\';', 'b'],
  ['literal loader', "function read(require){return require('./b')}", 'b'],
] as const) {
  test('selects the compiler method through a script root with ' + name, async (t) => {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-script-declarations-'));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    writeFixtureRepo(repo, {
      'entry.js': entry,
      'a.ts': 'export class A<T=unknown> { save(){} }',
      'b.ts': 'export class B { save(){} }',
      'app.ts':
        "import {A} from './a'; import {B} from './b'; export function direct(v:B|A){v.save()}",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          allowJs: true,
          checkJs: false,
          noEmit: true,
          target: 'ES2023',
          module: 'Preserve',
          types: [],
        },
        files: ['entry.js', 'app.ts', 'a.ts', 'b.ts'],
      }),
    });
    const { CALLS, publishedCalls } = compilerReport(repo);
    const expected = CALLS.sites.map((site, i) => ({ ...site, caller: publishedCalls[i].caller }));
    t.assert.deepEqual(
      expected.map((site) => site.target),
      [target === 'a' ? 'a.ts#1:28' : 'b.ts#1:17'],
    );
    const { graph } = await runPipelineFromRepo(repo, () => {}, { workerPoolSize: 1 });
    comparePublishedCalls(expected, locatedCalls(graph, new Set(['save'])), []);
  });
}
test('checks a generic method result against the selected return type without capturing an outer alias', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-result-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `type T = number;
class Concrete { marker(): T {return 1} save(){} }
class Factory { marker<T>(): T {throw 1} save(){} }
class Another { marker<U>(): U {throw 1} save(){} }
class Stop { marker(): never {throw 1} save(){} }
class Other { readonly other=0; save(){} }
declare function factory(v: unknown): v is Factory;
declare function number(v: unknown): v is Concrete;
export function concrete(v:Concrete|Factory|Other){ if(factory(v))v.save();else v.save() }
export function infer(v:Factory|Concrete|Other){ if(number(v))v.save();else v.save() }
export function same(v:Another|Factory|Other){ if(factory(v))v.save();else v.save() }
export function stops(v:Stop|Factory|Other){ if(factory(v))v.save();else v.save() }`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 12);
});

test('compares required, optional, generic and rest method inputs during predicate narrowing', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-input-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `class Empty { marker():number {return 0} save(){} }
class Generic { marker<T>(x:T):number {return 1} save(){} }
class Required { marker(x:number):number {return 2} save(){} }
class Textual { marker(x:string):number {return 3} save(){} }
class Maybe { marker(x?:number):number {return 4} save(){} }
class Rest { marker(...x:number[]):number {return 5} save(){} }
class Other { readonly other=0; save(){} }
declare function empty(v:unknown):v is Empty;
declare function generic(v:unknown):v is Generic;
declare function required(v:unknown):v is Required;
declare function maybe(v:unknown):v is Maybe;
declare function rest(v:unknown):v is Rest;
export function fewer(v:Empty|Generic|Other){if(generic(v))v.save();else v.save()}
export function more(v:Generic|Empty|Other){if(empty(v))v.save();else v.save()}
export function instantiate(v:Generic|Required|Other){if(required(v))v.save();else v.save()}
export function narrow(v:Required|Generic|Other){if(generic(v))v.save();else v.save()}
export function different(v:Textual|Required|Other){if(required(v))v.save();else v.save()}
export function optional(v:Maybe|Required|Other){if(required(v))v.save();else v.save()}
export function optionalPeer(v:Maybe|Empty|Other){if(empty(v))v.save();else v.save()}
export function optionalTarget(v:Required|Maybe|Other){if(maybe(v))v.save();else v.save()}
export function restPeer(v:Rest|Maybe|Other){if(maybe(v))v.save();else v.save()}
export function restTarget(v:Maybe|Rest|Other){if(rest(v))v.save();else v.save()}`,
  });
  for (const strictNullChecks of [true, false]) {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strictNullChecks, types: [], noEmit: true },
      }),
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 30);
  }
});

test('checks result specificity together with optional and rest inputs', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-method-specificity-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `class Rest { marker(...x:number[]):any {throw 1} save(){} }
class Required { marker(x:number):any {throw 1} save(){} }
class Optional { marker(x?:number):unknown {throw 1} save(){} }
class Stop { marker(x?:number):never {throw 1} save(){} }
class Empty { marker(x?:string):null {return null} save(){} }
class Factory { marker<T>():T {throw 1} save(){} }
class Wide { marker():unknown {throw 1} save(){} }
class Other { readonly other=0; save(){} }
declare function wide(v:unknown):v is Wide;
declare function optional(v:unknown):v is Optional;
declare function factory(v:unknown):v is Factory;
export function unbounded(v:Rest|Wide|Other){if(wide(v))v.save();else v.save()}
export function fixed(v:Required|Optional|Other){if(optional(v))v.save();else v.save()}
export function stopped(v:Stop|Factory|Other){if(factory(v))v.save();else v.save()}
export function cleared(v:Empty|Factory|Other){if(factory(v))v.save();else v.save()}`,
  });
  for (const strictNullChecks of [true, false]) {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strictNullChecks, types: [], noEmit: true },
      }),
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 12);
  }
});

test('distinguishes tuple rest slots from array inputs and open method parameters', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-parameter-shapes-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `class Fixed { marker(...x:[n:number]):number {return 1} save(){} }
class Blank { marker(...x:[]):number {return 1} save(){} }
class List { marker(x:number[]):number {return 1} save(){} }
class Broad { marker(x:unknown):number {return 1} save(){} }
class Universal { marker<T>(x:T):number {return 1} save(){} }
class Single { marker(x:number):number {return 1} save(){} }
class Other { readonly other=0; save(){} }
declare function accepts(v:unknown):v is Single;
declare function unconstrained(v:unknown):v is Universal;
declare function zero(v:unknown):v is Blank;
export function exact(v:Fixed|Single|Other){if(accepts(v))v.save();else v.save()}
export function shape(v:List|Single|Other){if(accepts(v))v.save();else v.save()}
export function wide(v:Broad|Single|Other){if(accepts(v))v.save();else v.save()}
export function unknown(v:Broad|Universal|Other){if(unconstrained(v))v.save();else v.save()}
export function empty(v:Single|Blank|Other){if(zero(v))v.save();else v.save()}
export function skip(v:Blank|Single|Other){if(accepts(v))v.save();else v.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 18);
});

test('checks every method parameter before narrowing a structural union', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-positions-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `class Pair { marker(n:number, s:string):number {return n} save(){} }
class Tuple { marker(...v:[n:number, s:string]):number {return 1} save(){} }
class Count { marker(n:number, m:number):number {return m} save(){} }
class Partial { marker(n:number, m?:number):number {return n} save(){} }
class Single { marker(n:number):number {return n} save(){} }
class Spread { marker(...values:number[]):number {return 1} save(){} }
class Other { readonly other=0; save(){} }
declare function pair(v:unknown):v is Pair;
declare function count(v:unknown):v is Count;
declare function partial(v:unknown):v is Partial;
declare function single(v:unknown):v is Single;
declare function spread(v:unknown):v is Spread;
export function exact(v:Tuple|Pair|Other){if(pair(v))v.save();else v.save()}
export function mismatch(v:Count|Pair|Other){if(pair(v))v.save();else v.save()}
export function optional(v:Partial|Count|Other){if(count(v))v.save();else v.save()}
export function shorter(v:Single|Partial|Other){if(partial(v))v.save();else v.save()}
export function longer(v:Partial|Single|Other){if(single(v))v.save();else v.save()}
export function tail(v:Pair|Spread|Other){if(spread(v))v.save();else v.save()}
export function same(v:Count|Spread|Other){if(spread(v))v.save();else v.save()}`,
  });
  for (const strictNullChecks of [true, false]) {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strictNullChecks, types: [], noEmit: true },
      }),
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 21);
  }
});

test('distinguishes optional any from required unknown inputs when narrowing method owners', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-arity-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `class Optional { marker(a?:any):number{return 1} save(){} }
class Default { marker(a:any=0):number{return 2} save(){} }
class Known { marker(a:unknown):number{return 3} save(){} }
class AnyInput { marker(a:any):number{return 4} save(){} }
class Maybe { marker(a?:unknown):number{return 5} save(){} }
class Tail { marker(a:unknown,b?:number):number{return 6} save(){} }
class Other { readonly other=0; save(){} }
declare function known(v:unknown):v is Known;
declare function anyInput(v:unknown):v is AnyInput;
declare function optional(v:unknown):v is Optional;
export function before(v:Optional|Known|Other){if(known(v))v.save();else v.save()}
export function defaulted(v:Default|Known|Other){if(known(v))v.save();else v.save()}
export function same(v:Maybe|Known|Other){if(known(v))v.save();else v.save()}
export function broad(v:Optional|AnyInput|Other){if(anyInput(v))v.save();else v.save()}
export function after(v:Tail|Optional|Other){if(optional(v))v.save();else v.save()}`,
  });
  for (const strictNullChecks of [true, false]) {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strictNullChecks, types: [], noEmit: true },
      }),
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 15);
  }
});

test('uses callable field visibility and optionality at the initializer when narrowing owners', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-field-owner-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [], noEmit: true } }),
    'app.ts': `class Public { marker=():number=>1; save(){} }
class Private { private marker=():number=>1; save(){} }
class Related { protected marker=():number=>1; save(){} }
class Hidden { private marker=(():number=>1); save(){} }
class Maybe { marker?=():number=>1; save(){} }
class Written { marker?:()=>number=()=>1; save(){} }
class Other { readonly other=0; save(){} }
declare function visible(v:unknown):v is Public;
declare function hidden(v:unknown):v is Private;
declare function maybe(v:unknown):v is Maybe;
export function own(v:Private|Public|Other){if(visible(v))v.save();else v.save()}
export function protectedKey(v:Related|Private|Other){if(hidden(v))v.save();else v.save()}
export function grouped(v:Hidden|Private|Other){if(hidden(v))v.save();else v.save()}
export function required(v:Maybe|Public|Other){if(visible(v))v.save();else v.save()}
export function optional(v:Public|Maybe|Other){if(maybe(v))v.save();else v.save()}
export function peer(v:Written|Maybe|Other){if(maybe(v))v.save();else v.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 18);
});
test('compares direct primitive returns of callable fields against methods without using opaque bodies', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-field-result-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [], noEmit: true } }),
    'app.ts': `class Peer { marker=()=>1; save(){} }
class Target { marker():number{return 1} save(){} }
class Named { marker=function read(){return (1)}; save(){} }
class Word { marker=()=>'s'; save(){} }
class Swapped { static marker=()=>'s'; marker=(()=>1); save(){} }
class Optional { marker?=()=>1; save(){} }
class Ascribed { marker=(()=>1) as ()=>unknown; save(){} }
class Other { readonly other=0; save(){} }
declare function match(v:unknown):v is Target;
export function peer(v:Peer|Target|Other){if(match(v))v.save();else v.save()}
export function named(v:Named|Target|Other){if(match(v))v.save();else v.save()}
export function word(v:Word|Target|Other){if(match(v))v.save();else v.save()}
export function sameName(v:Swapped|Target|Other){if(match(v))v.save();else v.save()}
export function optional(v:Optional|Target|Other){if(match(v))v.save();else v.save()}
export function ascribed(v:Ascribed|Target|Other){if(match(v))v.save();else v.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 18);
});

test('keeps nullable callable fields distinct from optional methods under each project policy', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-field-null-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'model.ts': `export class NullKey { marker:(()=>number)|null=()=>1; save(){} }
export class UndefKey { marker:(()=>number)|undefined=()=>1; save(){} }
export class Maybe { marker?:()=>number=()=>1; save(){} }
export class Both { marker?:(()=>number)|undefined=()=>1; save(){} }
export class Optional { marker?():number; save(){} }
export class Value { marker():number{return 1} save(){} }
export class Other { readonly other=0; save(){} }`,
    'app.ts': `import {NullKey,UndefKey,Maybe,Both,Optional,Value,Other} from './model.js'
declare function maybe(v:unknown):v is Maybe;
declare function definite(v:unknown):v is Value;
declare function nullable(v:unknown):v is NullKey;
declare function method(v:unknown):v is Optional;
export function required(v:NullKey|Value|Other){if(definite(v))v.save();else v.save()}
export function wider(v:Value|NullKey|Other){if(nullable(v))v.save();else v.save()}
export function opposite(v:UndefKey|NullKey|Other){if(nullable(v))v.save();else v.save()}
export function optional(v:UndefKey|Maybe|Other){if(maybe(v))v.save();else v.save()}
export function declared(v:Both|Maybe|Other){if(maybe(v))v.save();else v.save()}
export function signature(v:Both|Optional|Other){if(method(v))v.save();else v.save()}`,
  });
  for (const [strictNullChecks, exactOptionalPropertyTypes] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strictNullChecks, exactOptionalPropertyTypes, noEmit: true, types: [] },
      }),
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 18);
  }
});

test('compares a getter or field with a written zero-argument function type and the actual method', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-property-callable-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [], noEmit: true } }),
    'app.ts': `class Data { marker!:()=>number; save(){} }
class Accessor { get marker():()=>number{return ()=>1} save(){} }
class Maybe { marker?:()=>number; save(){} }
class Word { marker!:()=>string; save(){} }
class Different { marker!:string; save(){} }
class Method { marker():number{return 1} save(){} }
class Other { readonly other=0; save(){} }
declare function own(v:unknown):v is Method;
declare function viaGetter(v:unknown):v is Accessor;
export function field(v:Data|Method|Other){if(own(v))v.save();else v.save()}
export function getter(v:Accessor|Method|Other){if(own(v))v.save();else v.save()}
export function writable(v:Method|Accessor|Other){if(viaGetter(v))v.save();else v.save()}
export function optional(v:Maybe|Method|Other){if(own(v))v.save();else v.save()}
export function text(v:Word|Method|Other){if(own(v))v.save();else v.save()}
export function scalar(v:Different|Accessor|Other){if(viaGetter(v))v.save();else v.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 18);
});

test('keeps the readonly distinction when a rest parameter accepts an empty call', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-rest-field-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [], noEmit: true } }),
    'app.ts': `class Spread { marker(...n:number[]):number{return 1} save(){} }
class Fixed { readonly marker=()=>1; save(){} }
class Mutable { marker=()=>1; save(){} }
class Other { readonly other=0; save(){} }
declare function fixed(v:unknown):v is Fixed;
declare function mutable(v:unknown):v is Mutable;
export function readonlyField(v:Spread|Fixed|Other){if(fixed(v))v.save();else v.save()}
export function writableField(v:Spread|Mutable|Other){if(mutable(v))v.save();else v.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 6);
});

test('matches literal results by primitive kind and value in predicate calls', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-result-literal-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2022', types: [], noEmit: true },
    }),
    'app.ts': `class One { marker():1{return 1} save(){} }
class Asserted { marker(){return 0x1 as const} save(){} }
class Big { marker=()=>1n as const; save(){} }
class Text { marker():'1'{return '1'} save(){} }
class NumberKey { marker():number{return 1} save(){} }
class Pair { marker():1|2{return 1} save(){} }
class Quoted { marker(): "a|b" {return 'a|b'} save(){} }
class Delimited { marker=()=>'a|b' as const; save(){} }
class Other { readonly other=0; save(){} }
declare function one(v:unknown):v is One;
declare function pair(v:unknown):v is Pair;
declare function numberKey(v:unknown):v is NumberKey;
declare function quoted(v:unknown):v is Quoted;
export function numeric(v:One|Asserted|Other){if(one(v))v.save();else v.save()}
export function bigint(v:One|Big|Other){if(one(v))v.save();else v.save()}
export function text(v:One|Text|Other){if(one(v))v.save();else v.save()}
export function widened(v:One|NumberKey|Other){if(numberKey(v))v.save();else v.save()}
export function narrowed(v:One|NumberKey|Other){if(one(v))v.save();else v.save()}
export function alternatives(v:Asserted|Pair|Other){if(pair(v))v.save();else v.save()}
export function delimiter(v:Quoted|Delimited|Other){if(quoted(v))v.save();else v.save()}`,
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(counts.CALLS, 21);
});

test('compares inferred null and undefined returns under the consuming project options', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-null-result-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'models.ts': `export class Nil { marker(){return null} save(){} }
export class Empty { marker=()=>undefined; save(){} }
export class Explicit { marker():null{return null} save(){} }
export class Missing { marker():undefined{return undefined} save(){} }
export class Other { readonly other=0; save(){} }`,
    'app.ts': `import {Nil,Empty,Explicit,Missing,Other} from './models.js'
declare function explicit(v:unknown):v is Explicit;
declare function absent(v:unknown):v is Missing;
declare function nil(v:unknown):v is Nil;
export function written(v:Nil|Explicit|Other){if(explicit(v))v.save();else v.save()}
export function arrow(v:Empty|Missing|Other){if(absent(v))v.save();else v.save()}
export function separate(v:Empty|Nil|Other){if(nil(v))v.save();else v.save()}`,
  });
  for (const strict of [true, false]) {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict, types: [], noEmit: true },
      }),
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 9);
  }
  // In a strict program which only disables null checking, both methods
  // infer an implicit any. Check those diagnostics and every call site.
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strict: true, strictNullChecks: false, types: [], noEmit: true },
    }),
  });
  const { counts } = await compareProject(repo, { workerPoolSize: 1 }, [
    'models.ts:1:19 TS7010',
    'models.ts:2:28 TS7011',
  ]);
  t.assert.equal(counts.CALLS, 9);
});

test('drops nullish alternatives before comparing a readonly getter with a writable method', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-result-policy-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `class Accessor { get marker():()=>1{return ()=>1} save(){} }
class Maybe { marker():1|undefined{return 1} save(){} }
class Other { readonly other=0; save(){} }
declare function maybe(v:unknown):v is Maybe;
export function pick(v:Accessor|Maybe|Other){if(maybe(v))v.save();else v.save()}`,
  });
  for (const strict of [false, true]) {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict, types: [], noEmit: true } }),
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 3);
  }
});

test('keeps undefined in a defaulted slot before a required parameter when narrowing methods', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-default-position-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'app.ts': `class Before { marker(n:number=0, s:string):number{return n} save(){} }
class Written { marker(n:undefined|number, s:string):number{return 1} save(){} }
class Required { marker(n:number, s:string):number{return n} save(){} }
class Last { marker(n:number, s:string=''):number{return n} save(){} }
class Short { marker(n:number):number{return n} save(){} }
class Alt { marker(n:boolean|string, s:string):number{return 1} save(){} }
class Wide { marker(n:number|string, s:string):number{return 1} save(){} }
class Other { readonly other=0; save(){} }
declare function before(v:unknown):v is Before;
declare function short(v:unknown):v is Short;
declare function wide(v:unknown):v is Wide;
export function exact(v:Written|Before|Other){if(before(v))v.save();else v.save()}
export function required(v:Required|Before|Other){if(before(v))v.save();else v.save()}
export function optional(v:Last|Before|Other){if(before(v))v.save();else v.save()}
export function different(v:Before|Short|Other){if(short(v))v.save();else v.save()}
export function overlap(v:Alt|Wide|Other){if(wide(v))v.save();else v.save()}
export function subset(v:Required|Wide|Other){if(wide(v))v.save();else v.save()}`,
  });
  for (const strictNullChecks of [true, false]) {
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strictNullChecks, types: [], noEmit: true },
      }),
    });
    const { counts } = await compareProject(repo, { workerPoolSize: 1 });
    t.assert.equal(counts.CALLS, 18);
  }
});

test('orders aliased methods only when each written parameter agrees', async (t) => {
  await assertCachedCalls(
    {
      'app.ts': `class A { save(x:number, s?:string):number{return 1} }
class B { save(x:number, s?:string):number{return 2} }
class Broader { save(x:number, s?:unknown):number{return 3} }
class Shorter { save(x:number):number{return 4} }
class Required { save(x:number, s:string):number{return 5} }
type Both = B|A;
type Wider = A|Broader;
type Different = Shorter|B;
type Exact = Required|B;
export function direct(v:Both){v.save(1)}
export function written(v:Both, b:B){v=b;v.save(1,'a')}
export function changed(v:Wider, b:Broader){v=b;v.save(1)}
export function count(v:Different, b:B){v=b;v.save(1)}
export function optional(v:Exact, b:B){v=b;v.save(1,'a')}`,
    },
    [
      'Function:app.ts:direct -> Method:app.ts:A.save#2',
      'Function:app.ts:written -> Method:app.ts:A.save#2',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        t.assert.deepEqual(
          compilerReport(repoPath).CALLS.sites.map((s) => s.target),
          ['app.ts#1:10', 'app.ts#1:10', 'app.ts#1:10', 'app.ts#2:10', 'app.ts#5:17'],
        );
    },
  );
});

test('follows renamed barrel types when a script root determines method order', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-script-barrel-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFixtureRepo(repo, {
    'a.ts': 'export class A { save(){} }',
    'b.ts': 'export class B { save(){} }',
    'types.ts': "import {A} from './a'; import {B} from './b'; export type Both = A|B;",
    'mid.ts': "export type { Both as Either } from './types';",
    'barrel.ts': "export type { Either as Choice } from './mid';",
    'app.ts': `import type {Choice as Pair} from './barrel';
import {A} from './a';
class B { save(){} }
declare function yes(v:unknown):v is A;
export function plain(v:Pair){v.save()}
export function guarded(v:Pair){if(yes(v))v.save()}`,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'Preserve',
        types: [],
        allowJs: true,
        noEmit: true,
        strict: true,
      },
      files: ['entry.js', 'app.ts', 'a.ts', 'b.ts', 'types.ts', 'mid.ts', 'barrel.ts'],
    }),
  });
  for (const target of ['b', 'a']) {
    writeFixtureRepo(repo, { 'entry.js': "import './" + target + "';" });
    const { CALLS, publishedCalls } = compilerReport(repo);
    const expected = CALLS.sites.flatMap((site, i) =>
      publishedCalls[i].member ? [{ ...site, caller: publishedCalls[i].caller }] : [],
    );
    t.assert.deepEqual(
      expected.map((s) => s.target),
      [target + '.ts#1:17', target + '.ts#1:17'],
    );
    const { graph } = await runPipelineFromRepo(repo, () => {}, { workerPoolSize: 1 });
    comparePublishedCalls(expected, locatedCalls(graph, new Set(['save'])), []);
  }
});

for (const [ext, tag] of [
  ['ts', ''],
  ['js', '@param'],
  ['js', '@arg'],
  ['js', '@argument'],
]) {
  test(`checks receiver presence after a predicate can rebind a captured parameter (${ext} ${tag || 'typed'})`, async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-predicate-closure-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = 'app.' + ext;
    const typed = ext === 'ts';
    const cases = [
      ['stale', 'x = undefined', 'if (x && predicate(x)) x.run()'],
      ['early', 'x = undefined', 'if (!x) return; if (predicate(x)) x.run()'],
      ['negative', 'x = undefined', 'if (!x || !predicate(x)) return; x.run()'],
      ['post', 'x = undefined', 'if (predicate(x) && x) x.run()'],
      ['checked', 'x = undefined', 'if (!predicate(x) || !x) return; x.run()'],
      ['stable', '', 'if (x && predicate(x)) x.run()'],
      ['shadow', 'x = undefined', 'if (x && predicate(x)) x.run()'],
      ['inactive', '', 'if (x && predicate(x)) x.run()'],
      ['later', '', 'if (x && predicate(x)) x.run(); x = undefined'],
      ['present', '', 'if (x) x.run()'],
      ['chain', '', 'x?.run()'],
      ['arrow', 'x = undefined', 'if (x && predicate(x)) x.run()'],
      ['optional', 'x = undefined', 'if (x && predicate(x)) x?.run()'],
    ];
    const source = cases.map(([name, write, branch]) => {
      const doc = typed ? '' : `/** ${tag} {Item | undefined} x */\n`;
      const arg = (name === 'shadow' ? 'x' : 'arg') + (typed ? ': unknown' : '');
      const fn = name === 'arrow' ? `const predicate = (${arg}) =>` : `function predicate(${arg})`;
      return `${doc}export function ${name}(${typed ? 'x: Item | undefined' : 'x'}) {
        ${name === 'inactive' ? 'function reset(){ x = undefined }' : ''}
        ${fn} { ${write}; return true }
        ${branch}
      }`;
    });
    const fixture = await createFileResultsFixture(
      root,
      {
        [file]: ['class Item { run(){} } class Other { run(){} }', ...source].join('\n'),
        'tsconfig.json': JSON.stringify({
          compilerOptions: { strict: true, allowJs: true, checkJs: true, types: [] },
        }),
      },
      bundledParseWorker,
    );
    for (const mode of ['cold', 'reuse'] as const) {
      const run = await fixture.run(mode);
      if (mode === 'reuse') t.assert.equal(run.parseCacheHitFileCount, 1);
      const calls = [...run.graph.iterRelationshipsByType('CALLS')].filter(({ targetId }) =>
        targetId.startsWith('Method:'),
      );
      t.assert.deepEqual(
        calls
          .map(({ sourceId, targetId }) => [sourceId, targetId])
          .sort(([left], [right]) => left.localeCompare(right)),
        [
          'chain',
          'checked',
          'inactive',
          'later',
          'optional',
          'post',
          'present',
          'shadow',
          'stable',
        ].map((name) => [`Function:${file}:${name}`, `Method:${file}:Item.run#0`]),
      );
    }
  });
}

test('requires independent null checks after negative predicates and instanceof guards', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-negative-guards-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const files = {
    'types.ts': `export class Apple { a=0; save(){} }
export class Banana { b=0; save(){} }
export type Orchard=Apple|Banana|null|undefined;
export type Tree=Apple|Banana|null;
export type Either=Banana|Apple;`,
    'app.ts': `import {Apple,Banana,type Orchard,type Tree,type Either} from './types.js';
declare function apple(v:unknown): v is Apple;
export function neg(v:Orchard) { if(!(v instanceof Apple)) v.save(); }
export function safe(v:Orchard) { if(!(v instanceof Apple)) v?.save(); }
export function pos(v:Orchard) { if(v instanceof Banana) v.save(); }
export function bad(v:Orchard) { if(!apple(v)) v.save(); }
export function opt(v:Orchard) { if(!apple(v)) v?.save(); }
export function good(v:Orchard) { if(apple(v)) v.save(); }
export function negPlain(v:Apple|Banana|null) { if(!apple(v)) v.save(); }
export function optPlain(v:Apple|Banana|null) { if(!apple(v)) v?.save(); }
export function skip(v:Orchard) { if(v && !apple(v)) v.save(); }
export function double(v:Tree) { if(!v)return; if(!(v instanceof Apple)) v.save(); }
export function both(v:Orchard) { if(apple(v)) v.save(); else if(v!=null)v.save(); }
export function alternate(v:Orchard) { if(!apple(v)) {if(!v)return;v.save();} }
export function nA(v:Either){if(!apple(v))v.save()}
export function yes(v:Orchard){if(!v)return; if(!apple(v)) v.save()}
export function no(v:Orchard){if(apple(v))return; v.save()}
export function and(v:Orchard){if(!(v instanceof Apple) && v) v.save()}
export function reverse(v:Orchard){if(!apple(v) && v!=null)v.save()}
export function andExists(v:Orchard){if(v!=null && !(v instanceof Apple)) v.save()}
export function why(v:Orchard){if(v!==null && !(v instanceof Apple)) v.save()}
export function skip2(v:Orchard){if(!v || apple(v))return; v.save()}
export function either(v:Orchard){if(!v || v instanceof Apple)return; v.save()}
export function skip3(v:Orchard){if(v == null || apple(v))return; v.save()}
export function uns(v:Tree){ if(v!==undefined && !apple(v))v.save() }
export function nullArg(v:Orchard){if(v && !apple(v=null))v.save()}
export function wrong(v:Orchard){if(!apple(v) || v)v.save()}
export function falsified(v:Orchard){if(!v)return;v=null;if(!apple(v))v.save()}
export function guard(v:Tree){if(v!==null && !apple(v))v.save()}
export function nested(v:Tree){if(v!==null){if(!apple(v))v.save()}}
export function outer(v:Orchard){if(v && !apple(v)){ if(!v)return;v.save()}}
export function optional(v?:Apple|Banana){if (!(v instanceof Apple))v.save()}
export function optionalSafe(v?:Apple|Banana){if (!(v instanceof Apple))v?.save()}
export function maybe(v?:Either){if(!apple(v))v.save()}
export function maybeSafe(v?:Either){if(!apple(v))v?.save()}`,
  };
  writeFixtureRepo(repo, {
    ...files,
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] } }),
  });
  compilerReport(repo, [
    'app.ts:17:50 TS18049',
    'app.ts:21:69 TS18048',
    'app.ts:25:59 TS18047',
    'app.ts:26:58 TS18047',
    'app.ts:27:51 TS18049',
    'app.ts:28:70 TS18047',
    'app.ts:32:68 TS18048',
    'app.ts:34:46 TS18048',
    'app.ts:3:59 TS18049',
    'app.ts:6:47 TS18049',
    'app.ts:9:62 TS18047',
  ]);
  await assertCachedCalls(files, [
    ...[
      'bad',
      'opt',
      'good',
      'negPlain',
      'optPlain',
      'skip',
      'both',
      'alternate',
      'nA',
      'yes',
      'no',
      'reverse',
      'skip2',
      'skip3',
      'uns',
      'nullArg',
      'wrong',
      'falsified',
      'guard',
      'nested',
      'outer',
      'maybe',
      'maybeSafe',
    ].map((name) => 'Function:app.ts:' + name + ' -> Function:app.ts:apple'),
    ...['good', 'both'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:types.ts:Apple.save#0',
    ),
    ...[
      'safe',
      'pos',
      'opt',
      'optPlain',
      'skip',
      'double',
      'both',
      'alternate',
      'nA',
      'yes',
      'and',
      'reverse',
      'andExists',
      'skip2',
      'either',
      'skip3',
      'guard',
      'nested',
      'outer',
      'optionalSafe',
      'maybeSafe',
    ].map((name) => 'Function:app.ts:' + name + ' -> Method:types.ts:Banana.save#0'),
  ]);
  writeFixtureRepo(repo, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { strictNullChecks: false, types: [], noEmit: true },
    }),
    'app.ts': `import {Apple,Banana,type Orchard,type Either} from './types.js';
declare function apple(v:unknown): v is Apple;
export function direct(v: Apple|Banana|null){if(!apple(v)) v.save()}
export function alias(v:Orchard){if(!(v instanceof Apple)) v.save()}
export function opt(v?:Either){if(!apple(v)) v.save()}
export function maybe(v?:Apple|Banana){if(!(v instanceof Apple)) v.save()}`,
  });
  const loose = await compareProject(repo, { workerPoolSize: 1 });
  t.assert.equal(loose.counts.CALLS, 6);
});

test('combines null checks on a saved field at its local binding and call across modules', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-saved-field-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const files = {
    'models.ts': `class Target {read(){return 1}}
export interface Row {maybe?:Target|null;nullable:Target|null;plain?:Target;normal:Target}`,
    'app.ts': `import type {Row} from './models.js'
class Target {read(){return false}}
export function selected(x:Row){
  if(x.maybe!==null){
    const a=x.maybe
    if(a!==undefined) a.read()
    return a.read()
  }
}
export function reverse(x:Row){if(x.maybe!==undefined){const alias=x.maybe;if(alias!==null) alias.read()}}
export function plain(x:Row){if(x.maybe){const a=x.maybe;return a.read()}}
export function stale(x:Row,y:Row){if(x.maybe){const a=y.maybe;return a.read()}}
export function safe(x:Row){const a=x.maybe;return a?.read()}`,
  };
  writeFixtureRepo(repo, {
    ...files,
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, types: [], noEmit: true } }),
  });
  compilerReport(repo, ['app.ts:12:70 TS18049', 'app.ts:7:11 TS18048']);
  await assertCachedCalls(
    files,
    ['selected', 'reverse', 'plain', 'safe'].map(
      (name) => 'Function:app.ts:' + name + ' -> Method:models.ts:Target.read#0',
    ),
    (result) => {
      t.assert.deepEqual(
        locatedCalls(result.graph, new Set(['read']))
          .map((site) => site.start)
          .sort(),
        ['6:22', '10:92', '11:64', '13:51'].sort(),
      );
    },
  );
});
