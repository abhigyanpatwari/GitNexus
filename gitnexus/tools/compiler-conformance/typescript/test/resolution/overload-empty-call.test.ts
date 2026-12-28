import assert from 'node:assert/strict';
import { compareProject } from '../../check.mjs';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { describe, it, useFixture } from '../../../support/fixtures.js';

it('selects a zero-argument signature without admitting the optional implementation', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class Empty { start() {} }
export class Single { start() {} }
export class Factory {
  pick(): Empty;
  pick(x: number): Single;
  pick(x?: number) { return x === undefined ? new Empty() : new Single(); }
  static choose(x?: string): Empty;
  static choose(x?: number): Single;
  static choose(x?: number | string) { return typeof x === 'number' ? new Single() : new Empty(); }
  only(x: number): Single;
  only(x: string): Single;
  only(x?: number | string) { return new Single(); }
  tuple(...args: [x: number]): Single;
  tuple(): Empty;
  tuple(...args: number[]) { return args.length ? new Single() : new Empty(); }
}`,
      'use.ts': `import { Factory as Imported } from './api.js';
class Factory { static choose() {} }
export function invoke(f: Imported) {
  const empty = f.pick();
  empty.start();
  const single = f.pick(1);
  single.start();
  const optional = Imported.choose();
  optional.start();
  const tuple = f.tuple();
  tuple.start();
}
export function invalid(f: Imported) { f.only(); }`,
    },
    [
      'Method:api.ts:Factory.pick#1 -> Class:api.ts:Empty',
      'Method:api.ts:Factory.pick#1 -> Class:api.ts:Single',
      'Method:api.ts:Factory.choose#1 -> Class:api.ts:Empty',
      'Method:api.ts:Factory.choose#1 -> Class:api.ts:Single',
      'Method:api.ts:Factory.only#1 -> Class:api.ts:Single',
      'Method:api.ts:Factory.tuple -> Class:api.ts:Single',
      'Method:api.ts:Factory.tuple -> Class:api.ts:Empty',
      'Function:use.ts:invoke -> Method:api.ts:Factory.pick#0',
      'Function:use.ts:invoke -> Method:api.ts:Factory.pick#1',
      'Function:use.ts:invoke -> Method:api.ts:Factory.choose#1',
      'Function:use.ts:invoke -> Method:api.ts:Factory.tuple#0',
      'Function:use.ts:invoke -> Method:api.ts:Empty.start#0',
      'Function:use.ts:invoke -> Method:api.ts:Empty.start#0',
      'Function:use.ts:invoke -> Method:api.ts:Empty.start#0',
      'Function:use.ts:invoke -> Method:api.ts:Single.start#0',
    ],
  );
});

describe('zero-argument overload constraints', () => {
  const result = useFixture('ts-empty-overload-constraints', {
    'app.ts': `class Left { run() {} }
class Right { run() {} }
class Receiver {
  pick(this: Receiver & { special: true }): Left;
  pick(this: Receiver): Right;
  pick() { return new Right(); }
}
class Generic {
  pick(): Left;
  pick<T>(): Right;
  pick() { return new Right(); }
}
export function invoke(a: Receiver, b: Generic) {
  const first = a.pick();
  const second = b.pick<number>();
  first.run();
  second.run();
}`,
  });
  it('does not infer the first return type from argument count alone', () => {
    const targets = [...result().graph.iterRelationshipsByType('CALLS')]
      .filter((edge) => edge.sourceId === 'Function:app.ts:invoke')
      .map((edge) => edge.targetId);
    assert.ok(!targets.includes('Method:app.ts:Left.run#0'));
  });
});

it('filters method overloads by explicit type arguments before matching values', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Left { run() {} }
class Right { run() {} }
class Bank {
  pick(x: number): Left;
  pick<T>(x: unknown): Right;
  pick(x: unknown): Left | Right { throw x; }
}
function direct(b: Bank) { b.pick<string>(5).run(); }
function saved(b: Bank) { const result = b.pick<string>(5); result.run(); }
function numeric(b: Bank) { b.pick(5).run(); }
function text(b: Bank) { b.pick('x').run(); }
function invalid(b: Bank) { b.pick<string, number>(5).run(); }`,
    },
    [
      'Function:app.ts:direct -> Method:app.ts:Bank.pick#1',
      'Function:app.ts:direct -> Method:app.ts:Right.run#0',
      'Function:app.ts:saved -> Method:app.ts:Bank.pick#1',
      'Function:app.ts:saved -> Method:app.ts:Right.run#0',
      'Function:app.ts:numeric -> Method:app.ts:Bank.pick#1',
      'Function:app.ts:numeric -> Method:app.ts:Left.run#0',
      'Function:app.ts:text -> Method:app.ts:Bank.pick#1',
      'Function:app.ts:text -> Method:app.ts:Right.run#0',
    ],
  );
});

