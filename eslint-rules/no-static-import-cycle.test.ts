import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import tsParser from '@typescript-eslint/parser';
import { Linter, RuleTester } from 'eslint';
import { writeImportGraphFixture } from '../gitnexus/test/fixtures/import-graph-fixture.ts';
import rule from './no-static-import-cycle.ts';

RuleTester.describe = describe;
RuleTester.it = it;

// core/entry.ts -> neutral/bridge.mjs (the .mts) -> cli/run.ts -> core, and more: see the fixture.
const root = writeImportGraphFixture();
after(() => rmSync(root, { recursive: true, force: true }));

const options = [{ root }];
const fixtureFile = (file: string) => path.join(root, file);
const cycle = { messageId: 'cycle', line: 1 };

new RuleTester({ languageOptions: { parser: tsParser } }).run('no-static-import-cycle', rule, {
  valid: [
    {
      name: 'an import type does not close the cycle',
      filename: fixtureFile('cli/run.ts'),
      code: "import type { Entry } from '../core/entry.js';",
      options,
    },
    {
      name: 'nor does an import()',
      filename: fixtureFile('cli/run.ts'),
      code: "export const entry = () => import('../core/entry.js');",
      options,
    },
  ],
  invalid: [
    {
      name: 'on the static import, not an import type of the same file before it',
      filename: fixtureFile('cli/run.ts'),
      code: "import type { Entry } from '../core/entry.js';\nimport '../core/entry.js';",
      options,
      errors: [{ ...cycle, line: 2 }],
    },
    {
      // https://github.com/abhigyanpatwari/GitNexus/pull/4767#discussion_r5060272137
      name: 'an unsaved new file that imports itself',
      filename: fixtureFile('neutral/brand-new.ts'),
      code: "import './brand-new.js';",
      output: 'export {};',
      options,
      errors: [cycle],
    },
    {
      name: 'a self-import without a semicolon before a call named from',
      filename: fixtureFile('neutral/self.ts'),
      code: "import './self.js'\nfrom('a');",
      output: "export {};\nfrom('a');",
      options,
      errors: [cycle],
    },
    {
      name: 'keeps an empty import attribute list attached to its declaration',
      filename: fixtureFile('neutral/self.ts'),
      code: "import './self.js' with {};",
      output: null,
      options,
      errors: [cycle],
    },
    {
      name: 'the saved cycle, in the file that closes it',
      filename: fixtureFile('cli/run.ts'),
      code: "import '../core/entry.js';",
      options,
      errors: [cycle],
    },
  ],
});

describe('unsaved edits', () => {
  it('stay in their own file: the saved cycle still reports elsewhere', () => {
    const linter = new Linter({ cwd: root });
    const config: Linter.Config = {
      files: ['**/*.ts', '**/*.mts'],
      languageOptions: { parser: tsParser },
      plugins: { gitnexus: { rules: { 'no-static-import-cycle': rule } } },
      rules: { 'gitnexus/no-static-import-cycle': ['error', { root }] },
    };
    const lint = (file: string, code: string) =>
      linter.verify(code, config, fixtureFile(file)).map((m) => m.messageId);

    // Unsaved text in cli/run.ts breaks the cycle there...
    assert.deepEqual(lint('cli/run.ts', 'export {};'), []);
    // ...but another file still sees the saved cycle.
    assert.deepEqual(lint('neutral/bridge.mts', "import '../cli/run.js';"), ['cycle']);
  });
});
