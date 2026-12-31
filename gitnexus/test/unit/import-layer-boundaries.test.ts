import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { compareCodeUnits } from '../../src/lib/utils.js';
import { diskGraph, importGraphFor } from '../../tools/import-graph/editor.js';
import {
  COMPUTED_IMPORT,
  COMPUTED_REQUIRE,
  describeCycle,
  describeEdge,
  findInitializationCycles,
  findLayerViolations,
  importsOfFile,
  LOWER_LAYER,
  parseImportSites,
  scanSourceImports,
  SOURCE_FILE,
  UPPER_LAYERS,
  type SourceImport,
} from '../../tools/import-graph/source-import-graph.js';
import { writeImportGraphFixture } from '../fixtures/import-graph-fixture.js';

const edge = (source: string, target: string, kind: SourceImport['kind'] = 'static') => ({
  source,
  target,
  kind,
});

describe('import layer boundaries in gitnexus/src', () => {
  let scan: ReturnType<typeof scanSourceImports>;
  beforeAll(() => {
    scan = scanSourceImports(path.resolve(__dirname, '../../src'));
  });

  it('resolves every relative and computed load in the source tree', () => {
    const { files, edges, unresolved } = scan;
    expect(files.length).toBeGreaterThan(0);
    expect(edges.length).toBeGreaterThan(1000);
    expect(new Set(edges.map((e) => e.kind))).toEqual(new Set(['static', 'deferred', 'type-only']));
    expect(unresolved, 'Use a resolvable literal import.').toEqual([]);
  });

  it('keeps core independent of cli, mcp and server', () => {
    const violations = findLayerViolations(scan.edges, LOWER_LAYER, UPPER_LAYERS);
    expect(violations.map(describeEdge), 'Move shared code below the interface layer.').toEqual([]);
  });

  it('prevents new static initialization cycles', () => {
    const cycles = findInitializationCycles(scan.edges);
    expect(cycles.map(describeCycle), 'Break the cycle by extracting shared code.').toEqual([]);
  });
});

