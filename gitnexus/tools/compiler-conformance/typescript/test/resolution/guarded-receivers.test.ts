import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadParseCache, saveParseCache } from '../../../../../dist/storage/parse-cache.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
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
