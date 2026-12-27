import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { relationshipSite } from '../../../compare.mjs';

for (const file of ['app.js', 'app.ts', 'app.tsx']) {
  test('resolves immediate object calls at their value declarations in ' + file, async () => {
    const library =
      'export function first() {return 1} export function second() {return 2} export let changed = () => 3; if (Math.random()) changed = first; export let deferred = () => 4; export function replace() { deferred = second }';
    const caller = 'Function:' + file + ':pick';
    const fn = 'Function:library.js:';
    const source = `import { first, second, changed as maybe, deferred } from "./library.js";
export function pick() {
  ({ value: first }).value();
  ({ value: second })["value"]();
  ({ first }).first?.();
  (({ value: second }).value)();
}
export function unknown(extra = {}) {
  const key = Math.random() ? 'value' : 'other';
  ({ value: first, other: second })[key]();
  ({ value: first, ...extra }).value();
  ({ value: first, [key]: second }).value();
}
export function shared() {
  ({value:maybe}).value();
  ({value:deferred}).value();
}
export function written() {
  let selected = () => 3;
  if (Math.random()) selected = second;
  return ({ value:selected }).value();
}
export function saved() {
  return ({ value: first }).value;
}`;
    const expected = ['first', 'second', 'first', 'second'];
    await assertCachedCalls(
      {
        ['eval-' + file]: `export function replaced() {
      let selected = () => 1;
      eval("selected = () => 2");
      return ({ value: selected }).value();
    }`,
        'library.js': library,
        'decoy.js': library,
        [file]: source,
      },
      expected.map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        assert.deepEqual(
          Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => [
            relationshipSite('CALLS', edge, file)?.start,
            relationshipSite('CALLS', edge, file)?.end,
            edge.targetId,
          ]).sort(),
          expected.map((name, i) => [
            i + 3 + ':2',
            i + 3 + ':' + source.split('\n')[i + 2].indexOf(';'),
            fn + name,
          ]),
        );
      },
    );
  });
}

for (const file of ['app.js', 'app.ts', 'app.tsx']) {
  test('follows immediate calls through literal keys and wrapped values in ' + file, async () => {
    const library = 'export function first() {return 1} export function second() {return 2}';
    const caller = 'Function:' + file + ':pick';
    const fn = 'Function:library.js:';
    const wrap = file === 'app.js' ? '(first)' : '(first as typeof first)';
    const source = `import { first, second } from "./library.js";
export function pick() {
  ({ "value": first }).value();
  ({ ["value"]: second })["value"]();
  ({ value: ${wrap} }).value();
  ({ 0: second })[0]();
  ({ inner: { value:first }}).inner.value();
  ({ inner: { second } })["inner"].second();
}
export function unknown(extra = {}) {
  const value = Math.random() ? "value" : "other";
  ({ inner: {value:first, other:second} }).inner[value]();
  ({ inner: {value:first, ...extra} }).inner.value();
  ({ inner: {value:first}, ...extra }).inner.value();
  ({ inner: {value:first, [value]:second} }).inner.value();
}
export function uncertain() {
  let selected=()=>0;
  if(Math.random()) selected=first;
  ({ inner: {"value":selected} }).inner.value();
}`;
    const expected = ['first', 'second', 'first', 'second', 'first', 'second'];
    await assertCachedCalls(
      { 'library.js': library, 'decoy.js': library, [file]: source },
      expected.map((name) => caller + ' -> ' + fn + name),
      ({ graph }) => {
        for (const type of ['CALLS', 'USES'] as const) {
          const slots = Array.from(graph.iterRelationshipsByType(type))
            .filter((edge) => edge.sourceId === caller)
            .map((edge) => [
              relationshipSite(type, edge, file)?.start,
              relationshipSite(type, edge, file)?.end,
              edge.targetId,
            ])
            .sort();
          assert.deepEqual(
            slots,
            expected.map((name, i) => {
              const text = source.split('\n')[i + 2];
              const from = type === 'CALLS' ? 2 : text.indexOf(name);
              return [
                i + 3 + ':' + from,
                i + 3 + ':' + (type === 'CALLS' ? text.indexOf(';') : from + name.length),
                fn + name,
              ];
            }),
          );
        }
      },
    );
  });
}

test('keeps grouped and nullable inline methods separate from accessors', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export function access(x: { get read(): () => number; keep(): number }) { return x.read() + x.keep(); }
export function nullable(x: { get read(): () => number } | null) { return x?.read(); }
export function literal(x: { get(): number }) { return x.get(); }
export function left(x: { read(): number } | null | undefined) { return x?.read(); }
export function right(x: null | undefined | { read(): number }) { return x?.read(); }
export function grouped(x: ({ read(): number })) { return x.read(); }
class Other { read() { return 1; } }
export function wrapped() { let x = ({ read() { return 0; } }); x = new Other(); return x.read(); }
export function uncertain(x: { read(): number } | Other | undefined) { return x?.read(); }`,
    },
    [
      'Function:app.ts:access -> Method:app.ts:access.keep@0:54#0',
      'Function:app.ts:literal -> Method:app.ts:literal.get@2:29#0',
      'Function:app.ts:left -> Method:app.ts:left.read@3:26#0',
      'Function:app.ts:right -> Method:app.ts:right.read@4:46#0',
      'Function:app.ts:grouped -> Method:app.ts:grouped.read@5:30#0',
      'Function:app.ts:wrapped -> Class:app.ts:Other',
      'Function:app.ts:wrapped -> Method:app.ts:wrapped.read@7:39#0',
    ],
  );
});

test('resolves a field-only return without calling a returned getter as a method', async () => {
  await assertCachedCalls(
    {
      'api.ts': `class Child { read() { return 1; } }
export function make(): { child: Child } { throw 0; }
export class API { make(): { get read(): () => number } { throw 0; } }`,
      'app.ts': `import { API, make } from './api.js';
class Child { read() { return 2; } }
export function stored() { const x = make(); return x.child.read(); }
export function access(api: API) { return api.make().read(); }`,
    },
    [
      'Function:app.ts:stored -> Function:api.ts:make',
      'Function:app.ts:stored -> Method:api.ts:Child.read#0',
      'Function:app.ts:access -> Method:api.ts:API.make#0',
    ],
  );
});
