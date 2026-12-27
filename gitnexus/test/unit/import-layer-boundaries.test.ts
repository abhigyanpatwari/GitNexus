import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BASELINE_INITIALIZATION_CYCLES,
  BASELINE_LAYER_VIOLATIONS,
  BASELINE_UNRESOLVED,
  LOWER_LAYER,
  UPPER_LAYERS,
} from '../../tools/import-graph/import-boundary-baseline.js';
import {
  COMPUTED_IMPORT,
  COMPUTED_REQUIRE,
  describeCycle,
  describeEdge,
  findInitializationCycles,
  findLayerViolations,
  importsOfFile,
  scanSourceImports,
  SOURCE_FILE,
  type SourceImport,
} from '../../tools/import-graph/source-import-graph.js';
import { writeImportGraphFixture } from '../fixtures/import-graph-fixture.js';

const edge = (source: string, target: string, kind: SourceImport['kind'] = 'static') => ({
  source,
  target,
  kind,
});

// A sorted array diff shows new (+) and stale (-) entries, including duplicate calls.
function expectBaseline(actual: readonly string[], accepted: readonly string[], fix: string) {
  expect(
    [...actual].sort(),
    `+ ${fix}\n- Remove fixed entries from import-boundary-baseline.ts`,
  ).toEqual([...accepted].sort());
}

describe('import layer boundaries in gitnexus/src', () => {
  const { files, edges, unresolved } = scanSourceImports(path.resolve(__dirname, '../../src'));

  it('scans real sources and accounts for every unresolved load', () => {
    expect(files.length).toBeGreaterThan(0);
    expect(edges.length).toBeGreaterThan(1000);
    expect(new Set(edges.map((e) => e.kind))).toEqual(new Set(['static', 'deferred', 'type-only']));
    expectBaseline(unresolved, BASELINE_UNRESOLVED, 'Use a resolvable literal import.');
  });

  it('keeps core independent of cli, mcp and server', () => {
    const violations = findLayerViolations(edges, LOWER_LAYER, UPPER_LAYERS);
    expectBaseline(
      violations.map(describeEdge),
      BASELINE_LAYER_VIOLATIONS,
      'Move shared code below the interface layer.',
    );
  });

  it('prevents new static initialization cycles', () => {
    expectBaseline(
      findInitializationCycles(edges).map(describeCycle),
      BASELINE_INITIALIZATION_CYCLES,
      'Break the cycle or load the dependency lazily.',
    );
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
    ["(async () => { if (flag) { await ready; require('./b.js'); } })();", 'deferred'],
    ["(async () => { for await (const x of xs) require('./b.js'); })();", 'deferred'],
    ["(async () => (await ready, require('./b.js')))();", 'static'],
    ["(async () => { await require('./b.js'); })();", 'static'],
    ["(async () => { const f = async () => { await ready; }; require('./b.js'); })();", 'static'],
    ["await (async () => { await ready; require('./b.js'); })();", 'static'],
    ["(function* () { yield require('./b.js'); })();", 'deferred'],
    ["class A { @(require('./b.js').decorate) method() {} }", 'static'],
    ["function f() { class A { @(require('./b.js').decorate) method() {} } }", 'deferred'],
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
    ["function f() { const r = createRequire(import.meta.url); return r('./c.cjs'); }", 'deferred'],
  ] as const)('classifies %s as %s', (text, kind) => {
    expect(imports(text).edges).toEqual([edge('a.ts', 'c.cts', kind)]);
  });

  it('follows createRequire only when it comes from node:module', () => {
    const text =
      "import { createRequire as make } from './b.js'; const r = make(import.meta.url); r('./c.cjs');";
    expect(imports(text).edges).toEqual([edge('a.ts', 'b.ts')]);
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
  const root = writeImportGraphFixture();
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const scanned = scanSourceImports(root);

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
    expect(scanned.files).toEqual(included.sort());
    expect(new Set(scanned.edges.map((e) => `${e.source} -> ${e.target}`))).toEqual(pairs);
  });
});