const constrainedMethods = `export class Base { read() { return 1; } }
export class Sub extends Base { read() { return 2; } }
export class Plain {
  pick<T extends Base = Sub>(): T;
  pick(value: number): Base;
  pick(value?: number): Base { throw 0; }
}
export class Generic<Q = Base> {
  pick<T extends Base = Sub>(): T;
  pick(value: number): Base;
  pick(value?: number): Base { throw 0; }
}
export class Child extends Generic<Sub> {}`;
const localTypes = `import { Base as Parent, Plain, Generic, Child } from './lib.js';
import * as api from './lib.js';
class Base { read() { return 'wrong'; } }
class Sub { read() { return 'wrong'; } }
class Other extends Parent { read() { return 3; } }`;

it('keeps explicit class arguments in the caller scope and defaults in the overload scope on replay', async () => {
  const pair = (caller: string, pick: string, read: string) => [
    'Function:app.ts:' + caller + ' -> Method:lib.ts:' + pick,
    'Function:app.ts:' + caller + ' -> Method:' + read + '.read#0',
  ];
  await assertCachedCalls(
    {
      'lib.ts': constrainedMethods,
      'app.ts': `${localTypes}
type Alias = Other;
export function first(x: Plain) { return x.pick().read(); }
export function second(x: Generic) { return x.pick<Other>().read(); }
export function copied(x: Plain) { const y = x; return y.pick<Alias>().read(); }
export function saved(x: Child) { const y = x.pick<Other>(); return y.read(); }
export function qualified(x: Generic) { return x.pick<api.Sub>().read(); }
export function numeric(x: Plain) { return x.pick(1).read(); }
export function stored() { const x = new Generic(); const y = x.pick<Other>(); return y.read(); }`,
    },
    [
      ...pair('first', 'Plain.pick#0', 'lib.ts:Sub'),
      ...pair('second', 'Generic.pick#0', 'app.ts:Other'),
      ...pair('copied', 'Plain.pick#0', 'app.ts:Other'),
      ...pair('saved', 'Generic.pick#0', 'app.ts:Other'),
      ...pair('qualified', 'Generic.pick#0', 'lib.ts:Sub'),
      ...pair('numeric', 'Plain.pick#1', 'lib.ts:Base'),
      'Function:app.ts:stored -> Class:lib.ts:Generic',
      ...pair('stored', 'Generic.pick#0', 'app.ts:Other'),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) assert.equal(compilerReport(repoPath).CALLS.sites.length, 15);
    },
  );
});

