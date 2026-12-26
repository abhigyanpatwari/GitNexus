import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['local.js', 'local.ts']) {
  it(
    'keeps the exact owner of same-key properties on nonescaping const literals in ' + file,
    async () => {
      const fn = (name: string) => 'Function:' + file + ':' + name;
      const call = (from: string, to: string) => fn(from) + ' -> ' + fn(to);
      const property = (from: string, key: string) => fn(from) + ' -> Property:' + file + ':' + key;

      await assertCachedCalls(
        {
          [file]: `function selected() {}
function other() {}
function decoy() {}
const one = { run: selected };
const two = { run: other };
export const shared = { run: decoy };
export function first() { one.run(); }
export function second() { two.run(); }
export function sameKey() { const one = { run: other }; one.run(); }
export function alias() { const f = one.run; f(); }
export function third() { shared.run(); }
function handle() {}
const table = { handle };
const alternate = { handle: decoy };
export function byShorthand() { table.handle(); }
export function byPair() { alternate.handle(); }`,
        },
        [
          call('first', 'selected'),
          property('first', 'one.run'),
          call('second', 'other'),
          property('second', 'two.run'),
          call('sameKey', 'other'),
          call('alias', 'selected'),
          call('third', 'decoy'),
          property('third', 'shared.run'),
          call('byShorthand', 'handle'),
          property('byShorthand', 'table.handle'),
          call('byPair', 'decoy'),
          property('byPair', 'alternate.handle'),
        ],
      );
    },
  );

  it('orders private property replacements without sharing their keys in ' + file, async () => {
    const typed = file.endsWith('.ts');
    const receiver = typed ? ': { cb: () => void }' : '';
    const replaceable = typed ? ': { run?: () => void }' : '';
    const fn = (name: string) => 'Function:' + file + ':' + name;
    const call = (from: string, to: string) => fn(from) + ' -> ' + fn(to);

    await assertCachedCalls(
      {
        [file]: `function first() {}
function next() {}
export function nested(obj${receiver}) {
  {
    const obj = { cb: first };
    obj.cb();
    ((obj)).cb = next;
    (obj).cb();
    obj.cb = first;
    obj.cb();
  }
  obj.cb();
}
export function inBlock() {
  const obj = { cb: first };
  { const guard = 0; obj.cb = next; }
  obj.cb();
}
export function replaced() {
  let obj${replaceable} = {};
  obj.run = first;
  obj.run();
  obj = {};
  obj.run?.();
  obj.run = next;
  obj.run();
}
function supply() {
  const obj = { invoke: first, value: 0 };
  obj.value = 1;
  return (obj);
}
export function consume() { const obj = supply(); obj.invoke(); }`,
        [typed ? 'other.ts' : 'other.js']: `export function outside(obj${receiver}) { obj.cb(); }`,
      },
      [
        call('nested', 'first'),
        call('nested', 'next'),
        call('nested', 'first'),
        call('inBlock', 'next'),
        call('replaced', 'first'),
        call('replaced', 'next'),
        call('consume', 'supply'),
        call('consume', 'first'),
      ],
      ({ graph }) => {
        const ordered = Array.from(graph.iterRelationshipsByType('CALLS'))
          .filter((edge) => edge.sourceId === fn('nested'))
          .map((edge) => edge.id)
          .sort();
        const target = (name: string, range: string) =>
          'rel:CALLS:' + fn('nested') + '->' + fn(name) + ':' + range;
        assert.deepEqual(
          ordered,
          [
            target('first', '6:4:6:12'),
            target('next', '8:4:8:14'),
            target('first', '10:4:10:12'),
          ].sort(),
        );
      },
    );
  });
}
