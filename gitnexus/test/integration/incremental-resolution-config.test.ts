import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { closeLbug } from '../../src/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { readCallTargets } from '../helpers/incremental-test-repo.js';
import { createTempDir } from '../helpers/test-db.js';

// #4531: editing build configuration (path aliases, package names, module
// paths, autoload maps) re-targets imports between files that did not change.
// Nothing imports the config file, so the importer walk never reaches those
// files; only a cold rebuild re-bound their IMPORTS and CALLS edges.
interface ConfigCase {
  name: string;
  files: Record<string, string>;
  /** New contents per path; null deletes the file. */
  edit: Record<string, string | null>;
  caller: string;
  before: string[];
  after: string[];
}

const CASES: ConfigCase[] = [
  {
    name: 'tsconfig paths alias',
    files: {
      'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["libA/*"]}}}\n',
      'libA/work.ts': 'export function work() { return 1; }\n',
      'libB/work.ts': 'export function work() { return 2; }\n',
      'app.ts': "import { work } from '@lib/work';\nexport function main() { return work(); }\n",
    },
    edit: {
      'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    caller: 'Function:app.ts:main',
    before: ['Function:libA/work.ts:work'],
    after: ['Function:libB/work.ts:work'],
  },
  {
    name: 'tsconfig deleted',
    files: {
      'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["libA/*"]}}}\n',
      'libA/work.ts': 'export function work() { return 1; }\n',
      'app.ts': "import { work } from '@lib/work';\nexport function main() { return work(); }\n",
    },
    edit: { 'tsconfig.json': null },
    caller: 'Function:app.ts:main',
    before: ['Function:libA/work.ts:work'],
    after: [],
  },
  {
    name: 'tsconfig reached through extends',
    files: {
      'tsconfig.base.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["libA/*"]}}}\n',
      'tsconfig.json': '{"extends":"./tsconfig.base.json"}\n',
      'libA/work.ts': 'export function work() { return 1; }\n',
      'libB/work.ts': 'export function work() { return 2; }\n',
      'app.ts': "import { work } from '@lib/work';\nexport function main() { return work(); }\n",
    },
    edit: {
      'tsconfig.base.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    caller: 'Function:app.ts:main',
    before: ['Function:libA/work.ts:work'],
    after: ['Function:libB/work.ts:work'],
  },
  {
    name: 'tsconfig base reached through extends under an arbitrary name',
    files: {
      'tsconfig.json': '{"extends":"./settings/aliases.json"}\n',
      'settings/aliases.json':
        '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libA/*"]}}}\n',
      'libA/work.ts': 'export function work() { return 1; }\n',
      'libB/work.ts': 'export function work() { return 2; }\n',
      'app.ts': "import { work } from '@lib/work';\nexport function main() { return work(); }\n",
    },
    edit: {
      'settings/aliases.json':
        '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    caller: 'Function:app.ts:main',
    before: ['Function:libA/work.ts:work'],
    after: ['Function:libB/work.ts:work'],
  },
  {
    name: 'tsconfig base reached through a chain of extends, edited at the far end',
    files: {
      'tsconfig.json': '{"extends":"./settings/middle"}\n',
      'settings/middle.json': '{"extends":"../shared/aliases.cfg"}\n',
      'shared/aliases.cfg': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libA/*"]}}}\n',
      'libA/work.ts': 'export function work() { return 1; }\n',
      'libB/work.ts': 'export function work() { return 2; }\n',
      'app.ts': "import { work } from '@lib/work';\nexport function main() { return work(); }\n",
    },
    edit: {
      'shared/aliases.cfg': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    caller: 'Function:app.ts:main',
    before: ['Function:libA/work.ts:work'],
    after: ['Function:libB/work.ts:work'],
  },
  {
    // `extends` reads any existing file as JSON, whatever its extension says it is.
    name: 'tsconfig base reached through extends whose name is a source file',
    files: {
      'tsconfig.json': '{"extends":"./settings/base.ts"}\n',
      'settings/base.ts': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libA/*"]}}}\n',
      'libA/work.ts': 'export function work() { return 1; }\n',
      'libB/work.ts': 'export function work() { return 2; }\n',
      'app.ts': "import { work } from '@lib/work';\nexport function main() { return work(); }\n",
    },
    edit: {
      'settings/base.ts': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    caller: 'Function:app.ts:main',
    before: ['Function:libA/work.ts:work'],
    after: ['Function:libB/work.ts:work'],
  },
  {
    // `go.mod` is a configuration file by name, but only to the Go provider.
    name: 'tsconfig base reached through extends whose name is another language manifest',
    files: {
      'tsconfig.json': '{"extends":"./settings/go.mod"}\n',
      'settings/go.mod': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libA/*"]}}}\n',
      'libA/work.ts': 'export function work() { return 1; }\n',
      'libB/work.ts': 'export function work() { return 2; }\n',
      'app.ts': "import { work } from '@lib/work';\nexport function main() { return work(); }\n",
    },
    edit: {
      'settings/go.mod': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    caller: 'Function:app.ts:main',
    before: ['Function:libA/work.ts:work'],
    after: ['Function:libB/work.ts:work'],
  },
  {
    name: 'tsconfig base deleted',
    files: {
      'tsconfig.json': '{"extends":"./settings/aliases.json"}\n',
      'settings/aliases.json':
        '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libA/*"]}}}\n',
      'libA/work.ts': 'export function work() { return 1; }\n',
      'app.ts': "import { work } from '@lib/work';\nexport function main() { return work(); }\n",
    },
    edit: { 'settings/aliases.json': null },
    caller: 'Function:app.ts:main',
    before: ['Function:libA/work.ts:work'],
    after: [],
  },
  {
    // #4544 / #4613: the project is reached only through the solution's
    // `references`, under a name the file-name test does not match.
    name: 'project referenced by a solution tsconfig in the same directory',
    files: {
      'tsconfig.json': '{"files":[],"references":[{"path":"./app.project.json"}]}\n',
      'app.project.json':
        '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["libA/*"]}},"include":["app.ts","libA","libB"]}\n',
      'libA/work.ts': 'export function work() { return 1; }\n',
      'libB/work.ts': 'export function work() { return 2; }\n',
      'app.ts': "import { work } from '@lib/work';\nexport function main() { return work(); }\n",
    },
    edit: {
      'app.project.json':
        '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["libB/*"]}},"include":["app.ts","libA","libB"]}\n',
    },
    caller: 'Function:app.ts:main',
    before: ['Function:libA/work.ts:work'],
    after: ['Function:libB/work.ts:work'],
  },
  ...['vite.config.ts', 'vite.config.mjs', 'vite.config.cts'].map(
    (config): ConfigCase => ({
      name: `${config} library entry`,
      files: {
        'package.json': '{"name":"root","private":true,"workspaces":["packages/*"]}\n',
        'packages/lib/package.json': '{"name":"@acme/lib","main":"./dist/bundle.js"}\n',
        [`packages/lib/${config}`]:
          "export default { build: { lib: { entry: 'src/first.ts' } } };\n",
        'packages/lib/src/first.ts': 'export function work() { return 1; }\n',
        'packages/lib/src/second.ts': 'export function work() { return 2; }\n',
        'packages/app/package.json': '{"name":"@acme/app"}\n',
        'packages/app/main.ts':
          "import { work } from '@acme/lib';\nexport function main() { return work(); }\n",
      },
      edit: {
        [`packages/lib/${config}`]:
          "export default { build: { lib: { entry: 'src/second.ts' } } };\n",
      },
      caller: 'Function:packages/app/main.ts:main',
      before: ['Function:packages/lib/src/first.ts:work'],
      after: ['Function:packages/lib/src/second.ts:work'],
    }),
  ),
  {
    name: 'workspace package names',
    files: {
      'package.json': '{"name":"root","private":true,"workspaces":["packages/*"]}\n',
      'packages/a/package.json': '{"name":"@acme/utils","main":"index.ts"}\n',
      'packages/a/index.ts': 'export function work() { return 1; }\n',
      'packages/b/package.json': '{"name":"@acme/legacy","main":"index.ts"}\n',
      'packages/b/index.ts': 'export function work() { return 2; }\n',
      'packages/app/package.json': '{"name":"@acme/app"}\n',
      'packages/app/main.ts':
        "import { work } from '@acme/utils';\nexport function main() { return work(); }\n",
    },
    edit: {
      'packages/a/package.json': '{"name":"@acme/legacy","main":"index.ts"}\n',
      'packages/b/package.json': '{"name":"@acme/utils","main":"index.ts"}\n',
    },
    caller: 'Function:packages/app/main.ts:main',
    before: ['Function:packages/a/index.ts:work'],
    after: ['Function:packages/b/index.ts:work'],
  },
  {
    name: 'composer PSR-4 map',
    files: {
      'composer.json': '{"autoload":{"psr-4":{"Lib\\\\":"libA/"}}}\n',
      'libA/Helper.php':
        '<?php\nnamespace Lib;\nclass Helper { public static function go() { return 1; } }\n',
      'libB/Helper.php':
        '<?php\nnamespace Lib;\nclass Helper { public static function go() { return 2; } }\n',
      'app/Client.php':
        '<?php\nnamespace App;\nuse Lib\\Helper;\n' +
        'class Client { public function run() { return Helper::go(); } }\n',
    },
    edit: { 'composer.json': '{"autoload":{"psr-4":{"Lib\\\\":"libB/"}}}\n' },
    caller: 'Method:app/Client.php:Client.run#0',
    before: ['Method:libA/Helper.php:Helper.go#0'],
    after: ['Method:libB/Helper.php:Helper.go#0'],
  },
  {
    name: 'go.mod module path',
    files: {
      'go.mod': 'module example.com/a\n\ngo 1.21\n',
      'util/util.go': 'package util\n\nfunc Work() int { return 1 }\n',
      'cmd/main.go':
        'package main\n\nimport "example.com/b/util"\n\nfunc Run() int { return util.Work() }\n',
    },
    edit: { 'go.mod': 'module example.com/b\n\ngo 1.21\n' },
    caller: 'Function:cmd/main.go:Run',
    before: [],
    after: ['Function:util/util.go:Work'],
  },
  {
    name: 'go.work added',
    files: {
      'lib/go.mod': 'module example.com/lib\n\ngo 1.21\n',
      'lib/util.go': 'package lib\n\nfunc Work() int { return 1 }\n',
      'app/go.mod': 'module example.com/app\n\ngo 1.21\n',
      'app/main.go':
        'package main\n\nimport "example.com/lib"\n\nfunc Run() int { return lib.Work() }\n',
    },
    edit: { 'go.work': 'go 1.21\n\nuse (\n\t./lib\n\t./app\n)\n' },
    caller: 'Function:app/main.go:Run',
    before: [],
    after: ['Function:lib/util.go:Work'],
  },
];

async function writeFiles(target: string, files: Record<string, string | null>): Promise<void> {
  for (const [file, source] of Object.entries(files)) {
    const full = path.join(target, file);
    if (source === null) {
      await fs.rm(full, { force: true });
      continue;
    }
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, source);
  }
}

async function makeRepo(target: string, files: Record<string, string>): Promise<void> {
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, '.gitignore'), '.gitnexus/\n');
  await writeFiles(target, files);
  initGitRepo(target);
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: target });
  commitAll(target, 'initial layout');
}

function stubIsolatedStorage(root: string): void {
  vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
  vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
  vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
  vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
  vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
}

const OPTIONS = { skipAgentsMd: true, skipSkills: true, skipFts: true };
const CALLBACKS = { onProgress: () => {} };

describe('incremental analyze re-resolves unchanged files when build configuration changes', () => {
  it.each(CASES)(
    '$name: a config-only commit matches a cold rebuild',
    async (c) => {
      const temp = await createTempDir();
      try {
        const root = await fs.realpath(temp.dbPath);
        stubIsolatedStorage(root);
        const repo = path.join(root, 'incremental');
        const coldRepo = path.join(root, 'cold');
        for (const target of [repo, coldRepo]) await makeRepo(target, c.files);
        const options = OPTIONS;
        const callbacks = CALLBACKS;
        const expectColdParity = async (expected: string[]): Promise<void> => {
          await runFullAnalysis(
            coldRepo,
            { ...options, force: true, useParseCache: false },
            callbacks,
          );
          const cold = await readCallTargets(coldRepo, c.caller);
          expect(cold).toEqual(expected);
          expect(await readCallTargets(repo, c.caller)).toEqual(cold);
        };

        await runFullAnalysis(repo, options, callbacks);
        await expectColdParity(c.before);

        // Only configuration changes; the caller and both targets are untouched.
        for (const target of [repo, coldRepo]) {
          await writeFiles(target, c.edit);
          commitAll(target, 'edit build configuration');
        }
        const edited = await runFullAnalysis(repo, options, callbacks);
        expect(edited.incrementalStats).toMatchObject({ writeMode: 'incremental' });
        await expectColdParity(c.after);
      } finally {
        await closeLbug();
        vi.unstubAllEnvs();
        await temp.cleanup();
      }
    },
    180_000,
  );

  // Review on #4533: removing the last recognised config used to drop the
  // recorded row digests, so every candidate compared unequal and was rewritten,
  // and restoring the config then had no baseline either.
  it('removing and restoring an unrelated last config rewrites nothing', async () => {
    const temp = await createTempDir();
    try {
      const root = await fs.realpath(temp.dbPath);
      stubIsolatedStorage(root);
      const repo = path.join(root, 'repo');
      const manifest = '{"name":"docs"}\n';
      await makeRepo(repo, {
        'docs/package.json': manifest,
        'util.ts': 'export function work() { return 1; }\n',
        'app.ts': "import { work } from './util';\nexport function main() { return work(); }\n",
        'other.ts': 'export const x = 1;\n',
      });
      await runFullAnalysis(repo, OPTIONS, CALLBACKS);

      for (const edit of [{ 'docs/package.json': null }, { 'docs/package.json': manifest }]) {
        await writeFiles(repo, edit);
        commitAll(repo, 'toggle the unrelated manifest');
        const run = await runFullAnalysis(repo, OPTIONS, CALLBACKS);
        expect(run.incrementalStats).toMatchObject({
          writeMode: 'incremental',
          affectedDependents: 0,
        });
        expect(await readCallTargets(repo, 'Function:app.ts:main')).toEqual([
          'Function:util.ts:work',
        ]);
      }
    } finally {
      await closeLbug();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  }, 180_000);
});