describe('competing class constraints on zero-argument methods', () => {
  const result = useFixture('ts-empty-class-overloads', {
    'lib.ts': `export class Base { read() { return 1; } }
export class Text { read() { return 'text'; } }
export class Mixed {
  pick<T extends Base>(): Base;
  pick<T extends Text>(): Text;
  pick(): Text | Base { throw 0; }
}
export class Generic {
  pick<T extends Base>(): T;
  pick<T extends Text>(): T;
  pick(): Text | Base { throw 0; }
}
export class Catch {
  pick<T extends Base>(): Base;
  pick<T>(): Text;
  pick(): Text | Base { throw 0; }
}`,
    'app.ts': `import { Base, Text, Mixed, Generic, Catch } from './lib.js';
export function mixedBase(x: Mixed) { return x.pick<Base>().read(); }
export function mixedText(x: Mixed) { return x.pick<Text>().read(); }
export function genericBase(x: Generic) { return x.pick<Base>().read(); }
export function genericText(x: Generic) { return x.pick<Text>().read(); }
export function bounded(x: Catch) { return x.pick<Base>().read(); }
export function fallback(x: Catch) { return x.pick<Text>().read(); }
export function savedBase(x: Generic) { const y = x.pick<Base>(); return y.read(); }
export function savedText(x: Generic) { const y = x.pick<Text>(); return y.read(); }`,
  });
  it('chooses the compiler declaration for each overload and returned member', async () => {
    const { counts } = await compareProject(result().repoPath);
    assert.equal(counts.CALLS, 16);
    assert.equal(counts.USES, 31);
  });
});

describe('overload constraints inherited from a specialized class', () => {
  const result = useFixture('ts-empty-specialized-overloads', {
    'lib.ts': `export class Base { read() { return 1; } }
export class Narrow { extra() { return true; } read() { return 2; } }
export class Other { read() { return 'other'; } }
export class Table<Base> {
  pick<T extends Base>(): Base;
  pick<T>(): Other;
  pick(): Base | Other { throw 0; }
}
export class Child extends Table<Narrow> {}`,
    'app.ts': `import { Base, Narrow, Table, Child } from './lib.js';
export function first(x: Table<Narrow>) { return x.pick<Narrow>().read(); }
export function fallback(x: Table<Narrow>) { return x.pick<Base>().read(); }
export function saved(x: Table<Narrow>) { const item = x.pick<Base>(); return item.read(); }
export function copied(x: Table<Narrow>) { const y = x; return y.pick<Narrow>().read(); }
export function inherited(x: Child) { return x.pick<Narrow>().read(); }
export function inheritedFallback(x: Child) { return x.pick<Base>().read(); }`,
  });
  it('uses the receiver type argument before an unrelated same-named class or fallback', async () => {
    const { counts } = await compareProject(result().repoPath);
    assert.equal(counts.CALLS, 12);
  });
});

describe('invalid and opaque explicit type arguments', () => {
  const result = useFixture('ts-empty-rejected-class-overloads', {
    'lib.ts': constrainedMethods,
    'app.ts': `${localTypes}
export function wrong(x: Plain) { return x.pick<Base>().read(); }
export function invalid(x: Generic) { return x.pick<Other>(1).read(); }
export function arity(x: Generic) { return x.pick<Other, Parent>().read(); }
export function unknown(x: Generic) { return x.pick<any>().read(); }
export function complex(x: Child) { return x.pick<Other & Parent>().read(); }
export function opaque(x: Plain) { return x.pick<string>().read(); }
export function missing(x: Plain) { return x.pick<api.Missing>().read(); }
export function saved(x: Generic) { const y = x.pick<Base>(); return y.read(); }
export function copied(x: Generic) { const y = x; return y.pick<Base>().read(); }`,
  });
  it('rejects invalid arguments and never substitutes the bound or default for opaque types', () => {
    const { repoPath, graph } = result();
    compilerReport(repoPath, [
      'app.ts:6:48 TS2344',
      'app.ts:7:59 TS2554',
      'app.ts:8:50 TS2558',
      'app.ts:11:49 TS2344',
      'app.ts:11:59 TS2339',
      'app.ts:12:54 TS2694',
      'app.ts:13:53 TS2344',
      'app.ts:14:64 TS2344',
    ]);
    for (const edge of graph.iterRelationshipsByType('CALLS')) {
      // Only these two type arguments are valid. Neither selects the bound or default.
      assert.ok(
        edge.sourceId === 'Function:app.ts:unknown' || edge.sourceId === 'Function:app.ts:complex',
        edge.sourceId,
      );
      assert.ok(
        edge.targetId === 'Method:lib.ts:Generic.pick#0' ||
          (edge.sourceId === 'Function:app.ts:complex' &&
            edge.targetId === 'Method:app.ts:Other.read#0'),
        edge.targetId,
      );
    }
  });
});

