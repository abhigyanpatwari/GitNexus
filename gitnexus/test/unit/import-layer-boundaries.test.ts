import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BASELINE_COMPUTED_IMPORTS,
  BASELINE_INITIALIZATION_CYCLES,
  BASELINE_LAYER_VIOLATIONS,
  LOWER_LAYER,
  UPPER_LAYERS,
} from '../../tools/import-graph/import-boundary-baseline.js';
import {
  describeCycle,
  describeEdge,
  findInitializationCycles,
  findLayerViolations,
  scanSourceImports,
  SOURCE_FILE,
  type SourceImport,
} from '../../tools/import-graph/source-import-graph.js';
import { writeImportGraphFixture } from '../../tools/import-graph/import-graph-fixture.js';

const srcRoot = path.resolve(__dirname, '../../src');
const scan = scanSourceImports(srcRoot);
const { edges } = scan;

const edge = (source: string, target: string, kind: SourceImport['kind'] = 'static') => ({
  source,
  target,
  kind,
});

/**
 * What is in `actual` but not `accepted`, and what `accepted` lists that no
 * longer exists. Counts occurrences, so a second identical entry is still new.
 */
function diffBaseline(actual: readonly string[], accepted: readonly string[]) {
  const remaining = new Map<string, number>();
  for (const entry of accepted) remaining.set(entry, (remaining.get(entry) ?? 0) + 1);
  const added: string[] = [];
  for (const entry of actual) {
    const left = remaining.get(entry) ?? 0;
    if (left > 0) remaining.set(entry, left - 1);
    else added.push(entry);
  }
  const stale = [...remaining].flatMap(([entry, left]) => Array<string>(left).fill(entry));
  return { added, stale };
}

describe('import layer boundaries', () => {
  it('keeps core from importing cli, mcp or server beyond the baseline', () => {
    const actual = findLayerViolations(edges, LOWER_LAYER, UPPER_LAYERS).map(describeEdge);
    const { added } = diffBaseline(actual, BASELINE_LAYER_VIOLATIONS);
    expect(added, 'new core -> cli/mcp/server imports; move the shared code into core').toEqual([]);
  });

  it('has no layer baseline entry that was already fixed', () => {
    const actual = findLayerViolations(edges, LOWER_LAYER, UPPER_LAYERS).map(describeEdge);
    const { stale } = diffBaseline(actual, BASELINE_LAYER_VIOLATIONS);
    expect(stale, 'fixed; delete these lines from import-boundary-baseline.ts').toEqual([]);
  });

  it('adds no static initialization cycle beyond the baseline', () => {
    const { added, stale } = diffBaseline(
      findInitializationCycles(edges).map(describeCycle),
      BASELINE_INITIALIZATION_CYCLES,
    );
    expect(added, 'new static import cycles; break the cycle or import lazily').toEqual([]);
    expect(stale, 'fixed; delete these lines from import-boundary-baseline.ts').toEqual([]);
  });

  it('scans the real sources completely, with every import kind present', () => {
    // A scanner that silently finds nothing, or drops imports, would pass every check above.
    expect(scan.files.length).toBeGreaterThan(0);
    const { added, stale } = diffBaseline(scan.unresolved, BASELINE_COMPUTED_IMPORTS);
    expect(added, 'imports the scan cannot follow; use a literal relative path').toEqual([]);
    expect(stale, 'fixed; delete these lines from import-boundary-baseline.ts').toEqual([]);
    expect(edges.length).toBeGreaterThan(1000);
    for (const kind of ['static', 'deferred', 'type-only'] as const) {
      expect(
        edges.some((e) => e.kind === kind),
        `no ${kind} imports found`,
      ).toBe(true);
    }
  });
});

/** The gate as the real-source tests apply it: what is new against a baseline. */
const newViolations = (found: readonly SourceImport[], baseline: readonly string[]) =>
  diffBaseline(found.map(describeEdge), baseline).added;