describe('package-local CommonJS imports', () => {
  const entry = "require('../../hooks/start.cjs');";
  const binding = "require('./helper.cjs');";
  const back = "require('../dist/cli/run.cjs');";
  const files = {
    'package.json': JSON.stringify({ files: ['dist', 'hooks', 'vendor/leiden/utils.cjs'] }),
    'src/core/entry.cts': entry,
    'src/cli/run.cts': "require('../core/entry.cjs');",
    'hooks/start.cjs': binding,
    'hooks/helper.cjs': back,
  };

  function project(t: TestContext, overrides: Record<string, string> = {}) {
    const tree = writeImportGraphFixture({ ...files, ...overrides });
    t.onTestFinished(() => rmSync(tree, { recursive: true, force: true }));
    const src = path.join(tree, 'src');
    const lint = (text = entry) => importGraphFor(path.join(src, 'core/entry.cts'), { text }, src);
    return { tree, src, lint };
  }

  it('follows shipped helpers back to the source owner before a build', (t) => {
    const { tree, src, lint } = project(t);
    const scan = scanSourceImports(src);
    expect(scan.unresolved).toEqual([]);
    expect(findLayerViolations(scan.edges, LOWER_LAYER, UPPER_LAYERS)).toEqual([
      edge('../hooks/helper.cjs', 'cli/run.cts'),
    ]);
    expect(findInitializationCycles(scan.edges)).toHaveLength(1);
    expect(lint()).toMatchObject({
      layer: [{ messageId: 'layer' }],
      cycles: [{ messageId: 'cycle' }],
    });
    const helper = path.join(tree, 'hooks/helper.cjs');
    writeFileSync(helper, 'module.exports = 1;');
    expect(lint()).toMatchObject({ layer: [], cycles: [] });
    writeFileSync(helper, "module.exports = () => require('../dist/cli/run.cjs');");
    expect(lint()).toMatchObject({ layer: [{ messageId: 'layer' }], cycles: [] });
    writeFileSync(helper, 'require(unknown);');
    expect(lint()).toMatchObject({
      layer: [{ messageId: 'unresolved' }],
      cycles: [{ messageId: 'incomplete' }],
    });
    writeFileSync(helper, 'require(');
    expect(lint()).toMatchObject({
      layer: [{ messageId: 'unparsed' }],
      cycles: [{ messageId: 'incomplete' }],
    });
    rmSync(helper);
    expect(lint()).toMatchObject({
      layer: [{ data: { specifier: '../hooks/start.cjs: ./helper.cjs' } }],
    });
  });

  it('follows import() between shipped helpers without closing a static cycle', (t) => {
    const { src, lint } = project(t, {
      'hooks/start.cjs': "module.exports = () => import('./helper.cjs');",
    });
    const { edges, unresolved } = scanSourceImports(src);
    expect(unresolved).toEqual([]);
    expect(edges).toContainEqual(edge('../hooks/start.cjs', '../hooks/helper.cjs', 'deferred'));
    expect(findLayerViolations(edges, LOWER_LAYER, UPPER_LAYERS)).toEqual([
      edge('../hooks/helper.cjs', 'cli/run.cts'),
    ]);
    expect(findInitializationCycles(edges)).toEqual([]);
    expect(lint()).toMatchObject({ layer: [{ messageId: 'layer' }], cycles: [] });
  });

  it('rechecks a static ES import of a helper when the package files list changes', (t) => {
    const text = "import '../../hooks/start.cjs';";
    const { tree, src } = project(t, {
      'src/core/entry.cts': '',
      'src/core/entry.mts': text,
      'src/cli/run.cts': "require('../core/entry.mjs');",
    });
    const lint = () => importGraphFor(path.join(src, 'core/entry.mts'), { text }, src);
    const { edges, unresolved } = scanSourceImports(src);
    expect(unresolved).toEqual([]);
    expect(edges).toContainEqual(edge('core/entry.mts', '../hooks/start.cjs'));
    expect(lint()).toMatchObject({
      layer: [{ messageId: 'layer' }],
      cycles: [{ messageId: 'cycle' }],
    });
    writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ files: ['dist'] }));
    expect(lint()).toMatchObject({
      layer: [{ messageId: 'unresolved', data: { specifier: '../../hooks/start.cjs' } }],
      cycles: [{ messageId: 'incomplete' }],
    });
  });

  it('reports a broken source file loaded from a helper', (t) => {
    const { lint } = project(t, {
      'hooks/helper.cjs': "require('../dist/lib/run.cjs');",
      'src/lib/run.cts': 'require(',
    });
    expect(lint()).toMatchObject({
      layer: [{ messageId: 'unparsed', data: { file: 'lib/run.cts' } }],
      cycles: [{ messageId: 'incomplete' }],
    });
  });

  it('keeps an unresolved deferred helper load out of the cycle rule', (t) => {
    const { lint } = project(t, { 'hooks/helper.cjs': 'module.exports = () => require(unknown);' });
    expect(lint()).toMatchObject({ layer: [{ messageId: 'unresolved' }], cycles: [] });
  });

  it('requires a fully static path to a missing load, even when a deferred path is found first', (t) => {
    const deferred = "module.exports = () => require('./helper.cjs');";
    const { tree, lint } = project(t, {
      'hooks/start.cjs': deferred,
      'hooks/bridge.cjs': binding,
      'hooks/helper.cjs': "require('./missing.cjs');",
    });
    const layer = [
      { messageId: 'unresolved', data: { specifier: '../hooks/helper.cjs: ./missing.cjs' } },
    ];
    expect(lint()).toMatchObject({ layer, cycles: [] });
    writeFileSync(path.join(tree, 'hooks/start.cjs'), `${deferred} require('./bridge.cjs');`);
    expect(lint()).toMatchObject({ layer, cycles: [{ messageId: 'incomplete' }] });
  });

  it('reports incomplete cycles only at imports with a static path to a broken file', (t) => {
    const { lint } = project(t, {
      'hooks/start.cjs': "module.exports = () => import('./helper.cjs');",
      'hooks/other.cjs': binding,
      'hooks/helper.cjs': "require('../dist/lib/run.cjs');",
      'src/lib/run.cts': 'require(',
    });
    expect(lint(`${entry} require('../../hooks/other.cjs');`)).toMatchObject({
      layer: [{ messageId: 'unparsed' }, { messageId: 'unparsed' }],
      cycles: [{ messageId: 'incomplete', site: { specifier: '../../hooks/other.cjs' } }],
    });
  });

  it('checks unsaved imports, including cycles confined to the imported helpers', (t) => {
    const { tree, lint } = project(t, {
      'src/core/entry.cts': '',
      'hooks/helper.cjs': "require('./start.cjs');",
    });
    expect(lint(entry)).toMatchObject({ layer: [], cycles: [{ messageId: 'cycle' }] });
    expect(lint('')).toMatchObject({ layer: [], cycles: [] });
    writeFileSync(path.join(tree, 'hooks/helper.cjs'), back);
    expect(lint(entry)).toMatchObject({
      layer: [{ messageId: 'layer' }],
      cycles: [{ messageId: 'cycle' }],
    });
  });

  it('rejects an existing helper omitted by the package files list and relinks after a manifest edit', (t) => {
    const text =
      "require('../../vendor/leiden/utils.cjs'); require('../../vendor/leiden/extra.cjs');";
    const { tree, src, lint } = project(t, {
      'src/core/entry.cts': text,
      'vendor/leiden/utils.cjs': '',
      'vendor/leiden/extra.cjs': '',
    });
    expect(scanSourceImports(src).unresolved).toEqual([
      'core/entry.cts: ../../vendor/leiden/extra.cjs',
    ]);
    expect(lint(text)).toMatchObject({ layer: [{ messageId: 'unresolved' }] });
    writeFileSync(
      path.join(tree, 'package.json'),
      JSON.stringify({ files: ['vendor/leiden/*.cjs'] }),
    );
    expect(lint(text)).toMatchObject({ layer: [], cycles: [] });
  });
});

describe('findLayerViolations', () => {
  it('orders paths consistently across locales, including multiple targets per file', () => {
    const first = edge('core/Z.ts', 'cli/A.ts');
    const second = edge('core/Z.ts', 'cli/b.ts');
    const third = edge('core/a.ts', 'cli/b.ts');
    const sorted = findLayerViolations([third, first, second], LOWER_LAYER, UPPER_LAYERS);
    expect(sorted).toEqual([first, second, third]);
  });

  it('reports only the first hop into an upper layer, including type-only and deferred edges', () => {
    const direct = edge('core/a.ts', 'mcp/b.ts');
    const indirect = edge('utils/u.ts', 'server/s.ts', 'type-only');
    const edges = [
      direct,
      edge('core/a.ts', 'utils/u.ts', 'deferred'),
      edge('utils/u.ts', 'core/a.ts'),
      indirect,
      edge('mcp/b.ts', 'cli/c.ts'),
      edge('utils/unrelated.ts', 'cli/c.ts'),
    ];
    expect(findLayerViolations(edges, LOWER_LAYER, UPPER_LAYERS)).toEqual([direct, indirect]);
  });
});

