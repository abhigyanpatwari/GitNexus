import assert from 'node:assert/strict';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';

it('selects the nested object method without giving it to the outer literal', async () => {
  const source = `export function first() {
  const lib = { Tools: { open() {} }, Other: { open() {} }, open() {} };
  lib.Tools.open();
  lib.Other.open();
}
export function scoped() {
  const lib = { Tools: { open() {} } };
  { const lib = { Tools: { open() {} } }; lib.Tools.open(); }
  lib.Tools.open();
}
export function changed(flag = false) {
  const lib = { Tools: { open() {} } };
  if (flag) lib.Tools.open = () => {};
  lib.Tools.open();
}
export function replaced(flag = false) {
  const lib = { Tools: { open() {} } };
  if (flag) lib.Tools = { open() {} };
  lib.Tools.open();
}
export function saved(flag = false) {
  const lib = { Tools: { open() {} } };
  const alias = lib.Tools;
  if (flag) alias.open = () => {};
  lib.Tools.open();
}
export function computed(key = 'open') {
  const lib = { Tools: { open() {}, [key]() {} } };
  lib.Tools.open();
}
export function spread(extra = {}) {
  const lib = { Tools: { open() {}, ...extra } };
  lib.Tools.open();
}
export function shadowField() {
  const lib = { Tools: { open() {} }, open() {} };
  lib.Tools.open();
}`;
  const files = { 'app.ts': source, 'inner.js': source };
  const expected = Object.keys(files).flatMap((file) => {
    const fn = 'Function:' + file + ':';
    const method = ' -> Method:' + file + ':';
    return [
      fn + 'first' + method + 'first.open@1:25#0',
      fn + 'first' + method + 'first.open@1:47#0',
      fn + 'scoped' + method + 'scoped.open@7:27#0',
      fn + 'scoped' + method + 'scoped.open@6:25#0',
      fn + 'shadowField' + method + 'shadowField.open@35:25#0',
    ];
  });
  const nested = new Set(expected.map((edge) => edge.split(' -> ')[1]));
  await assertCachedCalls(files, expected, ({ graph }) => {
    for (const edge of graph.iterRelationshipsByType('HAS_METHOD'))
      assert.equal(nested.has(edge.targetId), false);
  });
});

it('keeps declared TS and JSDoc receivers ahead of a nested literal initializer', async () => {
  await assertCachedCalls(
    {
      'app.ts': `interface Tools { open(): void }
interface Root { Tools: Tools }
export function typed() {
  const lib: Root = { Tools: { open() {} } };
  lib.Tools.open();
}
class Target { open() {} }
class Holder { Tools!: Target }
export function classField() {
  const lib: Holder = { Tools: { open() {} } };
  lib.Tools.open();
}`,
      'inner.js': `class Target { open() {} }
class Holder { Tools = new Target(); }
export function typed() {
  /** @type {Holder} */
  const lib = { Tools: { open() {} } };
  lib.Tools.open();
}`,
    },
    [
      'Function:app.ts:typed -> Method:app.ts:Tools.open#0',
      'Function:app.ts:classField -> Method:app.ts:Target.open#0',
      'Function:inner.js:typed -> Method:inner.js:Target.open#0',
      'Class:inner.js:Holder -> Class:inner.js:Target',
    ],
  );
});
