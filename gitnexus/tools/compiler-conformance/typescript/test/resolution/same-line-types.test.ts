import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { useFixture, type PipelineResult } from '../../../support/fixtures.js';

const source = readFileSync(
  new URL(
    '../../../../../test/fixtures/compiler-conformance/typescript-local-type-identities/app.ts',
    import.meta.url,
  ),
  'utf8',
);

function verifyOwners({ graph }: PipelineResult) {
  const uses = [...graph.iterRelationshipsByType('USES')];
  const rows = source.split('\n');
  for (const [row, kind, declaration, name, left, right] of [
    [0, 'Interface', 'interface Same', 'Same', 'left', 'right'],
    [1, 'TypeAlias', 'type Flag', 'Flag', 'first', 'second'],
    [2, 'Enum', 'enum Choice', 'Choice', 'red', 'blue'],
  ] as const) {
    const ids = [rows[row].indexOf(declaration), rows[row].lastIndexOf(declaration)].map(
      (col) => kind + ':app.ts:' + name + '@' + row + ':' + col,
    );
    const published = [...graph.iterNodes()]
      .filter((node) => node.label === kind)
      .map((node) => node.id);
    assert.deepEqual(published.sort(), [...ids].sort());
    for (const [i, fn] of [left, right].entries()) {
      const selected = uses.filter((edge) => edge.sourceId === 'Function:app.ts:' + fn);
      assert.deepEqual(
        selected.map((edge) => edge.targetId),
        [ids[i]],
        fn,
      );
    }
  }
}

const cold = useFixture('local-type-identities', { 'app.ts': source });
test('separates type declarations at the same line under different lexical owners', () => {
  verifyOwners(cold());
});

test('retains every type use on the bundled worker and file-result replay', async () => {
  await assertCachedCalls({ 'app.ts': source }, [], verifyOwners);
});

test('reopening a namespace merges exported interfaces and separates private types', async () => {
  const text = `export namespace Box {
  export interface Joined { left(): void; }
  interface Local { first: number; }
  interface Local { second: number; }
  type Value = { code: number; };
}
export namespace Box {
  export interface Joined { right(): void; }
  interface Local { third: string; }
  type Value = { code: string; };
}
export function only() { type Key = string; interface Solo { id: Key; } }`;
  await assertCachedCalls({ 'box.ts': text }, [], ({ graph }) => {
    const ids = (kind: string) =>
      [...graph.iterNodes()]
        .filter((node) => node.label === kind)
        .map((node) => node.id)
        .sort();
    assert.deepEqual(ids('Interface'), [
      'Interface:box.ts:Box.Joined',
      'Interface:box.ts:Box.Local@2:2',
      'Interface:box.ts:Box.Local@8:2',
      'Interface:box.ts:Solo',
    ]);
    assert.deepEqual(ids('TypeAlias'), [
      'TypeAlias:box.ts:Key',
      'TypeAlias:box.ts:Value@4:2',
      'TypeAlias:box.ts:Value@9:2',
    ]);
    const properties = [...graph.iterRelationshipsByType('HAS_PROPERTY')].filter(
      (edge) => edge.targetId.includes('Local') || edge.targetId.includes('Value'),
    );
    assert.equal(properties.length, 5);
    for (const edge of properties)
      assert.ok(
        edge.targetId.startsWith(
          'Property:' + edge.sourceId.slice(edge.sourceId.indexOf(':') + 1) + '.',
        ),
      );
  });
});

test('keeps module owners once and qualifies exported namespace functions', async () => {
  await assertCachedCalls(
    {
      'pkg.d.ts': `declare module 'pkg' {
  export function f(): void;
  export namespace Inner { export function f(): void }
}
declare module 'other' { export function f(): void }`,
      'app.ts': 'namespace Foo { export function f() {} } function read() { Foo.f() }',
    },
    ['Function:app.ts:read -> Function:app.ts:Foo.f'],
    ({ graph }) => {
      const ids = [...graph.iterNodes()]
        .filter((node) => node.label === 'Function')
        .map((node) => node.id);
      assert.deepEqual(ids.sort(), [
        'Function:app.ts:Foo.f',
        'Function:app.ts:read',
        "Function:pkg.d.ts:'other'.f#0",
        "Function:pkg.d.ts:'pkg'.Inner.f#0",
        "Function:pkg.d.ts:'pkg'.f#0",
      ]);
    },
  );
});

test('keeps private signatures distinct across reopened ambient namespace blocks', async () => {
  const source = `declare namespace N { function f(): void; export { f as a }; }
declare namespace N { function f(): void; export { f as b }; }
declare namespace N { function g(): void }
function left() { N.a() }
function right() { N.b() }
function shared() { N.g() }`;
  await assertCachedCalls({ 'block.ts': source }, [
    'Function:block.ts:left -> Function:block.ts:N.f@0:20',
    'Function:block.ts:right -> Function:block.ts:N.f@1:20',
    'Function:block.ts:shared -> Function:block.ts:N.g',
  ]);
});