describe('baseline gate on synthetic graphs', () => {
  const baseline = ['core/a.ts -> mcp/old.ts (static)'];
  const baselinedEdge = edge('core/a.ts', 'mcp/old.ts');

  it('fails on a new direct core -> upper edge', () => {
    const added = edge('core/a.ts', 'cli/new.ts');
    expect(
      newViolations(findLayerViolations([baselinedEdge, added], 'core', UPPER_LAYERS), baseline),
    ).toEqual([describeEdge(added)]);
  });

  it('fails on a new transitive edge, even when type-only or deferred', () => {
    const hop = edge('utils/u.ts', 'server/s.ts', 'type-only');
    const found = findLayerViolations(
      [baselinedEdge, edge('core/a.ts', 'utils/u.ts', 'deferred'), hop],
      'core',
      UPPER_LAYERS,
    );
    expect(newViolations(found, baseline)).toEqual([describeEdge(hop)]);
  });

  it('fails on a second identical entry when the baseline lists it once', () => {
    const entry = 'cli/w.ts: <computed import()>';
    expect(diffBaseline([entry, entry], [entry]).added).toEqual([entry]);
  });

  it('fails on a new static cycle', () => {
    const cycles = findInitializationCycles([
      edge('a.ts', 'b.ts'),
      edge('b.ts', 'a.ts'),
      edge('x.ts', 'y.ts'),
      edge('y.ts', 'x.ts'),
    ]).map(describeCycle);
    expect(diffBaseline(cycles, ['a.ts > b.ts > a.ts']).added).toEqual(['x.ts > y.ts > x.ts']);
  });

  it('passes a cycle closed by a type-only or deferred import', () => {
    for (const kind of ['type-only', 'deferred'] as const) {
      expect(findInitializationCycles([edge('x.ts', 'y.ts'), edge('y.ts', 'x.ts', kind)])).toEqual(
        [],
      );
    }
  });

  it('fails when the cycle search cannot finish', () => {
    // Every pair of 10 files imports each other: far more elementary cycles than the search cap.
    const files = Array.from({ length: 10 }, (_, i) => `f${i}.ts`);
    const complete = files.flatMap((a) => files.filter((b) => b !== a).map((b) => edge(a, b)));
    expect(() => findInitializationCycles(complete)).toThrow(/cycle search was/);
  });
});

describe('findLayerViolations', () => {
  it('reports a direct import from the lower layer', () => {
    const direct = edge('core/a.ts', 'mcp/b.ts');
    expect(findLayerViolations([direct], 'core', ['mcp'])).toEqual([direct]);
  });

  it('reports a transitive import through a neutral layer, on its last hop', () => {
    const hop = edge('utils/shared.ts', 'cli/c.ts');
    const reported = findLayerViolations([edge('core/a.ts', 'utils/shared.ts'), hop], 'core', [
      'cli',
    ]);
    expect(reported).toEqual([hop]);
  });

  it('ignores upper-layer files that core never reaches', () => {
    const unrelated = edge('server/a.ts', 'mcp/b.ts');
    expect(findLayerViolations([unrelated], 'core', ['mcp', 'server'])).toEqual([]);
  });

  it('does not follow edges out of an upper layer', () => {
    const edgesOut = [edge('core/a.ts', 'mcp/b.ts'), edge('mcp/b.ts', 'cli/c.ts')];
    expect(findLayerViolations(edgesOut, 'core', ['mcp', 'cli'])).toEqual([edgesOut[0]]);
  });
});

