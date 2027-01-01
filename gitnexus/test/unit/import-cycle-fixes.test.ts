import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi, type TestContext } from 'vitest';
import { gitExecutableAbsolute } from '../../src/storage/git.js';
import { writeImportGraphFixture } from '../fixtures/import-graph-fixture.js';
import { planCycleFixes } from '../../tools/import-graph/cycle-fixes.js';
import { extractionPatch, previewExtraction } from '../../tools/import-graph/extract-cycle.js';
import {
  findInitializationCycles,
  scanSourceImports,
  type SourceImport,
} from '../../tools/import-graph/source-import-graph.js';

const fixture = {
  'a.ts': "import { double as f } from './b.js';\nexport function run() { return f(3); }\n",
  'b.ts': [
    "import { run } from './a.js';",
    '/** Twice the input. */',
    'export function double(n: number) { return 2 * n; }',
    'export function check() { return run() === double(3); }',
    '',
  ].join('\n'),
};

function project(t: TestContext, files: Record<string, string>) {
  const dir = writeImportGraphFixture(files);
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it('drops a redundant cut when two other edges already break all four cycles', () => {
  const cycles = [
    ['a', 'b', 'c', 'a'],
    ['a', 'b', 'd', 'a'],
    ['a', 'c', 'a'],
    ['a', 'd', 'a'],
  ];
  for (const order of [cycles, [...cycles].reverse()]) {
    const plan = planCycleFixes(order, new Map(), '.', new Set());
    for (const cycle of cycles) {
      expect(plan.cycles.get(cycle)).toMatchObject({ source: cycle.at(-2), target: 'a' });
    }
  }
});

it('breaks five overlapping cycles at the two imports back to a', () => {
  // Cutting a -> c helps two long cycles but neither two-file cycle.
  const cycles = ['aba', 'abda', 'acba', 'acbda', 'ada'].map((cycle) => [...cycle]);
  const plan = planCycleFixes(cycles, new Map(), '.', new Set());
  const cuts = new Set([...plan.cycles.values()].map(({ source, target }) => source + target));
  expect(cuts).toEqual(new Set(['ba', 'da']));
});

// Independent check for tiny graphs. A graph with a cycle cannot be
// emptied by repeatedly removing vertices that have no outgoing edges.
function cyclic(edges: readonly SourceImport[]) {
  while (edges.length) {
    const sources = new Set(edges.map((edge) => edge.source));
    const rest = edges.filter((edge) => sources.has(edge.target));
    if (rest.length === edges.length) return true;
    edges = rest;
  }
  return false;
}

it('breaks every cycle without a redundant cut in all 512 directed three-file graphs', () => {
  const files = ['a', 'b', 'c'];
  const possible = files.flatMap((source) =>
    files.map((target) => ({ source, target, kind: 'static' as const })),
  );
  for (let mask = 0; mask < 2 ** possible.length; mask++) {
    const edges = possible.filter((_, i) => mask & (1 << i));
    const cycles = findInitializationCycles(edges);
    const plan = planCycleFixes(cycles, new Map(), '.', new Set());
    const cuts = [...new Set(plan.cycles.values())];
    const remaining = edges.filter(
      (edge) => !cuts.some((cut) => cut.source === edge.source && cut.target === edge.target),
    );
    expect(cyclic(remaining)).toBe(false);
    for (const { source, target } of cuts) {
      expect(cyclic([...remaining, { source, target, kind: 'static' }])).toBe(true);
    }
  }
});

it('extracts an independent function once and preserves the old export and local alias', (t) => {
  const root = project(t, fixture);
  const changes = previewExtraction(root);
  expect(readFileSync(path.join(root, 'b.ts'), 'utf8')).toBe(fixture['b.ts']);
  expect(changes.get('a.ts')).toContain("import { double as f } from './b-shared.js'");
  expect(changes.get('b.ts')).toContain("import { double } from './b-shared.js'");
  expect(changes.get('b.ts')).toContain('export { double };');
  expect(changes.get('b.ts')).not.toContain('function double(');
  expect(changes.get('b-shared.ts')).toContain('/** Twice the input. */\nexport function double(');
  const after = project(t, { ...fixture, ...Object.fromEntries(changes) });
  const graph = scanSourceImports(after);
  expect(graph.unresolved).toEqual([]);
  expect(findInitializationCycles(graph.edges)).toEqual([]);
  expect(previewExtraction(after).size).toBe(0);
});

it.for(['\n', '\r\n'])('moves the type import and its %j line ending together', (eol, t) => {
  const body = fixture['b.ts'].replace('function double(n: number)', 'const double = (n: N) =>');
  const root = project(t, {
    ...fixture,
    'type.ts': 'export type N = number;',
    'b.ts': ("import { type N } from './type.js';\n" + body).replaceAll('\n', eol),
  });
  const changes = previewExtraction(root);
  expect(changes.get('b-shared.ts')).toContain("import type { N } from './type.js';" + eol);
  expect(changes.get('b.ts')).toMatch(/^import \{ run \}/);
  expect(changes.get('b.ts')).not.toContain('./type.js');
});

it('keeps an arrow unavailable until its declaring module runs', (t) => {
  // Enter through b. The body of a runs before b initializes double.
  const root = project(t, {
    'a.ts': fixture['a.ts'] + 'export const first = run();',
    'b.ts': fixture['b.ts'].replace('function double(n: number)', 'const double = (n: number) =>'),
  });
  expect(previewExtraction(root).size).toBe(0);
});

it('keeps a transitive constant initialized before an observer on an overlapping cycle', (t) => {
  // Enter through a. B loads c before the observer can call run and read n.
  const root = project(t, {
    'a.ts': [
      "import { double } from './b.js';",
      "import './observer.js';",
      "import { n } from './c.js';",
      'export function run() { return double(n); }',
    ].join('\n'),
    'b.ts': [
      "import { n } from './c.js';",
      'export function double(x: number) { return 2 * x; }',
      'export function check() { return n; }',
    ].join('\n'),
    'c.ts':
      "import { run } from './a.js'; export const n = 3; export function other() { return run(); }",
    'observer.ts': "import { run } from './a.js'; export const first = run();",
  });
  expect(previewExtraction(root).size).toBe(0);
});

it('does not silently change the resolution mode of a moved type import', (t) => {
  const root = project(t, {
    ...fixture,
    'b.ts':
      "import type { N } from 'platform' with { 'resolution-mode': 'require' };\n" +
      fixture['b.ts'].replace('n: number', 'n: N'),
  });
  expect(previewExtraction(root).size).toBe(0);
});

it.for([
  '// @ts-nocheck',
  "// @ts-expect-error missing package\nimport type { Missing } from 'missing';",
  "import type {\n// @ts-expect-error missing export\nMissing,\n} from './a.js';",
  "import type { Missing } from\n/* @ts-ignore */\n'missing';",
])('preserves TypeScript directives on the file or a moved type import (%s)', (directive, t) => {
  const root = project(t, {
    ...fixture,
    'b.ts': directive + '\n' + fixture['b.ts'].replace('n: number', 'n: Missing'),
  });
  expect(previewExtraction(root).size).toBe(0);
});

const withDatabase =
  "import { DatabaseSync } from 'node:sqlite';\n" +
  fixture['b.ts'] +
  'export function database() { return DatabaseSync; }';

it.for([
  ['// No other load of the builtin.', false],
  ["import { DatabaseSync } from 'node:sqlite';", false],
  ["import {} from 'node:sqlite';", false],
  ["import { DatabaseSync } from 'node:sqlite'; type Database = typeof DatabaseSync;", false],
  ["import { DatabaseSync } from 'node:sqlite'; export const db = { DatabaseSync: 1 };", false],
  [
    "import { DatabaseSync } from 'node:sqlite'; export const read = (DatabaseSync: string) => DatabaseSync;",
    false,
  ],
  [
    "import { createRequire } from 'node:module'; const req = createRequire(import.meta.url); if (enabled) req('node:sqlite');",
    false,
  ],
  ["import 'node:sqlite';", true],
  ["import './observer.js'; import 'node:sqlite';", true],
  [
    "import { DatabaseSync } from 'node:sqlite'; export function db() { return DatabaseSync; }",
    true,
  ],
] as const)('requires an emitted replacement load for %s', ([caller, allowed], t) => {
  const root = project(t, {
    'a.ts': caller + '\n' + fixture['a.ts'],
    'observer.ts': 'observeStartup();',
    'b.ts': withDatabase,
  });
  expect(previewExtraction(root).has('b-shared.ts')).toBe(allowed);
});

// https://github.com/abhigyanpatwari/GitNexus/pull/4767#discussion_r5078950697
it.for([
  "import 'node:sqlite';",
  "import { DatabaseSync } from 'node:sqlite'; export function db() { return DatabaseSync; }",
])('keeps a builtin ahead of an observer even when the caller later has %s', (load, t) => {
  const root = project(t, {
    'a.ts': fixture['a.ts'] + "import './observer.js';\n" + load,
    'observer.ts': 'observeStartup();',
    'b.ts': withDatabase,
  });
  expect(previewExtraction(root).size).toBe(0);
});

// https://github.com/abhigyanpatwari/GitNexus/pull/4767#discussion_r5078950708
it.for([
  'double = () => 0;',
  '({ double } = { double: () => 0 });',
  '[double] = [() => 0];',
  'for (double of replacements) consume(double);',
  'double ||= fallback;',
  'double++;',
])('declines to turn a writable function binding into an import (%s)', (write, t) => {
  const root = project(t, {
    ...fixture,
    'b.ts': fixture['b.ts'] + `export function reset() { ${write} }`,
  });
  expect(previewExtraction(root).size).toBe(0);
});

it('preserves a reference used to write a property, leaving the binding intact', (t) => {
  const root = project(t, {
    ...fixture,
    'b.ts':
      fixture['b.ts'] +
      'export function save(target: { double: typeof double }) { target.double = double; }',
  });
  expect(previewExtraction(root).has('b-shared.ts')).toBe(true);
});

it('preserves local bindings observed through direct eval in the original module', (t) => {
  const root = project(t, {
    ...fixture,
    'b.ts': fixture['b.ts'].replace('double(3)', "eval('double(3)')"),
  });
  expect(previewExtraction(root).size).toBe(0);
});

it.for([
  [
    'a reference to a local binding',
    'const multiplier = 2;\nexport function double(n: number) { return multiplier * n; }',
  ],
  ['reciprocal calls', 'export function double() { return run(); }'],
  ['an @internal tag', '/** @internal */\nexport function double(n: number) { return n * 2; }'],
  [
    'a line directive',
    '// @ts-expect-error missing type\nexport function double(n: Missing) { return n * 2; }',
  ],
  ['a block directive', '/* @ts-ignore */\nexport const double = (n: Missing) => n * 2;'],
  [
    'an ESLint line suppression',
    '// eslint-disable-next-line no-console\nexport function double(n: number) { console.log(n); return n * 2; }',
  ],
  [
    'an ESLint region',
    '/* eslint-disable no-console */\nexport function double(n: number) { console.log(n); return n * 2; }\n/* eslint-enable no-console */',
  ],
  ['module identity', 'export function double() { return import.meta.url; }'],
  ['top-level effects', 'start();\nexport function double(n: number) { return n * 2; }'],
])('does not move a declaration with %s', ([reason, declaration], t) => {
  const root = project(t, { ...fixture, 'b.ts': "import { run } from './a.js';\n" + declaration });
  expect(previewExtraction(root).size, reason).toBe(0);
});

it('leaves a locally used @internal export intact when another comment follows the tag', (t) => {
  const root = project(t, {
    ...fixture,
    'b.ts': fixture['b.ts'].replace('/** Twice', '/** @internal */\n/** Twice'),
  });
  expect(previewExtraction(root).size).toBe(0);
});

it('never overwrites a sibling module', (t) => {
  const root = project(t, { ...fixture, 'b-shared.ts': 'export const mine = 1;' });
  expect(previewExtraction(root).size).toBe(0);
});

it.for([
  ['direct', './init.js', 'initialize(); export const state = 1;'],
  ['transitive', './bridge.js', 'initialize(); export const state = 1;'],
  ['external', 'some-package', ''],
])('declines an extraction with %s initialization effects', ([, specifier, init], t) => {
  const root = project(t, {
    ...fixture,
    'b.ts': `import { state } from '${specifier}';\n${fixture['b.ts']}export function read() { return state; }`,
    'bridge.ts': "export { state } from './init.js';",
    'init.ts': init,
  });
  expect(previewExtraction(root).size).toBe(0);
});

it.for(['./b-shared', './b-shared.json'])(
  'preserves a second load of %s in the caller',
  (specifier, t) => {
    const root = project(t, {
      ...fixture,
      'a.ts': fixture['a.ts'] + `export function read() { return require('${specifier}'); }`,
      'b-shared.json': '{}',
    });
    // Only the extensionless load would switch from JSON to the new module.
    expect(previewExtraction(root).has('b-shared.ts')).toBe(specifier.endsWith('.json'));
  },
);

it('leaves an existing CommonJS resolution intact when a sibling would shadow JSON', (t) => {
  const root = project(t, {
    ...fixture,
    'b-shared.json': '{}',
    'reader.cts': "require('./b-shared');",
  });
  expect(previewExtraction(root).size).toBe(0);
});

function runEmitted(cwd: string) {
  const tsc = path.resolve(__dirname, '../../node_modules/typescript/lib/tsc.js');
  execFileSync(
    process.execPath,
    [tsc, '--ignoreConfig', '--module', 'NodeNext', '--target', 'ES2022', 'b.ts'],
    { cwd },
  );
  const program = "import { check, double } from './b.js'; console.log(check(), double(4));";
  return execFileSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

it('emits an applicable patch and preserves the compiled module and local call', (t) => {
  const cwd = project(t, {
    'gitnexus/src/a.ts': fixture['a.ts'],
    'gitnexus/src/b.ts': fixture['b.ts'],
  });
  const root = path.join(cwd, 'gitnexus/src');
  const before = runEmitted(root);
  expect(before).toBe('true 8');
  vi.stubEnv('GIT_EXTERNAL_DIFF', 'missing-import-cycle-test-driver');
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const input = extractionPatch(root);
  expect(input).toContain('b-shared.ts');
  expect(readFileSync(path.join(root, 'a.ts'), 'utf8')).toBe(fixture['a.ts']);
  const git = gitExecutableAbsolute();
  if (!git) throw new Error('Testing the generated patch requires Git');
  execFileSync(git, ['apply', '--whitespace=error', '-'], { cwd, input });
  expect(runEmitted(root)).toBe(before);
  expect(findInitializationCycles(scanSourceImports(root).edges)).toEqual([]);
  expect(extractionPatch(root)).toBe('');
});
