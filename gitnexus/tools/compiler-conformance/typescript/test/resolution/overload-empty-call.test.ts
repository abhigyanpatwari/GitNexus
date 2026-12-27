import assert from 'node:assert/strict';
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