it('selects zero-argument overloads for any and never without binding keyword imports on replay', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `${constrainedMethods}
export class Text { read() { return 'text'; } }
export class Scalar {
  pick<T extends string>(): Text;
  pick<T extends Base>(): Base;
  pick(): Text | Base { throw 0; }
}`,
      'app.ts': `import { Base as any, Plain, Generic, Child, Scalar } from './lib.js';
export function anyDirect(x:Plain) { return x.pick<any>().read(); }
export function anySaved(x:Generic) { const item = x.pick<any>(); return item.read(); }
export function anyCopied(x:Child) { const receiver = x; return receiver.pick<any>().read(); }
export function scalar(x: Scalar) { return x.pick<any>().read(); }`,
      'another.ts': `import { Base as never, Plain, Generic, Child, Scalar } from './lib.js';
export function noDirect(x:Plain) { return x.pick<never>(); }
export function noSaved(x:Generic) { const item = x.pick<never>(); return item; }
export function noCopied(x:Child) { const receiver = x; return receiver.pick<never>(); }
export function scalar(x: Scalar) { return x.pick<never>().read(); }`,
    },
    [
      'Function:app.ts:anyDirect -> Method:lib.ts:Plain.pick#0',
      'Function:app.ts:anySaved -> Method:lib.ts:Generic.pick#0',
      'Function:app.ts:anyCopied -> Method:lib.ts:Generic.pick#0',
      'Function:app.ts:scalar -> Method:lib.ts:Scalar.pick#0',
      'Function:app.ts:scalar -> Method:lib.ts:Text.read#0',
      'Function:another.ts:noDirect -> Method:lib.ts:Plain.pick#0',
      'Function:another.ts:noSaved -> Method:lib.ts:Generic.pick#0',
      'Function:another.ts:noCopied -> Method:lib.ts:Generic.pick#0',
      'Function:another.ts:scalar -> Method:lib.ts:Scalar.pick#0',
      'Function:another.ts:scalar -> Method:lib.ts:Text.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) assert.equal(compilerReport(repoPath).CALLS.sites.length, 10);
    },
  );
});

