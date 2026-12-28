import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  createTsJsClassExtractor,
  typescriptClassConfig,
} from '../../../../../dist/core/ingestion/class-extractors/configs/typescript-javascript.js';
import { getTsParser } from '../../../../../dist/core/ingestion/languages/typescript/query.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { compilerReport } from '../../compiler-report.mjs';

const project = new URL(
  '../../../../../test/fixtures/compiler-conformance/typescript-ambient-namespace-merging/',
  import.meta.url,
);

test('keeps private namespaces local to each reopened ambient module', async () => {
  await assertCachedCalls(
    {
      'pkg.d.ts': `declare module 'pkg' {
  namespace Hidden { class Task { run(): string; } }
  function first(): Hidden.Task;
  export { first };
}
declare module 'pkg' {
  namespace Hidden { class Task { run(): number; } }
  function second(): Hidden.Task;
  export { second };
}
declare module 'shared' {
  namespace Shared { interface Status { code: number; } }
}
declare module 'shared' {
  namespace Shared { interface Status { text: string; } }
}
`,
    },
    [],
    ({ graph, repoPath, usedWorkerPool }) => {
      if (usedWorkerPool)
        assert.deepEqual(
          compilerReport(repoPath).USES.sites.map(({ owner, target }) => [owner, target]),
          [
            ['pkg.d.ts#3:2', 'pkg.d.ts#2:21'],
            ['pkg.d.ts#8:2', 'pkg.d.ts#7:21'],
          ],
        );
      const edges = (type: 'HAS_METHOD' | 'HAS_PROPERTY' | 'USES') =>
        [...graph.iterRelationshipsByType(type)]
          .map(({ sourceId, targetId }) => sourceId + ' -> ' + targetId)
          .sort();
      assert.deepEqual(edges('USES'), [
        "Function:pkg.d.ts:'pkg'.first@0:21#0 -> Class:pkg.d.ts:'pkg'.Hidden@0:21.Task",
        "Function:pkg.d.ts:'pkg'.second@5:21#0 -> Class:pkg.d.ts:'pkg'.Hidden@5:21.Task",
      ]);
      assert.deepEqual(edges('HAS_METHOD'), [
        "Class:pkg.d.ts:'pkg'.Hidden@0:21.Task -> Method:pkg.d.ts:'pkg'.Hidden@0:21.Task.run#0",
        "Class:pkg.d.ts:'pkg'.Hidden@5:21.Task -> Method:pkg.d.ts:'pkg'.Hidden@5:21.Task.run#0",
      ]);
      assert.deepEqual(edges('HAS_PROPERTY'), [
        "Interface:pkg.d.ts:'shared'.Shared.Status -> Property:pkg.d.ts:'shared'.Shared.Status.code",
        "Interface:pkg.d.ts:'shared'.Shared.Status -> Property:pkg.d.ts:'shared'.Shared.Status.text",
      ]);
    },
  );
});

test('direct type extraction respects declaration files before scope capture', () => {
  const extractor = createTsJsClassExtractor(typescriptClassConfig);
  const names = (filePath: string, source: string) => {
    const tree = getTsParser(filePath).parse(source);
    return tree.rootNode
      .descendantsOfType('interface_declaration')
      .map((node) => extractor.extract(node, { filePath })?.qualifiedName);
  };
  const ordinary = `export namespace N { interface I { a: string } }
export namespace N { interface I { b: number } }`;
  const ambient = `${ordinary}
export namespace Listed { interface Local { first: string } export { Local as Left } }
export namespace Listed { interface Local { second: number } export { Local as Right } }`;
  for (const ext of ['ts', 'mts', 'cts']) {
    assert.deepEqual(names('mod.d.' + ext, ambient), [
      'N.I',
      'N.I',
      'Listed.Local@2:26',
      'Listed.Local@3:26',
    ]);
    assert.deepEqual(names('mod.' + ext, ordinary), ['N.I@0:21', 'N.I@1:21']);
  }
});

