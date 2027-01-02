import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('attributes calls to the overloaded implementation on cold indexing and replay', async () => {
  await assertCachedCalls(
    {
      'factory.ts': `class Product {}
export function make(value: number): Product;
export function make(value: string): Product;
/** Implementation */
export function make(value: number | string) { return new Product(); }
export class Factory {
  make(value: number): Product;
  make(value: string): Product;
  make(value: number | string) { return new Product(); }
}`,
      'use.ts': `import { Factory, make as build } from './factory.js';
export function fromNumber(f: Factory) { build(1); f.make(1); }
export function fromString(f: Factory) { build('one'); f.make('one'); }
export function invalid(f: Factory) { build(); f.make(); }`,
    },
    [
      'Function:factory.ts:make -> Class:factory.ts:Product',
      'Method:factory.ts:Factory.make#1 -> Class:factory.ts:Product',
      'Function:use.ts:fromNumber -> Function:factory.ts:make',
      'Function:use.ts:fromNumber -> Method:factory.ts:Factory.make#1',
      'Function:use.ts:fromString -> Function:factory.ts:make',
      'Function:use.ts:fromString -> Method:factory.ts:Factory.make#1',
    ],
    ({ graph }) => {
      const declarations = [...graph.iterNodes()]
        .filter((node) => node.properties.name === 'make')
        .map(({ id, properties }) => [id, properties.startLine, properties.startColumn]);
      assert.deepEqual(declarations, [
        ['Function:factory.ts:make', 4, 7],
        ['Method:factory.ts:Factory.make#1', 8, 2],
      ]);
    },
  );
});

it('keeps the two runtime sides distinct and preserves declarations without a matching body', async () => {
  await assertCachedCalls(
    {
      'app.ts': `class Left {}
class Right {}
class Both {
  run(x: number): Left;
  run(x: string): Left;
  run(x: string | number) { return new Left(); }
  static run(x: number): Right;
  static run(x: string): Right;
  static run(x: string | number) { return new Right(); }
}
interface Contract {
  run(x: string): Left;
  run(x: number): Right;
}
declare function ambient(x: number): Right;
abstract class Base { abstract run(x: number): Left; }
export function invoke(receiver: Both, contract: Contract) {
  receiver.run(1);
  Both.run('s');
  contract.run(1);
  ambient(1);
}`,
    },
    [
      'Method:app.ts:Both.run#1@6:2 -> Class:app.ts:Left',
      'Method:app.ts:Both.run#1@9:2 -> Class:app.ts:Right',
      'Function:app.ts:invoke -> Method:app.ts:Both.run#1@6:2',
      'Function:app.ts:invoke -> Method:app.ts:Both.run#1@9:2',
      'Function:app.ts:invoke -> Method:app.ts:Contract.run#1@13:2',
      'Function:app.ts:invoke -> Function:app.ts:ambient',
    ],
    ({ graph }) => {
      assert.equal(graph.getNode('Method:app.ts:Base.run#1')?.properties.startLine, 15);
      assert.equal(graph.getNode('Method:app.ts:Contract.run#1@12:2')?.properties.startLine, 11);
    },
  );
});

it('uses the selected return type for chained and saved calls without accepting rejected arguments', async () => {
  await assertCachedCalls(
    {
      'factory.ts': `export class Item { read(){return 1} }
export class Count { read(){return 2} }
export const make=(key:string):Item=>new Item()
export function choose(key:string): Item;
export function choose(key:number): Count;
export function choose(key:string|number) {return typeof key==="string"?new Item():new Count()}`,
      'use.ts': `import {make,choose as pick} from './factory.js'
class Item { read(){return 3} }
export function spread(){return pick(...['x'] as const).read()}
export function numeric(){const v=pick(...[2] as const);return v.read()}
export function local(){const pick=(i:string):Item=>new Item();return pick('x').read()}
export function stored(){const f=function(n:number):Item{return new Item()};const v=f(3);return v.read()}
export function direct(){return make('a').read()}
export function missing(){return make().read()}
export function wrong(n:number){return make(n).read()}
export function invalid(){return pick(...[false] as const).read()}
export function mismatch(keys:[number]){return make(...keys).read()}
export function tooMany(){return make('a','b').read()}
export function unknown(value:any){return value().read()}`,
    },
    [
      'Function:factory.ts:make -> Class:factory.ts:Item',
      'Function:factory.ts:choose -> Class:factory.ts:Item',
      'Function:factory.ts:choose -> Class:factory.ts:Count',
      'Function:use.ts:spread -> Function:factory.ts:choose',
      'Function:use.ts:spread -> Method:factory.ts:Item.read#0',
      'Function:use.ts:numeric -> Function:factory.ts:choose',
      'Function:use.ts:numeric -> Method:factory.ts:Count.read#0',
      'Function:use.ts:direct -> Function:factory.ts:make',
      'Function:use.ts:direct -> Method:factory.ts:Item.read#0',
      'Function:use.ts:local -> Function:use.ts:local.pick@4:24',
      'Function:use.ts:local.pick@4:24 -> Class:use.ts:Item',
      'Function:use.ts:local -> Method:use.ts:Item.read#0',
      'Function:use.ts:stored -> Function:use.ts:stored.f@5:25',
      'Function:use.ts:stored.f@5:25 -> Class:use.ts:Item',
      'Function:use.ts:stored -> Method:use.ts:Item.read#0',
    ],
    ({ graph }) => {
      assert.equal(graph.getNode('Method:factory.ts:Count.read#0')?.properties.startLine, 1);
      assert.equal(graph.getNode('Method:use.ts:Item.read#0')?.properties.startLine, 1);
    },
  );
});