describe('findInitializationCycles', () => {
  it('returns every static cycle, even when cycles share a file', () => {
    expect(
      findInitializationCycles([
        edge('a.ts', 'b.ts'),
        edge('b.ts', 'a.ts'),
        edge('a.ts', 'c.ts'),
        edge('c.ts', 'a.ts'),
      ]),
    ).toEqual([
      ['a.ts', 'b.ts', 'a.ts'],
      ['a.ts', 'c.ts', 'a.ts'],
    ]);
  });

  it.each(['type-only', 'deferred'] as const)('excludes a cycle closed by a %s import', (kind) => {
    expect(findInitializationCycles([edge('a.ts', 'b.ts'), edge('b.ts', 'a.ts', kind)])).toEqual(
      [],
    );
  });

  it('fails when the cycle search cannot finish', () => {
    // Every pair of 10 files imports each other: far more elementary cycles than the search cap.
    const files = Array.from({ length: 10 }, (_, i) => `f${i}.ts`);
    const complete = files.flatMap((a) => files.filter((b) => b !== a).map((b) => edge(a, b)));
    expect(() => findInitializationCycles(complete)).toThrow(/cycle search was/);
  });
});

describe('importsOfFile', () => {
  const files = new Set(['a.ts', 'b.ts', 'c.cts']);
  const imports = (text: string) => importsOfFile('.', 'a.ts', text, files);

  it.each([
    ["import { T } from './b.js'; type A = T;", 'type-only'],
    ["import { T as U } from './b.js'; const a: U = 0;", 'type-only'],
    ["import { T } from './b.js'; type A = typeof T;", 'type-only'],
    ["import * as ns from './b.js'; type A = ns.T;", 'type-only'],
    ["import { T } from './b.js'; type A = T; obj.T();", 'type-only'],
    ["import { T } from './b.js'; export type { T };", 'type-only'],
    ["import { T } from './b.js'; const a: T = new T();", 'static'],
    ["import { T } from './b.js'; type A = T; obj[T]();", 'static'],
    ["import { T, f } from './b.js'; type A = T; f();", 'static'],
    ["import { T } from './b.js'; class A extends T {}", 'static'],
    ["import { T } from './b.js'; type A = T; export { T };", 'static'],
    ["void import('./b.js');", 'deferred'],
    ["await Promise.all([import('./b.js')]);", 'static'],
    ["await (import('./b.js'));", 'static'],
    ["async function f() { await import('./b.js'); }", 'deferred'],
    ["(async () => await import('./b.js'))();", 'deferred'],
    ["await (async () => await import('./b.js'))();", 'static'],
    ["(async () => require('./b.js'))();", 'static'],
    ["(async () => { await ready; require('./b.js'); })();", 'deferred'],
    ["(async () => { for await (const x of xs); require('./b.js'); })();", 'deferred'],
    ["(async () => { require('./b.js'); await ready; })();", 'static'],
    ["(async () => { if (flag) await ready; require('./b.js'); })();", 'static'],
    ["(async () => { flag && (await ready); require('./b.js'); })();", 'static'],
    ["(async () => { while (flag) await ready; require('./b.js'); })();", 'static'],
    ["(async () => { do { await ready; } while (flag); require('./b.js'); })();", 'deferred'],
    [
      "(async () => { do { if (flag) break; await ready; } while (false); require('./b.js'); })();",
      'static',
    ],
    ["(async () => { if (flag) { await ready; require('./b.js'); } })();", 'deferred'],
    ["(async () => { for await (const x of xs) require('./b.js'); })();", 'deferred'],
    ["(async () => (await ready, require('./b.js')))();", 'deferred'],
    ["(async () => (require('./b.js'), await ready))();", 'static'],
    ["(async () => (flag && (await ready), require('./b.js')))();", 'static'],
    ["await (async () => (await ready, require('./b.js')))();", 'static'],
    ["(async () => { l: { if (flag) break l; await ready; } require('./b.js'); })();", 'static'],
    ["(async () => { await require('./b.js'); })();", 'static'],
    ["(async () => { const f = async () => { await ready; }; require('./b.js'); })();", 'static'],
    ["await (async () => { await ready; require('./b.js'); })();", 'static'],
    ["(function* () { yield require('./b.js'); })();", 'deferred'],
    ["class A { @(require('./b.js').decorate) method() {} }", 'static'],
    ["function f() { class A { @(require('./b.js').decorate) method() {} } }", 'deferred'],
    ["new class { field = require('./b.js'); }();", 'static'],
    ["new (class { field = require('./b.js'); } satisfies new () => object)();", 'static'],
    ["const A = class { f = require('./b.js'); } satisfies new () => object; new A();", 'static'],
    ["(async () => new class { f = require('./b.js'); }(await 0))();", 'deferred'],
    ["(async () => [await 0, require('./b.js')])();", 'deferred'],
    ["new (class { constructor() { require('./b.js'); } })();", 'static'],
    ["new class { method() { require('./b.js'); } }();", 'deferred'],
    ["class A { field = import('./b.js'); } new A();", 'deferred'],
    ["const make = () => new class { field = require('./b.js'); }();", 'deferred'],
    ["new Box(class { field = require('./b.js'); });", 'deferred'],
  ] as const)('classifies %s as %s', (text, kind) => {
    const { edges } = imports(text);
    expect(edges).toEqual([edge('a.ts', 'b.ts', kind)]);
    const cycles = findInitializationCycles([...edges, edge('b.ts', 'a.ts')]);
    expect(cycles).toHaveLength(kind === 'static' ? 1 : 0);
  });

  it('keeps an erased import in the layer graph without creating a runtime cycle', () => {
    const sources = new Set(['core/a.ts', 'cli/b.ts']);
    const { edges } = importsOfFile(
      '.',
      'core/a.ts',
      "import { T } from '../cli/b.js'; type A = T;",
      sources,
    );
    const graph = [...edges, edge('cli/b.ts', 'core/a.ts')];
    expect(findLayerViolations(graph, LOWER_LAYER, UPPER_LAYERS)).toEqual([
      edge('core/a.ts', 'cli/b.ts', 'type-only'),
    ]);
    expect(findInitializationCycles(graph)).toEqual([]);
  });

  // tsc does not resolve require() calls in TypeScript files.
  it.each([
    ["require('./c.cjs');", 'static'],
    ["require?.('./c.cjs');", 'static'],
    ["const r = createRequire(import.meta.url); r?.('./c.cjs');", 'static'],
    [
      "const r = module?.createRequire(import.meta.url); const f = () => r?.('./c.cjs');",
      'deferred',
    ],
    ["createRequire?.(import.meta.url)?.('./c.cjs');", 'static'],
    ["(() => require('./c.cjs'))();", 'static'],
    ["(() => require('./c.cjs'))?.();", 'static'],
    ["const later = () => require('./c.cjs');", 'deferred'],
    ["class A { field = require('./c.cjs'); }", 'deferred'],
    ["class A { field = require('./c.cjs'); } export const a = new A();", 'static'],
    ["const A = class { constructor() { require('./c.cjs'); } }; new A();", 'static'],
    ["class A { constructor(x = require('./c.cjs')) {} } new A(1);", 'deferred'],
    ["class A { constructor(x = require('./c.cjs')) {} } new A(1); new A();", 'static'],
    ["class A { field = require('./c.cjs'); } (() => new A())();", 'static'],
    ["class A { field = require('./c.cjs'); } const later = () => new A();", 'deferred'],
    ["class A { field = require('./c.cjs'); } { class A {} new A(); }", 'deferred'],
    ["class A { field = require('./c.cjs'); } ((A) => new A())(Other);", 'deferred'],
    ["class A { field = require('./c.cjs'); } ((x = new A()) => { class A {} })();", 'static'],
    ["class A { field = require('./c.cjs'); } switch (new A()) { case 0: class A {} }", 'static'],
    ["for (const x of xs) { var A = class { field = require('./c.cjs'); }; new A(); }", 'static'],
    [
      "for (const x of xs) { var A = class { field = require('./c.cjs'); }; queue(() => new A()); }",
      'deferred',
    ],
    [
      "for (const x of xs) { var A = class { field = require('./c.cjs'); }; A = Other; new A(); }",
      'deferred',
    ],
    ["class A { field = require('./c.cjs'); } { let A; A = Other; } new A();", 'static'],
    ["let A = class { field = require('./c.cjs'); }; new A(); A = Other;", 'static'],
    ["class A { field = require('./c.cjs'); } A = new A();", 'static'],
    ["class A { field = require('./c.cjs'); } new A(A = Other);", 'static'],
    [
      "class A { field = require('./c.cjs'); } const later = () => { A = Other; }; new A();",
      'static',
    ],
    ["class A { field = require('./c.cjs'); } (() => { A = Other; })(); new A();", 'deferred'],
    ["class A { field = require('./c.cjs'); } for (A of [new A()]) {}", 'static'],
    ["class A { field = require('./c.cjs'); } for (A of types) new A();", 'deferred'],
    ["class A { field = require('./c.cjs'); } if (flag) A = Other; new A();", 'static'],
    ["class A { field = require('./c.cjs'); } if (flag) { A = Other; new A(); }", 'deferred'],
    ["class A { field = require('./c.cjs'); } for (; flag; A = Other) new A();", 'static'],
    ["class A { field = require('./c.cjs'); } A ??= Other; new A();", 'static'],
    ["class A { field = require('./c.cjs'); } A = class {}; new A();", 'deferred'],
    ["class A { field = require('./c.cjs'); } ({ A } = values); new A();", 'deferred'],
    ["let A = class B { field = require('./c.cjs'); static a = new B(); }; A = Other;", 'static'],
    ["class A { field = require('./c.cjs'); } class A {} new A();", 'deferred'],
    [
      "class A { field = require('./c.cjs'); } (async () => { await ready; new A(); })();",
      'deferred',
    ],
    ["class A { method() { require('./c.cjs'); } } new A();", 'deferred'],
    ["class A { constructor(public x = require('./c.cjs')) {} } new A(1);", 'deferred'],
    ["class A { constructor(readonly x = require('./c.cjs')) {} } new A();", 'static'],
    ["class A { constructor(public x = require('./c.cjs')) {} } new A({});", 'deferred'],
    ["class A { constructor(private x = require('./c.cjs')) {} } new A(-1);", 'deferred'],
    ["((x = require('./c.cjs')) => {})([]);", 'deferred'],
    ["((x = require('./c.cjs')) => {})(void 0);", 'static'],
    ["class A { constructor(private x = require('./c.cjs')) {} } new A(1); new A();", 'static'],
    ["class A { static field = require('./c.cjs'); }", 'static'],
    ["class A { [require('./c.cjs')] = 1; }", 'static'],
    ["class A { [require('./c.cjs')]() {} }", 'static'],
    ["function f() { return { [require('./c.cjs')]() {} }; }", 'deferred'],
    ["createRequire(import.meta.url)('./c.cjs');", 'static'],
    [
      "import { createRequire as make } from 'node:module'; const r = make(import.meta.url); r('./c.cjs');",
      'static',
    ],
    [
      "import { 'createRequire' as make } from 'module'; const r = make(import.meta.url); r('./c.cjs');",
      'static',
    ],
    ["const r = module.createRequire(import.meta.url); r('./c.cjs');", 'static'],
    ["import M from 'module'; M.createRequire(import.meta.url)('./c.cjs');", 'static'],
    [
      "import { Module as M } from 'node:module'; M?.['createRequire'](import.meta.url)('./c.cjs');",
      'static',
    ],
    ["const M = require('node:module'); M.createRequire(import.meta.url)('./c.cjs');", 'static'],
    ["import M = require('module'); M.createRequire(import.meta.url)('./c.cjs');", 'static'],
    [
      "const { createRequire: make } = require('module'); make(import.meta.url)('./c.cjs');",
      'static',
    ],
    [
      "const { Module: M } = require('module'); M.createRequire(import.meta.url)('./c.cjs');",
      'static',
    ],
    [
      "import * as M from 'node:module'; M.default.createRequire(import.meta.url)('./c.cjs');",
      'static',
    ],
    [
      "import * as M from 'node:module'; M.Module.createRequire(import.meta.url)('./c.cjs');",
      'static',
    ],
    [
      "import * as M from 'module'; (M as typeof M).createRequire(import.meta.url)('./c.cjs');",
      'static',
    ],
    ["require('module').createRequire(import.meta.url)('./c.cjs');", 'static'],
    ["(await import('node:module')).createRequire(import.meta.url)('./c.cjs');", 'static'],
    [
      "const r = make(import.meta.url); r('./c.cjs'); import { createRequire as make } from 'module';",
      'static',
    ],
    ["function f() { const r = createRequire(import.meta.url); return r('./c.cjs'); }", 'deferred'],
  ] as const)('classifies %s as %s', (text, kind) => {
    expect(imports(text).edges).toEqual([edge('a.ts', 'c.cts', kind)]);
  });

  // The loader must run during module initialization, even through nested
  // instance initializers. Its edge still counts for layers when deferred.
  it.each([
    ['do { A = class {}; } while (false); new A();', 'deferred'],
    ['do A = Other; while (flag); new A();', 'deferred'],
    ['do { new A(); A = Other; } while (false);', 'static'],
    ['do { if (flag) A = Other; } while (false); new A();', 'static'],
    ['do { if (flag) break; A = Other; } while (false); new A();', 'static'],
    ['do { A = Other; break; } while (false); new A();', 'deferred'],
    ['do { if (flag) continue; A = Other; } while ((new A(), false));', 'static'],
    ['do {} while ((A = Other, false)); new A();', 'deferred'],
    ['do { if (flag) break; } while ((A = Other, false)); new A();', 'static'],
    ['do { switch (flag) { case 1: break; } A = Other; } while (false); new A();', 'deferred'],
    [
      'outer: do { do { if (flag) continue outer; } while (false); A = Other; } while (false); new A();',
      'static',
    ],
    ['(() => { do { if (flag) return; A = Other; } while (false); })(); new A();', 'static'],
    ['(() => { do { return A = Other; } while (false); })(); new A();', 'deferred'],
    [
      'class B { constructor(n) { do { if (n) break; A = Other; new B(1); } while (false); } } new B(flag); new A();',
      'static',
    ],
    ['while (flag) A = Other; new A();', 'static'],
    ['while ((A = Other, false)) {} new A();', 'deferred'],
    ['(async () => { do { if (flag) await 0; A = Other; } while (false); })(); new A();', 'static'],
    [
      '(async () => { do { A = Other; if (flag) await 0; } while (false); })(); new A();',
      'deferred',
    ],
    ['(async () => { if (flag) for await (const x of xs) {} A = Other; })(); new A();', 'static'],
    ['(async () => { for await (const x of (A = Other, xs)) {} })(); new A();', 'deferred'],
    ['(async () => { await (A = Other); })(); new A();', 'deferred'],
    ['await (async () => { if (flag) await 0; A = Other; })(); new A();', 'deferred'],
    ['(async () => { await (async () => { await 0; A = Other; })(); })(); new A();', 'static'],
    [
      '(async () => { do { if (flag) { A = Other; break; } await 0; } while (false); new A(); })();',
      'deferred',
    ],
    ['class B { constructor() { new A(); } } new B();', 'static'],
    ['class B { child = new A(); } class C { b = new B(); } new C();', 'static'],
    ['class B { child = new A(); }', 'deferred'],
    ['class B { child = () => new A(); } new B();', 'deferred'],
    ['class B { constructor() { const A = class {}; new A(); } } new B();', 'deferred'],
    ['class B { child = new A(); } A = Other; new B();', 'deferred'],
    ['class B { child = new A(); } new B(); A = Other;', 'static'],
    ['class B { constructor() { A = Other; new A(); } } new B();', 'deferred'],
    ['class B { a = new A() } if (flag) { A = Other; new B(); } new B();', 'static'],
    ['class B { a = new A() } if (flag) { A = Other; new B(); } else new B();', 'static'],
    [
      'class B { a = new A() } class C { b = new B() } if (flag) { A = Other; new C(); } new C();',
      'static',
    ],
    [
      'class B extends Other { a = new A(); constructor(x = (A = Other)) { super(); } } new B();',
      'deferred',
    ],
    [
      'class B extends Other { a = new A(); constructor(x = (A = Other)) { super(); } } new B(1);',
      'static',
    ],
    ['class B { a = new A(); constructor(x = (A = Other)) {} } new B();', 'static'],
    ['class B { field = (A = Other); } if (flag) new B(); new B(); new A();', 'deferred'],
    [
      'class B { constructor(x = (A = Other)) { new A(); } } if (flag) new B(); new B(1);',
      'static',
    ],
    [
      'class B { constructor(x = (A = Other)) { new A(); } } class C extends B {} if (flag) new C(); new C(1);',
      'static',
    ],
    ['class B { constructor(x = new A()) {} } new B(1);', 'deferred'],
    ['class B { constructor(readonly x = new A()) {} } new B(1);', 'deferred'],
    ['class B { constructor(public A: typeof Other) { new A(); } } new B(Other);', 'deferred'],
    ['class B { constructor(private x = (A = Other)) { new A(); } } new B();', 'deferred'],
    ['class B { constructor(readonly x = (A = Other)) { new A(); } } new B(void 0);', 'deferred'],
    ['class B { constructor(public x = new A()) {} } new B(...args, 1);', 'static'],
    ['class B { constructor(x = new A()) {} } new B(1); new B();', 'static'],
    ['class B { constructor(x = new A()) {} } new B(...args);', 'static'],
    ['class B { constructor({ x = new A() } = {}) {} } new B();', 'static'],
    ['class B { constructor({ x = new A() } = (A = Other, {})) {} } new B();', 'deferred'],
    ['(([x = new A()] = []) => {})();', 'static'],
    ['(({ [new A()]: x } = {}) => {})();', 'static'],
    ['(({ x = new A() } = {}) => {})(...args);', 'static'],
    ['(({ x = new A() } = {}) => {})((A = Other, {}));', 'deferred'],
    ['class B extends A {} class C extends B {} new C();', 'static'],
    ['class B extends A { constructor() { super(); } } new B();', 'static'],
    ['class B extends A { constructor() { return {}; } } new B();', 'deferred'],
    ['class B extends A {} A = Other; new B();', 'static'],
    ['A = Other; class B extends A {} new B();', 'deferred'],
    ['class B extends A {} const later = () => new B();', 'deferred'],
    ['new (A as typeof A)();', 'static'],
    ['new (A!)();', 'static'],
    ['new (A satisfies typeof A)();', 'static'],
    ['((_x: unknown) => { A = Other; })(new A());', 'static'],
    ['((_x: unknown) => { new A(); })(A = Other);', 'deferred'],
    ['(async () => new A(await 0))();', 'deferred'],
    ['(async () => new A(false && await 0))();', 'static'],
    ['(async () => [await 0, new A()])();', 'deferred'],
    ['(async () => [new A(), await 0])();', 'static'],
    ['(async () => [flag && await 0, new A()])();', 'static'],
    ['(async () => consume(await 0, new A()))();', 'deferred'],
    ['(async () => consume?.(await 0, new A()))();', 'deferred'],
    ['(async () => { consume?.(await 0); new A(); })();', 'static'],
    ['(async () => { switch (await 0) { case 0: new A(); } })();', 'deferred'],
    ['(async () => { for (let n = await 0; n < 1; n++) new A(); })();', 'deferred'],
    ['(async () => { for (; flag; await 0) new A(); })();', 'static'],
    ['(async () => { const [x = new A()] = await ready; })();', 'deferred'],
    ['(async () => { await (async () => { await ready; new A(); })(); })();', 'deferred'],
    ['await (async () => { await (async () => { await ready; new A(); })(); })();', 'static'],
    ['(async () => ({ x: await 0, y: new A() }))();', 'deferred'],
    ['(async () => ((_x) => new A())(await 0))();', 'deferred'],
    ['await (async () => new A(await 0))();', 'static'],
  ] as const)('orders local construction in %s', (code, kind) => {
    const source = `let A = class { dep = require('./c.cjs'); }; ${code}`;
    expect(imports(source).edges).toEqual([edge('a.ts', 'c.cts', kind)]);
  });

  it('follows long and cyclic construction chains with bounded stack use', () => {
    const chain = Array.from({ length: 5000 }, (_, i) => `class C${i} { next = new C${i + 1}(); }`);
    chain.push("class C5000 { dep = require('./c.cjs'); next = new C0(); } new C0();");
    expect(imports(chain.join('\n')).edges).toEqual([edge('a.ts', 'c.cts')]);
  });

  it('bounds branching construction without losing the shared load', () => {
    // Each level reaches the same child with and without a different write.
    const chain = Array.from(
      { length: 32 },
      (_, i) => `
      let A${i} = class {};
      class C${i} {
        constructor() {
          if (flag) { A${i} = Other; new C${i + 1}(); }
          new A${i}();
          new C${i + 1}();
        }
      }`,
    );
    chain.push("class C32 { dep = require('./c.cjs'); } new C0();");
    expect(imports(chain.join('\n')).edges).toEqual([edge('a.ts', 'c.cts')]);
  });

  it('resolves a constructed field with deep loader and string chains without recursion', () => {
    const receiver = 'module' + '.Module'.repeat(15_000);
    const specifier = "'./'" + " + ''".repeat(15_000) + " + 'c.cjs'";
    const source = `class A { field = ${receiver}.createRequire(import.meta.url)(${specifier}); } new A();`;
    expect(imports(source).edges).toEqual([edge('a.ts', 'c.cts')]);
  });

  it('keeps deep computed calls and table keys distinct in unresolved diagnostics', () => {
    const key = 'config' + '.value'.repeat(15_000);
    const call = `require(${key})`;
    const text = `${call}; const loaders = { [${key}]: () => import( /* chunk */ entry ) };`;
    const { sites } = parseImportSites('a.ts', text);
    expect(sites.map((site) => site.specifier)).toEqual([call, `[${key}] import(entry)`]);
  });

  it('follows createRequire only when it comes from node:module', () => {
    const text =
      "import { createRequire as make } from './b.js'; const r = make(import.meta.url); r('./c.cjs');";
    expect(imports(text).edges).toEqual([edge('a.ts', 'b.ts')]);
  });

  it.each([
    "module.createRequire.createRequire(import.meta.url)('./c.cjs');",
    "const r = registry.createRequire(); r(name); r('./c.cjs');",
    "registry?.['createRequire']?.(import.meta.url)?.('./c.cjs');",
    "import * as module from 'other'; module.createRequire(import.meta.url)(name);",
    "import { createRequire } from 'other'; createRequire(import.meta.url)(name);",
    'const module = registry; module.createRequire(import.meta.url)(name);',
    "const { createRequire } = require('other'); createRequire(import.meta.url)(name);",
    'function createRequire() { return registry; } createRequire()(name);',
    "import { type createRequire } from 'node:module'; createRequire()(name);",
  ])('ignores unrelated loader names in %s', (text) => {
    const { edges, unresolvedSpecifiers } = imports(text);
    expect(edges).toEqual([]);
    expect(unresolvedSpecifiers).toEqual([]);
  });

  it('still reports computed targets reached through a Node module alias', () => {
    const text =
      "import * as M from 'node:module'; const r = M.createRequire(import.meta.url); r(name);";
    expect(imports(text).unresolvedSpecifiers).toEqual([COMPUTED_REQUIRE]);
  });

  it('leaves createRequire behind a dynamic key alone', () => {
    const text =
      "import * as mod from 'node:module'; const r = mod[key](import.meta.url); r('./c.cjs');";
    expect(imports(text).edges).toEqual([]);
  });

  it('deduplicates by target and kind but keeps each unresolved call for the editor', () => {
    const result = imports(`
      require('./c.cjs');
      require('./c.cjs');
      class A { field = require('./c.cjs'); }
      import(name); import(name); require(target); require?.(target);
    `);
    expect(result.edges).toEqual([edge('a.ts', 'c.cts'), edge('a.ts', 'c.cts', 'deferred')]);
    expect(result.unresolvedSpecifiers).toEqual([
      COMPUTED_IMPORT,
      COMPUTED_IMPORT,
      COMPUTED_REQUIRE,
      COMPUTED_REQUIRE,
    ]);
  });
});

