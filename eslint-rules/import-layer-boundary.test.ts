import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import tsParser from '@typescript-eslint/parser';
import { Linter, RuleTester } from 'eslint';
import { writeImportGraphFixture } from '../gitnexus/test/fixtures/import-graph-fixture.ts';
import rule from './import-layer-boundary.ts';

RuleTester.describe = describe;
RuleTester.it = it;

// core/entry.ts -> neutral/bridge.mjs (the .mts) -> cli/run.ts -> core, and more: see the fixture.
const root = writeImportGraphFixture();
after(() => rmSync(root, { recursive: true, force: true }));

const options = [{ root }];
const fixtureFile = (file: string) => path.join(root, file);
const layer = (line: number) => ({ messageId: 'layer', line });
const unresolved = (line: number) => ({ messageId: 'unresolved', line });
/** A flat config running only this rule on `scanRoot`, plus any `extraRules`. */
const lintConfig = (scanRoot: string, extraRules: Linter.RulesRecord = {}): Linter.Config => ({
  files: ['**/*.ts'],
  languageOptions: { parser: tsParser },
  plugins: { gitnexus: { rules: { 'import-layer-boundary': rule } } },
  rules: { ...extraRules, 'gitnexus/import-layer-boundary': ['error', { root: scanRoot }] },
});
/** A new temp dir, in its long canonical form, deleted after test `t`. */
const tempDir = (t: TestContext) => {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'import-rules-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
/** Advance the editor clock between disk changes without waiting in real time. */
const pastRefresh = (t: TestContext) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  return () => {
    now += 60_000;
  };
};

new RuleTester({ languageOptions: { parser: tsParser } }).run('import-layer-boundary', rule, {
  valid: [
    { filename: fixtureFile('main.ts'), code: "import { v } from './v.js';", options },
    { filename: path.join(os.tmpdir(), 'outside.ts'), code: "import '../cli/run.js';", options },
  ],
  invalid: [
    {
      name: 'core leaves through a neutral folder: flagged where core imports it',
      filename: fixtureFile('core/entry.ts'),
      code: "import '../neutral/bridge.mjs';",
      options,
      errors: [layer(1)],
    },
    {
      name: 'the same path in an unsaved new core file',
      filename: fixtureFile('core/new.ts'),
      code: "export const x = 1;\nimport '../neutral/bridge.mjs';",
      options,
      errors: [layer(2)],
    },
    {
      name: 'and on its last hop',
      filename: fixtureFile('neutral/bridge.mts'),
      code: "import '../cli/run.js';",
      options,
      errors: [layer(1)],
    },
    {
      name: 'on the import, not on an earlier string that looks like its path',
      filename: fixtureFile('core/entry.ts'),
      code: "const hint = '../cli/run.js';\nimport type { Run } from '../cli/run.js';",
      options,
      errors: [{ ...layer(2), column: 26 }],
    },
    {
      name: 'an import() whose target is a + chain of strings, on the import',
      filename: fixtureFile('core/entry.ts'),
      code: "export const a = 1;\nexport const run = () => import('../cli/' + 'run.js');",
      options,
      errors: [layer(2)],
    },
    {
      name: 'a direct import type',
      filename: fixtureFile('core/entry.ts'),
      code: "import type { Run } from '../cli/run.js';",
      options,
      errors: [layer(1)],
    },
    {
      name: 'a direct import()',
      filename: fixtureFile('core/entry.ts'),
      code: "export const run = () => import('../cli/run.js');",
      options,
      errors: [layer(1)],
    },
    {
      name: 'a path that passes back through core: core -> utils -> core -> utils -> server',
      filename: fixtureFile('core/reach.ts'),
      code: "import '../utils/hop.js';",
      options,
      errors: [layer(1)],
    },
    {
      name: 'a new import in a neutral file core reaches, that leads on to server; not its import of core',
      filename: fixtureFile('utils/hop.ts'),
      code: "import '../core/inner.js';\nimport '../utils/far.js';",
      options,
      errors: [layer(2)],
    },
    {
      name: 'an extensionless import in a .cts file, resolved as CommonJS, on the import',
      filename: fixtureFile('core/legacy.cts'),
      code: "export {};\nimport type { Run } from '../cli/run';",
      options,
      errors: [layer(2)],
    },
    {
      name: 'a relative require(), on the call; a computed one is unresolved',
      filename: fixtureFile('core/legacy.cts'),
      code: "const name = 'x';\nrequire(name);\nconst run = require('../cli/run');",
      options,
      errors: [unresolved(2), layer(3)],
    },
    {
      name: 'an extensionless import() in a .cts file: still ESM, so unresolved, on the import',
      filename: fixtureFile('core/legacy.cts'),
      code: "export {};\nexport const run = () => import('../cli/run');",
      options,
      errors: [unresolved(2)],
    },
    {
      name: 'an extensionless import the scan cannot follow',
      filename: fixtureFile('core/entry.ts'),
      code: "import { x } from '../server/x';",
      options,
      errors: [unresolved(1)],
    },
    {
      name: 'two computed import()s: one report each, on its own line',
      filename: fixtureFile('core/entry.ts'),
      code: 'export const a = (n: string) => import(n);\nexport const b = (n: string) => import(n);',
      options,
      errors: [unresolved(1), unresolved(2)],
    },
    {
      name: 'a new computed import() before the one the baseline accepts',
      filename: fixtureFile('cli/watch-backend.ts'),
      code: 'export const a = (n: string) => import(n);\nexport const b = (entry: string) => import(entry);',
      options,
      errors: [unresolved(1)],
    },
    {
      name: 'the baseline-accepted computed import() swapped for another',
      filename: fixtureFile('cli/watch-backend.ts'),
      code: 'export const a = (n: string) => import(n);',
      options,
      errors: [unresolved(1)],
    },
    {
      name: 'a computed import()',
      filename: fixtureFile('core/entry.ts'),
      code: 'export const load = (name: string) =>\n  import(name);',
      options,
      errors: [unresolved(2)],
    },
  ],
});

