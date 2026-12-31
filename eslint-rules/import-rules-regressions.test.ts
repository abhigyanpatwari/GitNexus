/**
 * Every bug a reviewer found in the import rules, kept as a data case, and run
 * under setups that must not change the result: a symlinked checkout, a path
 * with a space, an unrelated broken file, one warm process linting in another
 * order. A new review repro becomes one more CASES entry, not a new test.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import tsParser from '@typescript-eslint/parser';
import { Linter } from 'eslint';
import { compareCodeUnits } from '../gitnexus/src/lib/utils.ts';
import { tempDir, writeTree } from '../gitnexus/test/fixtures/import-graph-fixture.ts';
import layerRule from './import-layer-boundary.ts';
import cycleRule from './no-static-import-cycle.ts';

const PR = 'https://github.com/abhigyanpatwari/GitNexus/pull/4767#discussion_r';
const SCANNER_PR = 'https://github.com/abhigyanpatwari/GitNexus/pull/4822#discussion_r';

/** Each file's path and text. */
type Tree = Record<string, string>;

const loop = {
  'neutral/x.ts': "import type { T } from './file.js';\nimport '../server/s.js';",
  'neutral/file.ts': "import './start.js';",
  'neutral/start.ts': "import './x.js';",
  'server/s.ts': '',
};