it('preserves the assignment reaching a loop exit before a terminal return', async () => {
  const cases = [
    ['after', 'Either', 'while (loop) { value = true; if (stop) break; return; }'],
    [
      'later',
      'Either',
      'while (loop) { value = true; if (stop) { break; } value = false; throw value; }',
    ],
    ['once', 'One', 'do { value = true; if (stop) break; return; } while (loop);'],
    ['labelled', 'Either', 'outer: while (loop) { value = true; if (stop) break outer; return; }'],
    [
      'labelledOnce',
      'One',
      'outer: do { value = true; if (stop) break outer; return; } while (loop);',
    ],
    [
      'outerExit',
      'Either',
      'outer: while (loop) { value = true; while (stop) { break outer; } return; }',
    ],
    [
      'innerExit',
      'Zero',
      'outer: while (loop) { value = true; inner: while (stop) { break inner; } return; }',
    ],
    [
      'protectedExit',
      'Either',
      'while (loop) { value = true; try { if (stop) break; } finally { value = false; } return; }',
    ],
    [
      'skippedFinally',
      'Either',
      'while (loop) { value = true; if (stop) break; try { return; } finally { value = false; } return; }',
    ],
    [
      'guardedExit',
      'Zero',
      'while (loop) { try { if (stop) break; } finally { value = true; } return; }',
    ],
    [
      'compoundReturn',
      'Zero',
      'while (loop) { value = true; try { return; } finally {} if (loop) break; return; }',
    ],
    [
      'bothReturn',
      'Zero',
      'while (loop) { value = true; if (loop) return; else throw 1; if (stop) break; return; }',
    ],
    ['guarded', 'Zero', 'while (loop) { if (stop) value = true; return; }'],
    ['guardedFirst', 'Zero', 'while (loop) { if (stop) break; if (loop) value = true; return; }'],
    [
      'guardedFinally',
      'Either',
      'while (loop) { value = true; try { if (stop) break; } finally { if (loop) value = false; } return; }',
    ],
    [
      'guardedTransfer',
      'Either',
      'while (loop) { try { if (stop) value = true; } finally {} if (loop) break; return; }',
    ],
    [
      'guardedSkipped',
      'Zero',
      'while (loop) { try { if (false) value = true; } finally {} if (loop) break; return; }',
    ],
    [
      'guardedReturned',
      'Zero',
      'while (loop) { try { if (stop) { value = true; return; } } finally {} if (loop) break; return; }',
    ],
    ['otherExit', 'Zero', 'while (loop) { if (stop) value = true; else break; return; }'],
    ['noPredecessor', 'Either', 'do { value = true; return; } while (loop);'],
    ['repeats', 'Either', 'for (;;) { value = true; if (stop) continue; return; }'],
    [
      'onlyBreak',
      'Zero',
      'while (true) { value = true; if (stop) continue; value = false; if (loop) break; return; }',
    ],
    ['canFinish', 'One', 'do { value = true; if (stop) continue; return; } while (false);'],
    ['before', 'Zero', 'while (loop) { if (stop) break; value = true; return; }'],
    ['nested', 'Zero', 'while (loop) { value = true; while (stop) { break; } return; }'],
    ['prior', 'One', 'value = true; while (loop) { value = false; return; }'],
    ['continued', 'Either', 'while (loop) { value = true; if (stop) continue; return; }'],
    ['skipped', 'Zero', 'while (loop) { value = true; if (false) break; return; }'],
    ['returned', 'Zero', 'while (loop) { value = true; if (stop) return; return; }'],
    ['leading', 'One', 'do { const x = 1; value = true; if (stop) break; return; } while (loop);'],
    [
      'unreachable',
      'Zero',
      'while (loop) { value = true; return; const x = 1; if (stop) break; throw x; }',
    ],
    [
      'outerSwitch',
      'Either',
      'outer: while (loop) { value = true; switch (stop) { case true: break outer; } return; }',
    ],
  ] as const;
  await assertCachedCalls(
    {
      'factory.ts': `class Zero { run() {} }
class One { run() {} }
class Either { run() {} }
export function select(value: false): Zero;
export function select(value: true): One;
export function select(value: boolean): Either;
export function select(value: boolean): Zero | One | Either { throw value; }`,
      'app.ts': [
        "import { select } from './factory.js';",
        ...cases.map(
          ([name, , body]) =>
            `function ${name}(loop: boolean, stop: boolean) { let value = false; ${body} return select(value).run(); }`,
        ),
      ].join('\n'),
    },
    cases.flatMap(([caller, owner]) => [
      `Function:app.ts:${caller} -> Function:factory.ts:select`,
      `Function:app.ts:${caller} -> Method:factory.ts:${owner}.run#0`,
    ]),
  );
});