describe('scanSourceImports', () => {
  let root = '';
  let scanned: ReturnType<typeof scanSourceImports>;
  beforeAll(() => {
    root = writeImportGraphFixture();
    scanned = scanSourceImports(root);
  });
  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('shares one disk snapshot across a lint batch and refreshes it for an editor pass', () => {
    const batch = diskGraph(root, 'batch');
    expect(diskGraph(root, 'batch')).toBe(batch);
    expect(diskGraph(root)).not.toBe(batch);
  });

  // A name filter can collect this suite and skip both hooks (#4838).
  const rootAtCollection = root;
  it('creates the fixture only when the suite runs', () => {
    expect(rootAtCollection).toBeFalsy();
    expect(root).toBeTruthy();
  });

  it('classifies static, type-only and deferred imports', () => {
    const kinds = Object.fromEntries(
      scanned.edges.filter((e) => e.source === 'main.ts').map((e) => [e.target, e.kind]),
    );
    expect(kinds).toEqual({
      'v.ts': 'static',
      't.ts': 'type-only',
      'ti.ts': 'type-only',
      'mix.ts': 'static',
      'n.ts': 'static',
      'r.ts': 'static',
      'rt.ts': 'type-only',
      'ta.ts': 'type-only',
      'esm.mts': 'static',
      'cjsm.cts': 'static',
      'dir/index.ts': 'static',
      'comp/index.tsx': 'static',
      'd.ts': 'deferred',
      'i.ts': 'type-only',
      'req.ts': 'type-only',
      'bare.ts': 'type-only',
      'amb.d.ts': 'type-only',
      'explicit.ts': 'type-only',
      'table.json': 'static',
    });
  });

  it('skips shadowed declarations and treats other declaration imports as type-only', () => {
    expect(scanned.files).toContain('decl.d.ts');
    expect(scanned.files).not.toContain('pair.d.ts');
    expect(scanned.edges.filter((e) => e.source === 'decl.d.ts')).toEqual([
      edge('decl.d.ts', 'v.ts', 'type-only'),
    ]);
  });

  it('identifies unresolved loads by expression, including repeated calls', () => {
    expect(scanned.unresolved).toEqual([
      'broken.ts: ./missing.js',
      'broken.ts: ./v',
      'broken.ts: ./absent.json',
      'cjs/use.cts: ./types',
      'computed.ts: import(name)',
      'computed.ts: require(first)',
      'computed.ts: require(first)',
      'computed.ts: require(second)',
    ]);
  });

  it('finds a violation and cycle through an .mjs import with a .ts sibling', () => {
    expect(findLayerViolations(scanned.edges, LOWER_LAYER, UPPER_LAYERS).map(describeEdge)).toEqual(
      ['neutral/bridge.mts -> cli/run.ts (static)', 'utils/far.ts -> server/api.ts (static)'],
    );
    expect(findInitializationCycles(scanned.edges)).toEqual([
      ['cli/run.ts', 'core/entry.ts', 'neutral/bridge.mts', 'cli/run.ts'],
    ]);
  });

  it('checks package-local CommonJS assets outside src without accepting missing files or directories', () => {
    const tree = writeImportGraphFixture({
      'pkg/src/cli/entry.ts': `
        require('../../hooks/run.cjs');
        require('../../hooks/missing.cjs');
        require('../../hooks/dir.cjs');
        require('../../../outside.cjs');
        require('./unchecked.cjs');
        require('../../src/cli/unchecked.cjs');
      `,
      'pkg/hooks/run.cjs': 'module.exports = {};',
      'pkg/hooks/dir.cjs/index.js': '',
      'outside.cjs': '',
      'pkg/src/cli/unchecked.cjs': '',
    });
    try {
      const src = path.join(tree, 'pkg/src');
      const { edges, unresolved } = scanSourceImports(src);
      expect(edges).toEqual([edge('cli/entry.ts', '../hooks/run.cjs')]);
      expect(unresolved).toEqual([
        'cli/entry.ts: ../../hooks/missing.cjs',
        'cli/entry.ts: ../../hooks/dir.cjs',
        'cli/entry.ts: ../../../outside.cjs',
        'cli/entry.ts: ./unchecked.cjs',
        'cli/entry.ts: ../../src/cli/unchecked.cjs',
      ]);
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });

  it('resolves CommonJS JSON indexes in an isolated NodeNext fixture', () => {
    const tree = writeImportGraphFixture({
      'a.cts': "require('./pkg'); require('./assets');",
      'pkg/package.json': JSON.stringify({ main: './data' }),
      'pkg/data/index.json': '{}',
      'assets/index.json': '{}',
    });
    try {
      const config = (file: string) => JSON.parse(readFileSync(path.join(tree, file), 'utf8'));
      expect(config('package.json').type).toBe('module');
      expect(config('tsconfig.json').compilerOptions.module).toBe('nodenext');
      expect(scanSourceImports(tree)).toEqual({
        files: ['a.cts'],
        edges: [edge('a.cts', 'pkg/data/index.json'), edge('a.cts', 'assets/index.json')],
        unresolved: [],
      });
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'a CommonJS directory through its package.json main before its index',
      {
        'core/a.cts': "require('../pkg');",
        'pkg/package.json': JSON.stringify({ main: './entry.js' }),
        'pkg/index.ts': '',
        'pkg/entry.ts': "require('../server/b.cjs');",
        'server/b.cts': "require('../core/a.cjs');",
      },
      ['pkg/entry.ts -> server/b.cts (static)'],
      ['core/a.cts', 'pkg/entry.ts', 'server/b.cts', 'core/a.cts'],
    ],
    [
      'a CommonJS directory index when package.json main is missing',
      {
        'core/a.cts': "require('../pkg');",
        'pkg/package.json': JSON.stringify({ main: './missing.js' }),
        'pkg/index.ts': "require('../server/b.cjs');",
        'server/b.cts': "require('../core/a.cjs');",
      },
      ['pkg/index.ts -> server/b.cts (static)'],
      ['core/a.cts', 'pkg/index.ts', 'server/b.cts', 'core/a.cts'],
    ],
    [
      'createRequire read by a literal bracket key',
      {
        'core/a.ts':
          "import * as mod from 'node:module'; const r = mod['createRequire'](import.meta.url); r('../cli/run.js');",
        'cli/run.ts': "import '../core/a.js';",
      },
      ['core/a.ts -> cli/run.ts (static)'],
      ['cli/run.ts', 'core/a.ts', 'cli/run.ts'],
    ],
  ])('finds the violation and cycle through %s', (_name, files, violations, cycle) => {
    const tree = writeImportGraphFixture(files);
    try {
      const { edges, unresolved } = scanSourceImports(tree);
      expect(unresolved).toEqual([]);
      expect(findLayerViolations(edges, LOWER_LAYER, UPPER_LAYERS).map(describeEdge)).toEqual(
        violations,
      );
      expect(findInitializationCycles(edges)).toEqual([cycle]);
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });

  it('lists and resolves the same TypeScript files as tsc', () => {
    const tscBin = path.resolve(__dirname, '../../node_modules/typescript/lib/tsc.js');
    const output = execFileSync(
      process.execPath,
      [tscBin, '-p', root, '--traceResolution', '--listFilesOnly'],
      { encoding: 'utf8' },
    );
    // path.relative handles Windows drive-letter case and forward slashes in compiler output.
    const relative = (file: string) => path.relative(root, file).split(path.sep).join('/');
    const included: string[] = [];
    const pairs = new Set<string>();
    let from = '';
    for (const line of output.split(/\r?\n/)) {
      if (path.isAbsolute(line) && SOURCE_FILE.test(line)) {
        const file = relative(line);
        if (!file.startsWith('../') && !path.isAbsolute(file)) included.push(file);
      }
      const resolving = /^======== Resolving module '(\..*)' from '(.*)'\. ========$/.exec(line);
      if (resolving) from = relative(resolving[2]);
      const resolved = /^======== Module name '\..*' was successfully resolved to '(.*)'\./.exec(
        line,
      );
      if (resolved) pairs.add(`${from} -> ${relative(resolved[1])}`);
    }
    expect(pairs.size).toBeGreaterThan(10);
    included.sort(compareCodeUnits);
    expect(scanned.files).toEqual(included);
    expect(new Set(scanned.edges.map((e) => `${e.source} -> ${e.target}`))).toEqual(pairs);
  });
});