test('reopened ambient declarations share an owner unless an export list makes it private', async () => {
  const files = Object.fromEntries(
    ['ambient.ts', 'registry.d.ts', 'use.ts'].map((file) => [
      file,
      readFileSync(new URL(file, project), 'utf8'),
    ]),
  );
  await assertCachedCalls(files, [], ({ graph }) => {
    const owners = [...graph.iterNodes()]
      .filter(({ label }) => label === 'Interface' || label === 'Enum')
      .map(({ id }) => id);
    assert.deepEqual(owners.sort(), [
      'Enum:ambient.ts:Host.Flags',
      'Interface:ambient.ts:Explicit.Item',
      'Interface:ambient.ts:Host.Item',
      'Interface:ambient.ts:Listed.Local@10:27',
      'Interface:ambient.ts:Listed.Local@9:27',
      'Interface:ambient.ts:Listed.Visible@10:62',
      'Interface:ambient.ts:Listed.Visible@9:61',
      'Interface:ambient.ts:Parent.Inner.Item',
      'Interface:ambient.ts:World',
      'Interface:registry.d.ts:Library.Child.Inner',
      'Interface:registry.d.ts:Library.Data',
    ]);
    const uses = [...graph.iterRelationshipsByType('USES')].map(
      ({ sourceId, targetId }) => sourceId + ' -> ' + targetId,
    );
    assert.deepEqual(uses.sort(), [
      'Function:ambient.ts:collect -> Enum:ambient.ts:Host.Flags',
      'Function:ambient.ts:collect -> Interface:ambient.ts:Host.Item',
      'Function:ambient.ts:control -> Interface:ambient.ts:Explicit.Item',
      'Function:ambient.ts:listed -> Interface:ambient.ts:Listed.Visible@10:62',
      'Function:ambient.ts:listed -> Interface:ambient.ts:Listed.Visible@9:61',
      'Function:ambient.ts:nested -> Interface:ambient.ts:Parent.Inner.Item',
      'Function:ambient.ts:world -> Interface:ambient.ts:World',
      'Function:use.ts:read -> Interface:registry.d.ts:Library.Child.Inner',
      'Function:use.ts:read -> Interface:registry.d.ts:Library.Data',
    ]);
    const properties = [...graph.iterRelationshipsByType('HAS_PROPERTY')];
    for (const [owner, names] of [
      ['Interface:ambient.ts:Host.Item', ['left', 'right']],
      ['Enum:ambient.ts:Host.Flags', ['First', 'Second']],
      ['Interface:registry.d.ts:Library.Child.Inner', ['first', 'last']],
    ] as const) {
      const owned = properties.filter((edge) => edge.sourceId === owner);
      assert.deepEqual(
        owned.map((edge) => edge.targetId).sort(),
        names.map((name) => 'Property:' + owner.slice(owner.indexOf(':') + 1) + '.' + name),
      );
    }
  });
});

test('an imported class is independent of the constructor line in the calling file', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export namespace CSS {
  export class Layout {
    count = 0;
    pick() { return this.count; }
  }
}
`,
      'use.ts': `import { CSS } from './lib.js';
export function before() { const item = new CSS.Layout(); return item.pick(); }
export function shadow(CSS: any) {
  const item = new CSS.Layout();
  return item.pick();
}
export function after() { const item = new CSS.Layout(); return item.pick(); }
`,
    },
    [
      'Function:use.ts:before -> Class:lib.ts:CSS.Layout',
      'Function:use.ts:before -> Method:lib.ts:CSS.Layout.pick#0',
      'Function:use.ts:after -> Class:lib.ts:CSS.Layout',
      'Function:use.ts:after -> Method:lib.ts:CSS.Layout.pick#0',
    ],
  );
});

test('a qualified instance keeps its selected result through the next call', async () => {
  await assertCachedCalls(
    {
      'lib.ts': `export class Result { read() { return 1; } }
export class Instance { read() { return false; } }
export namespace CSS {
  export class Layout {
    static pick(x: number): Result { throw 1; }
    pick(x: number): Instance { throw 1; }
  }
}
`,
      'use.ts': `import { CSS } from './lib.js';
export function before() { const c = new CSS.Layout(); return c.pick(1).read(); }
export function shadow(CSS: any) {
  const c = new CSS.Layout();
  return c.pick(1).read();
}
export function after() {
  const c = new CSS.Layout();
  return c.pick(1).read();
}
`,
    },
    [
      'Function:use.ts:before -> Class:lib.ts:CSS.Layout',
      'Function:use.ts:before -> Method:lib.ts:CSS.Layout.pick#1@6:4',
      'Function:use.ts:before -> Method:lib.ts:Instance.read#0',
      'Function:use.ts:after -> Class:lib.ts:CSS.Layout',
      'Function:use.ts:after -> Method:lib.ts:CSS.Layout.pick#1@6:4',
      'Function:use.ts:after -> Method:lib.ts:Instance.read#0',
    ],
  );
});

test('registering a declaration path invalidates earlier private namespace owners', () => {
  const extractor = createTsJsClassExtractor(typescriptClassConfig);
  const source = `export namespace N { interface I { a: string } }
export namespace N { interface I { b: number } }
export namespace P { interface J {} export { J as Left } }
export namespace P { interface J {} export { J as Right } }`;
  for (const ext of ['ts', 'mts', 'cts']) {
    const filePath = 'mod.d.' + ext;
    const tree = getTsParser(filePath).parse(source);
    const nodes = tree.rootNode.descendantsOfType('interface_declaration');
    const names = ['I', 'I', 'J', 'J'];
    const qualified = () => nodes.map((node, i) => extractor.extractQualifiedName(node, names[i]));
    assert.deepEqual(qualified(), ['N.I@0:21', 'N.I@1:21', 'P.J@2:21', 'P.J@3:21']);
    const expected = ['N.I', 'N.I', 'P.J@2:21', 'P.J@3:21'];
    assert.deepEqual(
      nodes.map((node) => extractor.extract(node, { filePath })?.qualifiedName),
      expected,
    );
    assert.deepEqual(qualified(), expected);
  }
});