it('keeps intrinsic type arguments separate from same-named imports on replay', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Base {
  read() { return 1; }
  toUpperCase() { return 'bad'; }
  toFixed() { return 'bad'; }
  valueOf() { return false; }
  toString() { return 'bad'; }
}
export class Select {
  pick<T>(): T;
  pick(x: number): Base;
  pick(x?: number): unknown { throw 0; }
}
export class Bound {
  pick<T extends Base>(): T;
  pick(x: number): Base;
  pick(x?: number): Base { throw 0; }
}
export class Scalar {
  pick<T extends string>(): T;
  pick(x: number): Base;
  pick(x?: number): unknown { throw 0; }
}`,
      'app.ts': `import { Base as string, Base as number, Base as boolean, Base as object, Base as symbol, Base as unknown, Select, Scalar } from './lib.js';
export function text(x: Select) { return x.pick<string>().toUpperCase(); }
export function scalar(x: Scalar) { const item = x.pick<string>(); return item.toUpperCase(); }
export function numeric(x: Select) { const item = x.pick<number>(); return item.toFixed(); }
export function flag(x: Select) { return x.pick<boolean>().valueOf(); }
export function objectValue(x: Select) { return x.pick<object>().toString(); }
export function token(x: Select) { return x.pick<symbol>().toString(); }
export function actualValue() { return new string().read(); }
export function bound<T extends string>(x: T) { return x.toUpperCase(); }
export function anyArg(x: Select) { const item = x.pick<any>(); return item.read(); }
export function narrowed(x: unknown) { if (x instanceof string) return x.read(); return 0; }`,
      'bad.ts': `import { Base as string, Base as number, Base as boolean, Base as object, Base as unknown, Bound } from './lib.js';
export function text(x: Bound) { return x.pick<string>(); }
export function numberType(x: Bound) { return x.pick<number>(); }
export function flag(x: Bound) { return x.pick<boolean>(); }
export function objectType(x: Bound) { return x.pick<object>(); }
export function opaque(x: Bound) { return x.pick<unknown>(); }`,
    },
    [
      'Function:app.ts:text -> Method:lib.ts:Select.pick#0',
      'Function:app.ts:scalar -> Method:lib.ts:Scalar.pick#0',
      'Function:app.ts:numeric -> Method:lib.ts:Select.pick#0',
      'Function:app.ts:flag -> Method:lib.ts:Select.pick#0',
      'Function:app.ts:objectValue -> Method:lib.ts:Select.pick#0',
      'Function:app.ts:token -> Method:lib.ts:Select.pick#0',
      'Function:app.ts:anyArg -> Method:lib.ts:Select.pick#0',
      'Function:app.ts:actualValue -> Class:lib.ts:Base',
      'Function:app.ts:actualValue -> Method:lib.ts:Base.read#0',
      'Function:app.ts:narrowed -> Method:lib.ts:Base.read#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool)
        compilerReport(repoPath, [
          'bad.ts:2:47 TS2344',
          'bad.ts:3:53 TS2344',
          'bad.ts:4:47 TS2344',
          'bad.ts:5:53 TS2344',
          'bad.ts:6:49 TS2344',
        ]);
    },
  );
});

describe('bigint type and value names', () => {
  const source = `import { Base as bigint, Select } from './lib.js';
import * as api from './lib.js';
export type Scalar = bigint;
export type Qualified = api.bigint;
export function builtin(value: bigint) { return value.toString(); }
export function classType(value: api.bigint) { return value.read(); }
export function named(x: Select) { return x.pick<bigint>().toString(); }
export function qualified(x: Select) { return x.pick<api.bigint>().read(); }
export function value() { return new bigint().read(); }`;
  const result = useFixture('ts-bigint-type-keyword', {
    'lib.ts': `export class Base { read() { return 2; } toString() { return 'bad'; } }
export { Base as bigint };
export class Select {
  pick<T>(): T;
  pick(x:number):Base;
  pick(x?:number):unknown { throw 0; }
}`,
    'app.ts': source,
    'view.tsx': source,
  });
  it('binds qualified bigint types and bigint constructors while excluding the bare type in TS and TSX', async () => {
    const { counts } = await compareProject(result().repoPath);
    assert.equal(counts.CALLS, 12);
    assert.equal(counts.USES, 11);
  });
});

it('checks fixed, optional and repeated slots in tuple rest overloads', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class First { save() {} }
export class Next { save() {} }
export function from(...args: [kind: 'first', id: number]): First;
export function from(...args: [kind: 'next', id: string, ...tail: boolean[]]): Next;
export function from(...args: unknown[]): First | Next { throw args; }
export class Site {
  dispatch(...args: [kind: 'first', id?: number]): First;
  dispatch(...args: [kind: 'next', id: string, ...tail: boolean[]]): Next;
  dispatch(...args: unknown[]): First | Next { throw args; }
}`,
      'app.ts': `import { from, Site } from './api.js';
function one() { from('first', 1).save(); }
function more() { from('next', 'x', true).save(); }
function missing() { from('first').save(); }
function mismatch() { from('next', 'x', 42).save(); }
function empty(s: Site) { s.dispatch('first').save(); }
function explicit(s: Site) { s.dispatch('first', undefined).save(); }
function many(s: Site) { s.dispatch('next', 'x', true, false).save(); }
function invalid(s: Site) { s.dispatch('first', 'x').save(); }`,
    },
    [
      'Function:app.ts:one -> Function:api.ts:from',
      'Function:app.ts:one -> Method:api.ts:First.save#0',
      'Function:app.ts:more -> Function:api.ts:from',
      'Function:app.ts:more -> Method:api.ts:Next.save#0',
      'Function:app.ts:empty -> Method:api.ts:Site.dispatch',
      'Function:app.ts:empty -> Method:api.ts:First.save#0',
      'Function:app.ts:explicit -> Method:api.ts:Site.dispatch',
      'Function:app.ts:explicit -> Method:api.ts:First.save#0',
      'Function:app.ts:many -> Method:api.ts:Site.dispatch',
      'Function:app.ts:many -> Method:api.ts:Next.save#0',
    ],
  );
});