/** `from` links to the review. `expect` lists every report as `file:line messageId`. */
const CASES: { name: string; from: string; files: Tree; expect: string[] }[] = [
  {
    name: 'two dots at the start of a filename or directory stay inside the root',
    from: `${PR}5069059946`,
    files: {
      '..config.ts': "import './..generated/a.js';",
      '..generated/a.ts': "import '../..config.js';\nimport './missing.js';",
    },
    expect: [
      '..config.ts:1 cycle',
      '..generated/a.ts:1 cycle',
      '..generated/a.ts:2 incomplete',
      '..generated/a.ts:2 unresolved',
    ],
  },
  {
    name: '.mjs import picks the .mts file over a .ts sibling',
    from: `${PR}5039079455`,
    files: {
      'core/entry.ts': "import '../neutral/bridge.mjs';",
      'neutral/bridge.mts': "import '../cli/run.js';",
      'neutral/bridge.ts': '',
      'cli/run.ts': "import '../core/entry.js';",
    },
    expect: [
      'cli/run.ts:1 cycle',
      'core/entry.ts:1 cycle',
      'core/entry.ts:1 layer',
      'neutral/bridge.mts:1 cycle',
      'neutral/bridge.mts:1 layer',
    ],
  },
  {
    name: 'import type = require() is a layer edge, never a cycle edge',
    from: `${PR}5039079464`,
    files: {
      'core/a.ts': "import type B = require('../server/b.js');",
      'server/b.ts': "import '../core/a.js';",
    },
    expect: ['core/a.ts:1 layer'],
  },
  {
    name: 'a .d.ts file in core re-exporting from server',
    from: `${PR}5039079473`,
    files: {
      'core/protocol.d.ts': "export type { StartMessage } from '../server/protocol.js';",
      'server/protocol.ts': 'export type StartMessage = {};',
    },
    expect: ['core/protocol.d.ts:1 layer'],
  },
  {
    name: 'existing JSON and explicit .ts paths resolve',
    from: `${PR}5039079480`,
    files: {
      'a.ts':
        "import t from './table.json' with { type: 'json' };\nimport type { E } from './other.ts';",
      'table.json': '{}',
      'other.ts': 'export type E = 1;',
    },
    expect: [],
  },
  {
    name: 'a file that does not parse: its importer is told, nothing aborts',
    from: `${PR}5054501644`,
    files: { 'broken.ts': 'export function pending(', 'ok.ts': "import './broken.js';" },
    expect: ['broken.ts:1 parse-error', 'ok.ts:1 incomplete', 'ok.ts:1 unparsed'],
  },
  {
    name: 'the cycle rule checks unresolved and broken static dependencies independently',
    from: `${PR}5079967018`,
    files: {
      'a.ts': [
        '/* eslint-disable gitnexus/layer */',
        "import './missing.js';",
        "import './broken.js';",
        "import type { T } from './types.js';",
        "export const later = () => import('./later.js');",
      ].join('\n'),
      'broken.ts': 'export function pending(',
    },
    expect: ['a.ts:2 incomplete', 'a.ts:3 incomplete', 'broken.ts:1 parse-error'],
  },
  {
    name: 'a supplied argument skips the default of a constructor parameter property',
    from: `${PR}5080405341`,
    files: {
      'a.cts': "class A { constructor(public x = require('./b.cjs')) {} } new A(1);",
      'b.cts': "require('./a.cjs');",
    },
    expect: [],
  },
  {
    name: 'an omitted parameter constructs a class in its destructuring default',
    from: `${PR}5079967015`,
    files: {
      'a.cts':
        "class B { x = require('./b.cjs'); } class A { constructor({ x = new B() } = {}) {} } new A();",
      'b.cts': "require('./a.cjs');",
    },
    expect: ['a.cts:1 cycle', 'b.cts:1 cycle'],
  },
  {
    name: 'disabling the layer rule leaves a cycle scan failure visible',
    from: `${PR}5078545234`,
    files: { 'a.ts': '/* eslint-disable gitnexus/layer */\nconst x = foo ?? bar && baz;' },
    expect: ['a.ts:2 incomplete'],
  },
  {
    name: 'top-level require() between core and server',
    from: `${PR}5054501647`,
    files: {
      'core/a.cts': "require('../server/b.cjs');",
      'server/b.cts': "require('../core/a.cjs');",
    },
    expect: ['core/a.cts:1 cycle', 'core/a.cts:1 layer', 'server/b.cts:1 cycle'],
  },
  {
    name: 'CommonJS resolves extensionless paths, ESM does not',
    from: `${PR}5054501649`,
    files: {
      'cjs/use.cts': "import type { B } from './types';",
      'cjs/types.ts': 'export type B = 1;',
      'main.ts': "import type Bare = require('./bare');\nimport './esm';",
      'bare.ts': 'export {};',
      'esm.ts': '',
    },
    expect: ['main.ts:2 incomplete', 'main.ts:2 unresolved'],
  },
  {
    name: 'a computed import() is reported regardless of its variable name or position',
    from: `${PR}5054501655`,
    files: {
      'cli/watch-backend.ts':
        'export const a = (entry: string) => import(entry);\nexport const b = (n: string) => import(n);',
    },
    expect: ['cli/watch-backend.ts:1 unresolved', 'cli/watch-backend.ts:2 unresolved'],
  },
  {
    name: 'core reaching server through two neutral files: every hop',
    from: `${PR}5054501660`,
    files: {
      'core/a.ts': "import '../neutral/one.js';",
      'neutral/one.ts': "import './two.js';",
      'neutral/two.ts': "import '../server/upper.js';",
      'server/upper.ts': '',
    },
    expect: ['core/a.ts:1 layer', 'neutral/one.ts:1 layer', 'neutral/two.ts:1 layer'],
  },
  {
    name: 'a type and a runtime import of one target: each report on its own import',
    from: `${PR}5054828849`,
    files: {
      'core/a.ts': "import type { T } from '../server/p.js';\nimport { v } from '../server/p.js';",
      'server/p.ts': 'export type T = 1;\nexport const v = 1;',
    },
    expect: ['core/a.ts:1 layer', 'core/a.ts:2 layer'],
  },
  {
    name: 'two static imports of one target in a cycle: both flagged',
    from: `${PR}5054828863`,
    files: {
      'a.ts': "import './b.js';\nexport * from './b.js';",
      'b.ts': "import './a.js';",
    },
    expect: ['a.ts:1 cycle', 'a.ts:2 cycle', 'b.ts:1 cycle'],
  },
  {
    name: 'a top-level await import() closes a cycle, one inside a function does not',
    from: `${PR}5054828865`,
    files: {
      'a.ts': "await import('./b.js');",
      'b.ts': "import './a.js';",
      'c.ts': "export const f = async () => {\n  await import('./d.js');\n};",
      'd.ts': "import './c.js';",
    },
    expect: ['a.ts:1 cycle', 'b.ts:1 cycle'],
  },
  {
    name: 'an import() awaited at the top level through Promise.all closes a cycle',
    from: `${PR}5055187597`,
    files: {
      'a.ts': "await Promise.all([import('./b.js')]);",
      'b.ts': "import './a.js';",
    },
    expect: ['a.ts:1 cycle', 'b.ts:1 cycle'],
  },
  {
    name: 'a .d.ts beside its .ts is skipped, as tsc and the scanner skip it',
    from: `${PR}5055187604`,
    files: {
      'core/foo.ts': 'export const x = 1;',
      'core/foo.d.ts': "export type { B } from '../server/b.js';",
      'server/b.ts': 'export type B = {};',
    },
    expect: [],
  },
  {
    name: 'an extensionless require() finds a JSON file, as CommonJS does',
    from: `${PR}5055503320`,
    files: {
      'a.cts': "export const settings = require('./settings');",
      'settings.json': '{}',
    },
    expect: [],
  },
  {
    name: 'a require() in a computed method key runs at load time and closes a cycle',
    from: `${PR}5055503325`,
    files: {
      'a.cts': "export const o = { [(require('./b.cjs'), 'm')]() {} };",
      'b.cts': "import './a.cjs';",
    },
    expect: ['a.cts:1 cycle', 'b.cts:1 cycle'],
  },
  {
    name: 'an unconstructed class adds a layer edge without a cycle',
    from: `${PR}5056109529`,
    files: {
      'core/a.cts': "class A { dep = require('../server/b.cjs'); }",
      'server/b.cts': "import '../core/a.cjs';",
    },
    expect: ['core/a.cts:1 layer'],
  },
  {
    name: 'a class constructed during initialization closes a cycle through its instance field',
    from: `${PR}5060272142`,
    files: {
      'a.cts': "class A { dep = require('./b.cjs'); }\nexport const a = new A();",
      'b.cts': "require('./a.cjs');",
    },
    expect: ['a.cts:1 cycle', 'b.cts:1 cycle'],
  },
  {
    name: 'a later write cannot undo an instance-field load',
    from: `${PR}5075250301`,
    files: {
      'a.cts': "let A = class { dep = require('./b.cjs'); }; new A(); A = Other;",
      'b.cts': "require('./a.cjs');",
    },
    expect: ['a.cts:1 cycle', 'b.cts:1 cycle'],
  },
  {
    name: 'a createRequire() alias loads like require()',
    from: `${SCANNER_PR}5056144566`,
    files: {
      'core/a.ts':
        "import { createRequire } from 'node:module';\nconst r = createRequire(import.meta.url);\nr('../server/b.cjs');",
      'server/b.cts': '',
    },
    expect: ['core/a.ts:3 layer'],
  },
  {
    name: 'a computed require() is reported, like a computed import()',
    from: `${SCANNER_PR}5056144577`,
    files: { 'a.cts': "const t = './b.cjs';\nrequire(t);" },
    expect: ['a.cts:2 incomplete', 'a.cts:2 unresolved'],
  },
  {
    name: 'a computed import() is reported on the import, not its argument',
    from: `${PR}5056072568`,
    files: { 'cli/x.ts': 'export const a = (n: string) =>\n  import(\n    n\n  );' },
    expect: ['cli/x.ts:2 unresolved'],
  },
  {
    name: 'a createRequire() alias name is matched file-wide, as the scanner reads it',
    from: `${SCANNER_PR}5056144566`,
    files: {
      'core/a.ts':
        "import { createRequire } from 'node:module';\nfunction f() { const req = createRequire(import.meta.url); return req('./c.cjs'); }\nfunction g(req: (s: string) => unknown) { return req('../server/b.cjs'); }",
      'core/c.cts': '',
      'server/b.cts': "import '../core/a.js';",
    },
    expect: ['core/a.ts:3 layer'],
  },
  {
    name: "a require() in an instance field's computed key runs at load time",
    from: `${PR}5056109529`,
    files: {
      'a.cts': "class A { [require('./b.cjs')] = 1; }",
      'b.cts': "import './a.cjs';",
    },
    expect: ['a.cts:1 cycle', 'b.cts:1 cycle'],
  },
  {
    name: 'a hop that only reaches a violation by looping back through its file is not flagged',
    from: `${PR}5059839072`,
    files: {
      'core/a.ts': "import '../neutral/b.js';",
      'neutral/b.ts': "import './c.js';\nimport '../server/s.js';",
      'neutral/c.ts': "import './b.js';",
      'server/s.ts': '',
    },
    expect: [
      'core/a.ts:1 layer',
      'neutral/b.ts:1 cycle',
      'neutral/b.ts:2 layer',
      'neutral/c.ts:1 cycle',
    ],
  },
  {
    name: 'a neutral loop back to a required earlier file does not cause a layer violation',
    from: `${PR}5065699857`,
    files: { 'core/a.ts': "import '../neutral/x.js';", ...loop },
    expect: ['core/a.ts:1 layer', 'neutral/x.ts:2 layer'],
  },
  {
    name: 'every route through the import repeats one of two alternative ancestors',
    from: `${PR}5069217599`,
    files: {
      'core/entry.ts': "import '../a.js';\nimport '../b.js';",
      'a.ts': "import type { T } from './file.js';\nimport './b.js';",
      'b.ts': "import type { T } from './file.js';\nimport './server/s.js';",
      'file.ts': "import './a.js';\nexport type T = string;",
      'server/s.ts': '',
    },
    expect: ['a.ts:2 layer', 'b.ts:2 layer', 'core/entry.ts:1 layer', 'core/entry.ts:2 layer'],
  },
  {
    name: 'a different route after the import avoids the earlier file',
    from: `${PR}5069217599`,
    files: {
      'core/entry.ts': "import '../a.js';",
      'a.ts': "import type { T } from './file.js';\nimport './end.js';",
      'file.ts': "import './start.js';\nexport type T = string;",
      'start.ts': "import './a.js';\nimport './b.js';",
      'b.ts': "import './end.js';",
      'end.ts': "import './server/s.js';",
      'server/s.ts': '',
    },
    expect: [
      'a.ts:1 layer',
      'a.ts:2 layer',
      'b.ts:1 layer',
      'core/entry.ts:1 layer',
      'end.ts:1 layer',
      'file.ts:1 layer',
      'start.ts:2 layer',
    ],
  },
  {
    name: 'a second way into the loop puts the same hop on a path to server',
    from: `${PR}5060445075`,
    files: {
      'core/a.ts': "import '../neutral/x.js';\nimport '../neutral/y.js';",
      'neutral/y.ts': "import './file.js';",
      ...loop,
    },
    expect: [
      'core/a.ts:1 layer',
      'core/a.ts:2 layer',
      'neutral/file.ts:1 layer',
      'neutral/start.ts:1 layer',
      'neutral/x.ts:2 layer',
      'neutral/y.ts:1 layer',
    ],
  },
  {
    name: 'a name destructured from createRequire() is not a loader',
    from: `${PR}5060272139`,
    files: {
      'a.cts':
        'const { resolve } = createRequire(import.meta.url);\nresolve(name);\nrequire(other);',
    },
    expect: ['a.cts:3 incomplete', 'a.cts:3 unresolved'],
  },
  {
    name: 'an optional require?.() loads like require()',
    from: `${PR}5060272144`,
    files: {
      'core/a.cts': "require?.('../server/b.cjs');",
      'server/b.cts': "import '../core/a.cjs';",
    },
    expect: ['core/a.cts:1 cycle', 'core/a.cts:1 layer', 'server/b.cts:1 cycle'],
  },
  {
    name: 'an await inside an async function called on the spot does not order initialization',
    from: `${SCANNER_PR}5060098646`,
    files: {
      'a.ts': "(async () => await import('./b.js'))();",
      'b.ts': "import './a.js';",
    },
    expect: [],
  },
  {
    name: 'a method decorator runs when the class is defined',
    from: `${SCANNER_PR}5060098655`,
    files: {
      'a.ts': "class A { @(require('./b.cjs').d) m() {} }",
      'b.cts': "import './a.js';",
    },
    expect: ['a.ts:1 cycle', 'b.cts:1 cycle'],
  },
  {
    name: 'an import used only as a type is a layer edge, never a cycle edge',
    from: `${SCANNER_PR}5056144570`,
    files: {
      'core/a.ts': "export type A = T;\nimport { T } from '../server/b.js';",
      'server/b.ts': "import '../core/a.js';\nexport type T = 1;",
    },
    expect: ['core/a.ts:2 layer'],
  },
  {
    name: 'a .tsx file is linted like a .ts file',
    from: `${PR}5060445079`,
    files: {
      'core/a.tsx': "import '../server/b.js';",
      'server/b.ts': "import '../core/a.js';",
    },
    expect: ['core/a.tsx:1 cycle', 'core/a.tsx:1 layer', 'server/b.ts:1 cycle'],
  },
];