describe('a long-running ESLint process', () => {
  it('refreshes an importer when a dependency appears and when its timestamp is preserved', (t) => {
    const refresh = pastRefresh(t);
    // An editor keeps one process; a new file can change what an unchanged import resolves to.
    const dir = tempDir(t);
    mkdirSync(path.join(dir, 'core'));
    writeFileSync(path.join(dir, 'core', 'a.ts'), "import '../neutral/n.js';");
    const linter = new Linter({ cwd: dir });
    const config = lintConfig(dir);
    const lint = () =>
      linter
        .verify("import '../neutral/n.js';", config, path.join(dir, 'core', 'a.ts'))
        .map((m) => m.messageId);

    assert.deepEqual(lint(), ['unresolved']);
    mkdirSync(path.join(dir, 'neutral'));
    mkdirSync(path.join(dir, 'cli'));
    const dependency = path.join(dir, 'neutral', 'n.ts');
    const timestamp = 1_700_000_000;
    writeFileSync(dependency, "import '../cli/c.js';");
    utimesSync(dependency, timestamp, timestamp);
    writeFileSync(path.join(dir, 'cli', 'c.ts'), '');
    refresh();
    assert.deepEqual(lint(), ['layer']);

    writeFileSync(dependency, 'export const n = 123;');
    utimesSync(dependency, timestamp, timestamp);
    refresh();
    assert.deepEqual(lint(), []);
  });

  // https://github.com/abhigyanpatwari/GitNexus/pull/4767#discussion_r5060445080
  it('links a saved import to a new file before it is saved', (t) => {
    const dir = tempDir(t);
    mkdirSync(path.join(dir, 'core'));
    mkdirSync(path.join(dir, 'server'));
    writeFileSync(path.join(dir, 'core', 'a.ts'), "import '../neutral/new.js';");
    writeFileSync(path.join(dir, 'server', 's.ts'), '');
    const messages = new Linter({ cwd: dir }).verify(
      "import '../server/s.js';",
      lintConfig(dir),
      path.join(dir, 'neutral', 'new.ts'),
    );
    assert.deepEqual(
      messages.map((m) => m.messageId),
      ['layer'],
    );
  });

  // `foo.js` resolves to foo.ts before foo.tsx or foo.d.ts.
  for (const shadowed of ['foo.tsx', 'foo.d.ts']) {
    it(`relinks a saved import when a new file shadows ${shadowed}`, (t) => {
      const dir = tempDir(t);
      for (const sub of ['core', 'neutral', 'server']) mkdirSync(path.join(dir, sub));
      writeFileSync(path.join(dir, 'core', 'a.ts'), "import '../neutral/foo.js';");
      writeFileSync(path.join(dir, 'neutral', shadowed), '');
      writeFileSync(path.join(dir, 'server', 's.ts'), '');
      const messages = new Linter({ cwd: dir }).verify(
        "import '../server/s.js';",
        lintConfig(dir),
        path.join(dir, 'neutral', 'foo.ts'),
      );
      assert.deepEqual(
        messages.map((m) => m.messageId),
        ['layer'],
      );
    });
  }
});

