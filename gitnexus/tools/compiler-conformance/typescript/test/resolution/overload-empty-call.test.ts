import assert from 'node:assert/strict';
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