it('anchors the required suffix after a variable tuple prefix', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class First { save() {} }
class Next { save() {} }
class Site {
  dispatch(...args: [...prefix: string[], last: number]): First;
  dispatch(...args: [name: string]): Next;
  dispatch(...args: unknown[]): First | Next { throw args; }
}
function only(s: Site) { s.dispatch(1).save(); }
function many(s: Site) { s.dispatch('a', 'b', 1).save(); }
function text(s: Site) { s.dispatch('a').save(); }
function missing(s: Site) { s.dispatch().save(); }
function invalid(s: Site) { s.dispatch(1, 2).save(); }`,
    },
    [
      'Function:app.ts:only -> Method:app.ts:Site.dispatch',
      'Function:app.ts:only -> Method:app.ts:First.save#0',
      'Function:app.ts:many -> Method:app.ts:Site.dispatch',
      'Function:app.ts:many -> Method:app.ts:First.save#0',
      'Function:app.ts:text -> Method:app.ts:Site.dispatch',
      'Function:app.ts:text -> Method:app.ts:Next.save#0',
    ],
  );
});

it('omits trailing tuple slots admitting void without skipping later required slots', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class First { save() {} }
export class Next { save() {} }
type Done = void;
export class Site {
  pick(...args: [done: void]): First;
  pick(): Next;
  pick(...args: unknown[]): First | Next { throw args; }
  prefix(...args: [name: string, done: Done]): First;
  prefix(name: string): Next;
  prefix(...args: unknown[]): First | Next { throw args; }
  required(...args: [first: void, later: number]): First;
  required(): Next;
  required(...args: unknown[]): First | Next { throw args; }
  missing(...args: [done: undefined]): First;
  missing(): Next;
  missing(...args: unknown[]): First | Next { throw args; }
}`,
      'app.ts': `import { Site } from './api.js';
type Done = number;
function empty(s: Site) { s.pick().save(); }
function explicit(s: Site) { s.pick(undefined).save(); }
function prefix(s: Site) { s.prefix('ok').save(); }
function alias(s: Site) { s.prefix('ok', undefined).save(); }
function later(s: Site) { s.required().save(); }
function both(s: Site) { s.required(undefined, 2).save(); }
function missing(s: Site) { s.missing().save(); }
function invalid(s: Site) { s.required(undefined).save(); }
function extra(s: Site) { s.pick(undefined, undefined).save(); }`,
    },
    [
      'Function:app.ts:empty -> Method:api.ts:Site.pick',
      'Function:app.ts:empty -> Method:api.ts:First.save#0',
      'Function:app.ts:explicit -> Method:api.ts:Site.pick',
      'Function:app.ts:explicit -> Method:api.ts:First.save#0',
      'Function:app.ts:prefix -> Method:api.ts:Site.prefix',
      'Function:app.ts:prefix -> Method:api.ts:First.save#0',
      'Function:app.ts:alias -> Method:api.ts:Site.prefix',
      'Function:app.ts:alias -> Method:api.ts:First.save#0',
      'Function:app.ts:later -> Method:api.ts:Site.required#0',
      'Function:app.ts:later -> Method:api.ts:Next.save#0',
      'Function:app.ts:both -> Method:api.ts:Site.required',
      'Function:app.ts:both -> Method:api.ts:First.save#0',
      'Function:app.ts:missing -> Method:api.ts:Site.missing#0',
      'Function:app.ts:missing -> Method:api.ts:Next.save#0',
    ],
  );
});