const config = (root: string, cycleRoot = root): Linter.Config => ({
  files: ['**/*.ts', '**/*.mts', '**/*.cts', '**/*.tsx'],
  languageOptions: { parser: tsParser },
  plugins: { gitnexus: { rules: { layer: layerRule, cycle: cycleRule } } },
  rules: {
    'gitnexus/layer': ['error', { root }],
    'gitnexus/cycle': ['error', { root: cycleRoot }],
  },
});

const SOURCE = /\.([cm]?ts|tsx)$/;

/** Lints `files` as found under `dir`, scanning `root`, and returns the reports. */
function lintTree(
  linter: Linter,
  dir: string,
  files: Tree,
  { root = dir, order = (names: string[]) => names } = {},
): string[] {
  const reports: string[] = [];
  for (const file of order(Object.keys(files).filter((f) => SOURCE.test(f)))) {
    for (const m of linter.verify(files[file], config(root), path.join(dir, file))) {
      reports.push(`${file}:${m.line} ${m.fatal ? 'parse-error' : m.messageId}`);
    }
  }
  return reports.sort(compareCodeUnits);
}

// https://github.com/abhigyanpatwari/GitNexus/pull/4767#discussion_r5071606125
it('rechecks an unchanged importer immediately when a save adds or removes a cycle', (t) => {
  const now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const dir = tempDir(t);
  const importer = { 'a.ts': "import './b.js';" };
  writeTree(dir, { ...importer, 'b.ts': 'export {};' });
  const linter = new Linter({ cwd: dir });
  const lint = () => lintTree(linter, dir, importer);
  assert.deepEqual(lint(), []);
  const parsed = linter.getSourceCode();
  writeTree(dir, { 'b.ts': "import './a.js';" });
  const recheck = linter.verify(parsed, config(dir), path.join(dir, 'a.ts'));
  assert.deepEqual(
    recheck.map((m) => m.messageId),
    ['cycle'],
  );
  assert.deepEqual(lint(), ['a.ts:1 cycle']);
  writeTree(dir, { 'b.ts': 'export {};' });
  assert.deepEqual(lint(), []);
});