describe('scanSourceImports', () => {
  const root = writeImportGraphFixture();
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('classifies static, type-only and deferred imports', () => {
    const kinds = Object.fromEntries(
      scanSourceImports(root)
        .edges.filter((e) => e.source === 'main.ts')
        .map((e) => [e.target, e.kind]),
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

  it('scans declaration files, with their imports type-only', () => {
    const scanned = scanSourceImports(root);
    expect(scanned.files).toContain('decl.d.ts');
    expect(scanned.files).not.toContain('pair.d.ts');
    expect(scanned.edges.filter((e) => e.source === 'decl.d.ts')).toEqual([
      edge('decl.d.ts', 'v.ts', 'type-only'),
    ]);
  });

  it('reports relative and computed imports it cannot resolve', () => {
    expect(scanSourceImports(root).unresolved).toEqual([
      'broken.ts: ./missing.js',
      'broken.ts: ./v',
      'broken.ts: ./absent.json',
      'cjs/use.cts: ./types',
      'computed.ts: <computed import()>',
    ]);
  });

  it('catches a layer violation and cycle through an .mjs import with a .ts sibling', () => {
    const scanned = scanSourceImports(root);
    expect(findLayerViolations(scanned.edges, 'core', ['cli']).map(describeEdge)).toEqual([
      'neutral/bridge.mts -> cli/run.ts (static)',
    ]);
    expect(findInitializationCycles(scanned.edges).map(describeCycle)).toEqual([
      expect.stringMatching(/core\/entry\.ts > neutral\/bridge\.mts > cli\/run\.ts/),
    ]);
  });

  it('counts a relative require() as a static import', () => {
    // Outside the shared fixture: tsc does not resolve require() calls in TS files.
    const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'import-require-')));
    try {
      mkdirSync(path.join(dir, 'core'));
      mkdirSync(path.join(dir, 'server'));
      writeFileSync(path.join(dir, 'core', 'a.cts'), "const b = require('../server/b.cjs');");
      writeFileSync(
        path.join(dir, 'server', 'b.cts'),
        "const a = require('../core/a.cjs');\nexport const later = () => require('../core/late.cjs');",
      );
      writeFileSync(path.join(dir, 'core', 'late.cts'), '');
      // An immediately called function runs at load time: still static.
      writeFileSync(path.join(dir, 'core', 'boot.cts'), "(() => require('../server/b.cjs'))();");
      writeFileSync(path.join(dir, 'core', 'opt.cts'), "(() => require('../server/b.cjs'))?.();");
      const { edges: found } = scanSourceImports(dir);
      // A require() inside a function runs later, like import().
      expect(found).toEqual([
        edge('core/a.cts', 'server/b.cts'),
        edge('core/boot.cts', 'server/b.cts'),
        edge('core/opt.cts', 'server/b.cts'),
        edge('server/b.cts', 'core/a.cts'),
        edge('server/b.cts', 'core/late.cts', 'deferred'),
      ]);
      expect(findInitializationCycles(found).map(describeCycle)).toEqual([
        'core/a.cts > server/b.cts > core/a.cts',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('follows createRequire aliases, defers instance fields and flags computed requires', () => {
    const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'import-require-')));
    try {
      mkdirSync(path.join(dir, 'core'));
      mkdirSync(path.join(dir, 'server'));
      writeFileSync(path.join(dir, 'server', 'b.cts'), '');
      writeFileSync(
        path.join(dir, 'core', 'alias.ts'),
        "import { createRequire } from 'node:module';\nconst _require = createRequire(import.meta.url);\n_require('../server/b.cjs');\ncreateRequire(import.meta.url)('../server/b.cjs');",
      );
      // An instance field runs when the class is constructed; a static one, at load time.
      writeFileSync(
        path.join(dir, 'core', 'fields.cts'),
        "class A { dep = require('../server/b.cjs'); static now = require('../server/b.cjs'); }",
      );
      writeFileSync(
        path.join(dir, 'core', 'lazy.cts'),
        "class A { dep = require('../server/b.cjs'); }",
      );
      // A computed field key runs where the class is defined.
      writeFileSync(
        path.join(dir, 'core', 'key.cts'),
        "class A { [require('../server/b.cjs')] = 1; }",
      );
      writeFileSync(
        path.join(dir, 'core', 'inner.ts'),
        "import { createRequire } from 'node:module';\nexport function f() {\n  const r = createRequire(import.meta.url);\n  return r('../server/b.cjs');\n}",
      );
      writeFileSync(
        path.join(dir, 'core', 'computed.cts'),
        "const target = '../server/b.cjs';\nrequire(target);",
      );
      const scanned = scanSourceImports(dir);
      expect(scanned.edges).toEqual([
        edge('core/alias.ts', 'server/b.cts'),
        edge('core/fields.cts', 'server/b.cts', 'deferred'),
        edge('core/fields.cts', 'server/b.cts'),
        edge('core/inner.ts', 'server/b.cts', 'deferred'),
        edge('core/key.cts', 'server/b.cts'),
        edge('core/lazy.cts', 'server/b.cts', 'deferred'),
      ]);
      expect(scanned.unresolved).toEqual(['core/computed.cts: <computed require()>']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('agrees with the TypeScript compiler', () => {
    // The scanner re-implements module resolution; tsc is the reference it must match.
    const tscBin = path.resolve(__dirname, '../../node_modules/typescript/lib/tsc.js');
    // tsc prints forward slashes and may change the drive-letter case on Windows;
    // path.relative accepts both slashes there and compares the drive case-insensitively.
    const relative = (file: string) => path.relative(root, file).split(path.sep).join('/');
    const insideRoot = (file: string) => {
      const rel = path.relative(root, file);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    const tsc = (...args: string[]): string[] => {
      writeFileSync(
        path.join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'nodenext',
            noEmit: true,
            allowImportingTsExtensions: true,
            resolveJsonModule: true,
            jsx: 'preserve',
            types: [],
          },
          include: ['**/*'],
        }),
      );
      const run = spawnSync(process.execPath, [tscBin, '-p', root, ...args], { encoding: 'utf8' });
      if (run.error) throw run.error;
      return run.stdout.split(/\r?\n/);
    };

    it('resolves every relative import to the file tsc picks', () => {
      const pairs = new Set<string>();
      let from = '';
      for (const line of tsc('--traceResolution')) {
        const resolving = /^======== Resolving module '(\..*)' from '(.*)'\. ========$/.exec(line);
        if (resolving) from = relative(resolving[2]);
        const resolved = /^======== Module name '\..*' was successfully resolved to '(.*)'\./.exec(
          line,
        );
        if (resolved) pairs.add(`${from} -> ${relative(resolved[1])}`);
      }
      const scanned = new Set(
        scanSourceImports(root).edges.map((e) => `${e.source} -> ${e.target}`),
      );
      expect(pairs.size).toBeGreaterThan(10);
      expect([...scanned].sort()).toEqual([...pairs].sort());
    });

    it('scans every TypeScript file tsc includes', () => {
      const included = tsc('--listFilesOnly')
        .filter(insideRoot)
        .map(relative)
        .filter((file) => SOURCE_FILE.test(file));
      expect(scanSourceImports(root).files).toEqual(included.sort());
    });
  });
});