it('keeps a slot required when any or unknown absorbs void', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class First { save() {} }
class Next { save() {} }
type Dynamic = any | void;
class Site {
  plain(value: void | unknown): First;
  plain(): Next;
  plain(...args: unknown[]): First | Next { throw args; }
  tuple(...args: [value: Dynamic]): First;
  tuple(): Next;
  tuple(...args: unknown[]): First | Next { throw args; }
}
function plain(s: Site) { s.plain().save(); }
function tuple(s: Site) { s.tuple().save(); }`,
    },
    [
      'Function:app.ts:plain -> Method:app.ts:Site.plain#0',
      'Function:app.ts:plain -> Method:app.ts:Next.save#0',
      'Function:app.ts:tuple -> Method:app.ts:Site.tuple#0',
      'Function:app.ts:tuple -> Method:app.ts:Next.save#0',
    ],
  );
});

it('keeps grouped void, alias and fixed-prefix arity tied to the selected declaration', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class First { save() {} }
export class Next { save() {} }
type Done = void;
type Finish = Done;
export class Site {
  grouped(...args: [done: (void)]): First;
  grouped(): Next;
  grouped(...args: unknown[]): First | Next { throw args; }
  union(...args: [done: (void | string)]): First;
  union(): Next;
  union(...args: unknown[]): First | Next { throw args; }
  top(...args: [done: void | (unknown)]): First;
  top(): Next;
  top(...args: unknown[]): First | Next { throw args; }
  alias(...args: [done: Finish]): First;
  alias(): Next;
  alias(...args: unknown[]): First | Next { throw args; }
  required(id: number, ...args: [done?: boolean]): First;
  required(): Next;
  required(...args: unknown[]): First | Next { throw args; }
  optional(id?: number, ...args: [done?: boolean]): First;
  optional(): Next;
  optional(...args: unknown[]): First | Next { throw args; }
  variadic(id: number, ...args: string[]): First;
  variadic(): Next;
  variadic(...args: unknown[]): First | Next { throw args; }
}`,
      'app.ts': `import { Site, First, Next } from './api.js';
type Done = string;
function grouped(s: Site) { return s.grouped().save(); }
function union(s: Site) { return s.union().save(); }
function top(s: Site) { return s.top().save(); }
function alias(s: Site) { return s.alias().save(); }
function suppliedAlias(s: Site) { return s.alias(undefined).save(); }
function required(s: Site) { return s.required().save(); }
function optional(s: Site) { return s.optional().save(); }
function variadic(s: Site) { return s.variadic().save(); }
function pick(...args: [id: number]): First { throw args; }
function opt(...args: [id?: number]): Next { throw args; }
function missing() { return pick().save(); }
function supplied() { return pick(1).save(); }
function tooMany() { return pick(1, 2).save(); }
function wrong() { return pick('x').save(); }
function omitted() { return opt().save(); }
function explicitOptional(s: Site) { return s.optional(undefined).save(); }
function explicitRequired(s: Site) { return s.required(1, true).save(); }
function rejectedPrefix(s: Site) { return s.required(undefined).save(); }`,
    },
    [
      ...[
        ['grouped', 'grouped', 'First'],
        ['union', 'union', 'First'],
        ['top', 'top#0', 'Next'],
        ['alias', 'alias', 'First'],
        ['suppliedAlias', 'alias', 'First'],
        ['required', 'required#0', 'Next'],
        ['optional', 'optional', 'First'],
        ['explicitOptional', 'optional', 'First'],
        ['explicitRequired', 'required', 'First'],
        ['variadic', 'variadic#0', 'Next'],
      ].flatMap(([caller, method, owner]) => [
        `Function:app.ts:${caller} -> Method:api.ts:Site.${method}`,
        `Function:app.ts:${caller} -> Method:api.ts:${owner}.save#0`,
      ]),
      'Function:app.ts:supplied -> Function:app.ts:pick',
      'Function:app.ts:supplied -> Method:api.ts:First.save#0',
      'Function:app.ts:omitted -> Function:app.ts:opt',
      'Function:app.ts:omitted -> Method:api.ts:Next.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:13:28 TS2554',
          'app.ts:15:36 TS2554',
          'app.ts:16:31 TS2345',
          'app.ts:20:53 TS2345',
        ]);
    },
  );
});