it('reports parser failures per rule and root alongside unrelated lint reports', (t) => {
  const dir = tempDir(t);
  const lint = new Linter({ cwd: dir });
  const text = 'debugger;\nconst x = foo ?? bar && baz;';
  const file = path.join(dir, 'core/a.ts');
  const other: Linter.Config = { files: ['**/*.ts'], rules: { 'no-debugger': 'error' } };
  const verify = (cycleRoot = dir) =>
    lint
      .verify(text, [config(dir, cycleRoot), other], file)
      .map((m) => `${m.ruleId} ${m.messageId}`)
      .toSorted(compareCodeUnits);
  const expected = [
    'gitnexus/cycle incomplete',
    'gitnexus/layer incomplete',
    'no-debugger unexpected',
  ];
  writeTree(dir, { 'core/a.ts': 'export {};' });
  assert.deepEqual(verify(), expected);
  writeTree(dir, { 'core/a.ts': text });
  assert.deepEqual(verify(), expected);
  assert.deepEqual(verify(path.dirname(file)), expected);
  assert.deepEqual(lint.verify('export {};', [config(dir), other], file), []);
});

it('reports a bounded cycle search and still diagnoses layer violations', (t) => {
  const dir = tempDir(t);
  const names = Array.from({ length: 9 }, (_, i) => String(i));
  const files: Tree = { 'server/api.ts': '' };
  for (const name of names) {
    files[`core/${name}.ts`] = names
      .filter((n) => n !== name)
      .map((n) => `import './${n}.js';`)
      .join('\n');
  }
  files['core/0.ts'] += "\nimport '../server/api.js';";
  writeTree(dir, files);
  const lint = new Linter({ cwd: dir });
  const result = lint.verifyAndFix(files['core/0.ts'], config(dir), path.join(dir, 'core/0.ts'));
  assert.equal(result.fixed, false);
  assert.deepEqual(
    result.messages.map((m) => m.messageId),
    ['incomplete', 'layer'],
  );
  assert.match(result.messages[0].message, /cycle search was/);
});