describe('a checkout opened through a symlink', () => {
  it('reports what the real path reports', (t) => {
    const link = path.join(tempDir(t), 'checkout');
    symlinkSync(root, link, 'junction');
    const messages = new Linter({ cwd: link }).verify(
      "import '../neutral/bridge.mjs';",
      lintConfig(root),
      path.join(link, 'core', 'entry.ts'),
    );
    assert.deepEqual(
      messages.map((m) => m.messageId),
      ['layer'],
    );
  });
});

describe('a long-running ESLint process, JSON imports', () => {
  it('follows changes to package.json main under an unchanged importer', (t) => {
    const refresh = pastRefresh(t);
    const dir = tempDir(t);
    for (const folder of ['core', 'pkg', 'server']) mkdirSync(path.join(dir, folder));
    const importer = "require('../pkg');";
    const file = path.join(dir, 'core', 'a.ts');
    const manifest = path.join(dir, 'pkg', 'package.json');
    writeFileSync(file, importer);
    writeFileSync(manifest, '{"main":"./safe.js"}');
    writeFileSync(path.join(dir, 'pkg', 'safe.ts'), '');
    writeFileSync(path.join(dir, 'pkg', 'bridge.ts'), "import '../server/run.js';");
    writeFileSync(path.join(dir, 'server', 'run.ts'), '');
    const linter = new Linter({ cwd: dir });
    const lint = () => linter.verify(importer, lintConfig(dir), file).map((m) => m.messageId);
    assert.deepEqual(lint(), []);
    writeFileSync(manifest, '{"main":"./bridge.js"}');
    refresh();
    assert.deepEqual(lint(), ['layer']);
  });

  it('notices a JSON file deleted and restored under an unchanged importer', (t) => {
    const refresh = pastRefresh(t);
    const dir = tempDir(t);
    const importer = "import table from './table.json' with { type: 'json' };";
    writeFileSync(path.join(dir, 'a.ts'), importer);
    writeFileSync(path.join(dir, 'table.json'), '{}');
    const linter = new Linter({ cwd: dir });
    const config = lintConfig(dir);
    const lint = () =>
      linter.verify(importer, config, path.join(dir, 'a.ts')).map((m) => m.messageId);

    assert.deepEqual(lint(), []);
    rmSync(path.join(dir, 'table.json'));
    refresh();
    assert.deepEqual(lint(), ['unresolved']);
    writeFileSync(path.join(dir, 'table.json'), '{}');
    refresh();
    assert.deepEqual(lint(), []);
  });

  it('notices the JSON file an extensionless require() finds appear', (t) => {
    const refresh = pastRefresh(t);
    const dir = tempDir(t);
    const importer = "export const settings = require('./settings');";
    writeFileSync(path.join(dir, 'a.cts'), importer);
    const linter = new Linter({ cwd: dir });
    const config = { ...lintConfig(dir), files: ['**/*.cts'] };
    const lint = () =>
      linter.verify(importer, config, path.join(dir, 'a.cts')).map((m) => m.messageId);

    assert.deepEqual(lint(), ['unresolved']);
    writeFileSync(path.join(dir, 'settings.json'), '{}');
    refresh();
    assert.deepEqual(lint(), []);
  });
});

describe('a saved file that does not parse', () => {
  it('leaves other files linted, and its own unsaved fix is used', (t) => {
    const dir = tempDir(t);
    writeFileSync(path.join(dir, 'broken.ts'), 'export function pending(');
    writeFileSync(path.join(dir, 'ok.ts'), 'debugger;');
    const linter = new Linter({ cwd: dir });
    const config = lintConfig(dir, { 'no-debugger': 'error' });
    const lint = (file: string, code: string) =>
      linter.verify(code, config, path.join(dir, file)).map((m) => m.ruleId);

    assert.deepEqual(lint('ok.ts', 'debugger;'), ['no-debugger']);
    // Paths through the broken file are unchecked, so the file importing it hears about it.
    assert.deepEqual(
      linter
        .verify("debugger;\nimport './broken.js';", config, path.join(dir, 'ok.ts'))
        .map((m) => [m.ruleId, m.messageId, m.line]),
      [
        ['no-debugger', 'unexpected', 1],
        ['gitnexus/import-layer-boundary', 'unparsed', 2],
      ],
    );
    assert.deepEqual(lint('broken.ts', 'export function pending() {}'), []);
    // https://github.com/abhigyanpatwari/GitNexus/pull/4767#discussion_r5060445086
    assert.deepEqual(lint('broken.ts', "import './broken.js';"), []);
  });
});