it('uses a void alias before an empty rest only when its declaration admits omission', async () => {
  await assertCachedCalls(
    {
      'types.ts': `export type Result = void;`,
      'api.ts': `import type { Result as Done } from './types.js';
export class First { run() {} }
export class Second { run() {} }
type Required = number;
type Exact = undefined;
export function pick(done: Done, ...args: []): First;
export function pick(): Second;
export function pick(...args: unknown[]): First | Second { throw args }
export class Site {
  pick(done: Done, ...args: []): First;
  pick(): Second;
  pick(...args: unknown[]): First | Second { throw args }
  count(done: Required, ...args: []): First;
  count(): Second;
  count(...args: unknown[]): First | Second { throw args }
  exact(done: Exact, ...args: []): First;
  exact(): Second;
  exact(...args: unknown[]): First | Second { throw args }
  optional(done: (Done | string), ...args: []): First;
  optional(): Second;
  optional(...args: unknown[]): First | Second { throw args }
}`,
      'app.ts': `import { pick, Site } from './api.js';
type Done = string;
type Required = void;
export function free() { pick().run() }
export function method(s: Site) { s.pick().run() }
export function supplied(s: Site) { s.pick(undefined).run() }
export function required(s: Site) { s.count().run() }
export function omitted(s: Site) { s.exact().run() }
export function explicit(s: Site) { s.exact(undefined).run() }
export function wrong(s: Site) { s.count(undefined).run() }
export function shadow(s: Site, undefined:number) { s.pick(undefined).run() }
export function extra(s: Site) { s.pick(undefined, 1).run() }
export function number(s: Site) { s.count(1).run() }
export function optional(s: Site) { s.optional(undefined).run() }`,
    },
    [
      'Function:app.ts:free -> Function:api.ts:pick',
      'Function:app.ts:free -> Method:api.ts:First.run#0',
      ...[
        ['method', 'pick', 'First'],
        ['supplied', 'pick', 'First'],
        ['required', 'count#0', 'Second'],
        ['omitted', 'exact#0', 'Second'],
        ['explicit', 'exact', 'First'],
        ['number', 'count', 'First'],
        ['optional', 'optional', 'First'],
      ].flatMap(([caller, method, owner]) => [
        `Function:app.ts:${caller} -> Method:api.ts:Site.${method}`,
        `Function:app.ts:${caller} -> Method:api.ts:${owner}.run#0`,
      ]),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool)
        compilerReport(repoPath, [
          'app.ts:10:41 TS2345',
          'app.ts:11:59 TS2345',
          'app.ts:12:51 TS2554',
        ]);
    },
  );
});

it('keeps the zero-argument overload when a prefix alias cannot be resolved', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class First { run() {} }
export class Second { run() {} }
type Bad = Bad;
type Missing = Absent;
export class Site {
  cycle(x: Bad, ...args: []): First;
  cycle(): Second;
  cycle(...args: unknown[]): First | Second { throw args }
  missing(x: Missing, ...args: []): First;
  missing(): Second;
  missing(...args: unknown[]): First | Second { throw args }
  unresolvedUnion(x: Missing | void, ...args: []): First;
  unresolvedUnion(): Second;
  unresolvedUnion(...args: unknown[]): First | Second { throw args }
  cycleUnion(x: Bad | void, ...args: []): First;
  cycleUnion(): Second;
  cycleUnion(...args: unknown[]): First | Second { throw args }
}`,
      'app.ts': `import { Site } from './api.js';
export function cycle(s: Site) { s.cycle().run() }
export function missing(s: Site) { s.missing().run() }
export function unresolvedUnion(s: Site) { s.unresolvedUnion().run() }
export function cycleUnion(s: Site) { s.cycleUnion().run() }`,
    },
    [
      ...['cycle', 'missing', 'unresolvedUnion', 'cycleUnion'].flatMap((method) => [
        `Function:app.ts:${method} -> Method:api.ts:Site.${method}#0`,
        `Function:app.ts:${method} -> Method:api.ts:Second.run#0`,
      ]),
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) compilerReport(repoPath, ['api.ts:3:5 TS2456', 'api.ts:4:15 TS2304']);
    },
  );
});