describe('an unchanged require of a directory in a long-running editor (#4838)', () => {
  const importer = { 'core/a.cts': "require('../neutral/pkg');" };
  const saved = { ...importer, 'server/b.ts': "import '../core/a.cjs';" };
  const manifest = 'neutral/pkg/package.json';
  const main = '{"main":"./entry.js"}';
  const index = 'neutral/pkg/index.ts';
  const entry = 'neutral/pkg/entry.ts';
  const reports = ['core/a.cts:1 cycle', 'core/a.cts:1 layer'];

  function returningThroughIndex(t: TestContext) {
    const dir = tempDir(t);
    writeTree(dir, { ...saved, [index]: "import '../../server/b.js';", [entry]: '' });
    const linter = new Linter({ cwd: dir });
    return { dir, lint: () => lintTree(linter, dir, importer) };
  }

  it('rechecks the index when a sibling JSON file appears or disappears', (t) => {
    const { dir, lint } = returningThroughIndex(t);
    const json = path.join(dir, 'neutral/pkg.json');
    assert.deepEqual(lint(), reports);
    writeFileSync(json, '{}');
    assert.deepEqual(lint(), []);
    rmSync(json);
    assert.deepEqual(lint(), reports);
  });

  it('follows package.json creation, main changes and deletion', (t) => {
    const { dir, lint } = returningThroughIndex(t);
    const file = path.join(dir, manifest);
    assert.deepEqual(lint(), reports);
    writeFileSync(file, main);
    assert.deepEqual(lint(), []);
    writeFileSync(file, '{"main":"./index.js"}');
    assert.deepEqual(lint(), reports);
    writeFileSync(file, main);
    assert.deepEqual(lint(), []);
    rmSync(file);
    assert.deepEqual(lint(), reports);
  });

  for (const [onDisk, unsaved, server] of [
    [entry, 'neutral/pkg.ts', '../server/b.js'],
    [index, entry, '../../server/b.js'],
  ] as const) {
    it(`lets unsaved ${unsaved} take priority over ${onDisk} for that lint only`, (t) => {
      const dir = tempDir(t);
      const files = { ...saved, [manifest]: main, [onDisk]: 'export {};' };
      writeTree(dir, files);
      const linter = new Linter({ cwd: dir });
      assert.deepEqual(lintTree(linter, dir, files), []);
      const live = { [unsaved]: `export {};\nimport '${server}';` };
      assert.deepEqual(lintTree(linter, dir, live), [`${unsaved}:2 cycle`, `${unsaved}:2 layer`]);
      assert.deepEqual(lintTree(linter, dir, files), []);
    });
  }
});

describe('cycle fixes', () => {
  const consumer = "import { value as v } from './index.js';\nexport const result = v;";
  const direct = "import { value as v } from './lib/value.js';\nexport const result = v;";
  const barrel = "export { value } from './lib/value.js';\nexport { result } from './a.js';";
  const files = {
    'a.ts': consumer,
    'index.ts': barrel,
    'lib/value.ts': 'export const value = 42;',
  };

  it('bypasses a cyclic re-export, preserves local names and is idempotent', (t) => {
    const dir = tempDir(t);
    writeTree(dir, files);
    const lint = new Linter({ cwd: dir });
    const fix = (text: string) => lint.verifyAndFix(text, config(dir), path.join(dir, 'a.ts'));
    const { fixed, output, messages } = fix(consumer);
    assert.equal(fixed, true);
    assert.equal(output, direct);
    assert.deepEqual(messages, []);
    assert.equal(fix(output).fixed, false);
    const saved = tempDir(t);
    const rewritten = { ...files, 'a.ts': output };
    writeTree(saved, rewritten);
    assert.deepEqual(lintTree(new Linter({ cwd: saved }), saved, rewritten), []);
  });

  const cli = fileURLToPath(new URL('./bin/eslint.js', import.meta.resolve('eslint/package.json')));
  const typed = consumer.replace('result =', 'result: number =');

  for (const { name, args, input = consumer, extra = '', expected = false } of [
    { name: 'barrel alone', args: ['src/index.ts'] },
    { name: 'importer fails to parse', args: ['src/index.ts', 'src/a.ts'], input: typed },
    {
      name: 'importer has its own TypeScript parser',
      args: ['src/index.ts', 'src/a.ts'],
      input: typed,
      extra: `{ files: ['**/a.ts'], languageOptions: { parser: (await import('${import.meta.resolve('@typescript-eslint/parser')}')).default } }`,
      expected: true,
    },
    { name: 'only layout fixes', args: ['.', '--fix-type', 'layout'] },
    { name: 'cache location is not a target', args: ['--cache-location', '.', 'src/index.ts'] },
    { name: 'ignored importer', args: ['.'], extra: "{ ignores: ['**/a.ts'] }" },
    {
      name: 'disabled by config',
      args: ['.'],
      extra: "{ files: ['**/a.ts'], rules: { 'local/cycle': 'off' } }",
    },
    {
      name: 'disabled in source',
      args: ['.'],
      input: '/* eslint local/cycle: "off" */\n' + consumer,
    },
    { name: 'barrel first', args: ['src/index.ts', 'src/a.ts'], expected: true },
    {
      name: 'implicitly selected',
      args: ['--fix-type', 'problem', '--format', 'json'],
      expected: true,
    },
    {
      name: 'option values',
      args: ['--ext', '.ts', '--global', 'foo', '--rule', 'no-var:error'],
      expected: true,
    },
    { name: 'symlink to a directory', args: ['link'], expected: true },
    {
      name: 'explicit files under a directory symlink',
      args: ['link/index.ts', 'link/a.ts'],
      expected: true,
    },
    { name: 'symlink to a file', args: ['src/index.ts', 'alias.ts'], expected: true },
    { name: 'ignored symlink', args: ['link'], extra: "{ ignores: ['link/a.ts'] }" },
  ]) {
    it(`checks that the importer can receive the CLI fix (${name})`, (t) => {
      const dir = tempDir(t);
      const rule = new URL('./no-static-import-cycle.ts', import.meta.url).href;
      const source = path.join(dir, 'src');
      writeTree(source, { ...files, 'a.ts': input });
      writeTree(dir, {
        'eslint.config.mjs': `import cycle from '${rule}';
          export default [{ files: ['**/*.ts'], plugins: { local: { rules: { cycle } } },
            rules: { 'local/cycle': ['error', { root: process.cwd() + '/src' }] } }, ${extra}];`,
      });
      if (args[0].startsWith('link')) symlinkSync(source, path.join(dir, 'link'), 'junction');
      if (args.includes('alias.ts')) {
        try {
          symlinkSync(path.join(source, 'a.ts'), path.join(dir, 'alias.ts'), 'file');
        } catch (error) {
          if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM')
            return t.skip('Creating file symlinks requires Developer Mode or elevated privileges.');
          throw error;
        }
      }
      const result = spawnSync(
        process.execPath,
        [
          ...process.execArgv.filter((arg) => arg === '--experimental-strip-types'),
          cli,
          '--fix',
          ...args,
        ],
        { cwd: dir, encoding: 'utf8' },
      );
      assert.equal(result.status, expected ? 0 : 1, result.stdout + result.stderr);
      if (!expected) assert.match(result.stdout, /index\.ts[\s\S]*local\/cycle/);
      if (input === typed && !expected) assert.match(result.stdout, /Parsing error/);
      const output = expected ? input.replace('./index.js', './lib/value.js') : input;
      assert.equal(readFileSync(path.join(source, 'a.ts'), 'utf8'), output);
      assert.equal(readFileSync(path.join(source, 'index.ts'), 'utf8'), barrel);
    });
  }

  it('chooses the edge shared by two cycles for a structural refactor', (t) => {
    const dir = tempDir(t);
    const tree = {
      'a.ts': "import './b.js';",
      'b.ts': "import './a.js';\nimport './c.js';",
      'c.ts': "import './a.js';",
    };
    writeTree(dir, tree);
    const lint = new Linter({ cwd: dir });
    for (const [file, text] of Object.entries(tree)) {
      const { fixed, messages } = lint.verifyAndFix(text, config(dir), path.join(dir, file));
      assert.equal(fixed, false);
      assert.ok(messages.length > 0);
      for (const message of messages) assert.match(message.message, /Break a\.ts -> b\.ts/);
    }
  });

  it('redirects every load of one edge in a single fix without changing the quotes', (t) => {
    const dir = tempDir(t);
    const text =
      "import { value as x } from './index.js';\n" +
      'import { value as y } from "./index.js";\nexport const result = x + y;';
    writeTree(dir, { ...files, 'a.ts': text });
    const lint = new Linter({ cwd: dir });
    const result = lint.verifyAndFix(text, config(dir), path.join(dir, 'a.ts'));
    assert.equal(result.output, text.replaceAll('./index.js', './lib/value.js'));
    assert.deepEqual(result.messages, []);
  });

  for (const [name, overrides] of Object.entries<Tree>({
    'a barrel that initializes the caller first': {
      'index.ts': "export { result } from './a.js';\nexport { value } from './lib/value.js';",
      'a.ts':
        "import { value } from './index.js';\nconsole.log('caller');\nexport function result() { return value; }",
      'lib/value.ts': "console.log('value');\nexport const value = 42;",
    },
    'a destination with top-level await': {
      'lib/value.ts': 'export const value = await Promise.resolve(42);',
    },
    'an asynchronous transitive dependency': {
      'lib/value.ts': "import './init.js';\nexport const value = 42;",
      'lib/init.ts': 'await start();',
    },
    'a dependency outside the source graph': {
      'lib/value.ts': "import 'setup';\nexport const value = 42;",
    },
    'side effects': { 'index.ts': `${barrel}\nstart();` },
    'an additional dependency': {
      'index.ts': `${barrel}\nexport { other } from './other.js';`,
      'other.ts': 'export const other = 1;',
    },
    'a second path back to the caller': {
      'lib/value.ts': "import '../a.js';\nexport const value = 42;",
    },
    'a renamed export': {
      'index.ts':
        "export { value as renamed } from './lib/value.js';\nexport { result } from './a.js';",
      'a.ts': "import { renamed } from './index.js';\nexport const result = renamed;",
    },
    'a second load of the barrel': { 'a.ts': `${consumer}\nimport './index.js';` },
    'an unverified binding': {
      'a.ts': "import { value, result } from './index.js';\nexport const answer = value + result;",
    },
    'a broken destination': { 'lib/value.ts': 'export function pending(' },
    'a wildcard export': {
      'index.ts': "export * from './lib/value.js';\nexport { result } from './a.js';",
    },
    'an imposed module directive': { 'index.ts': `'use client';\n${barrel}` },
  })) {
    it(`keeps the cycle diagnostic without editing through ${name}`, (t) => {
      const dir = tempDir(t);
      const tree = { ...files, ...overrides };
      writeTree(dir, tree);
      const lint = new Linter({ cwd: dir });
      const { fixed, messages } = lint.verifyAndFix(
        tree['a.ts'],
        config(dir),
        path.join(dir, 'a.ts'),
      );
      assert.equal(fixed, false);
      assert.ok(messages.some((m) => m.messageId === 'cycle'));
    });
  }
});

/** Ways to lint the same tree that must all give the case's expected reports. */
const SETUPS: Record<string, (t: TestContext, files: Tree) => string[]> = {
  plain(t, files) {
    const dir = tempDir(t);
    writeTree(dir, files);
    return lintTree(new Linter({ cwd: dir }), dir, files);
  },
  'through a symlink'(t, files) {
    const dir = tempDir(t);
    writeTree(dir, files);
    const link = `${dir}-link`;
    symlinkSync(dir, link, 'junction');
    // The config names the real path, as a repo config does; the editor opens the link.
    return lintTree(new Linter({ cwd: link }), link, files, { root: dir });
  },
  'path with a space'(t, files) {
    const dir = tempDir(t, 'my checkout');
    writeTree(dir, files);
    return lintTree(new Linter({ cwd: dir }), dir, files);
  },
  'beside an unrelated broken file'(t, files) {
    const dir = tempDir(t);
    writeTree(dir, { ...files, 'zz-noise/broken.ts': 'export const = ;' });
    return lintTree(new Linter({ cwd: dir }), dir, files);
  },
  'one warm process, files in reverse order'(t, files) {
    const dir = tempDir(t);
    writeTree(dir, files);
    const linter = new Linter({ cwd: dir });
    lintTree(linter, dir, files);
    return lintTree(linter, dir, files, { order: (names) => names.toReversed() });
  },
};

for (const { name, from, files, expect } of CASES) {
  describe(`${name} (${from})`, () => {
    for (const [setup, run] of Object.entries(SETUPS)) {
      it(setup, (t) => assert.deepEqual(run(t, files), expect));
    }
  });
}
