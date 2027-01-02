import {
  registerIncrementalCases,
  type ConfigCase,
  stubIsolatedStorage,
  writeFiles,
  makeRepo,
  OPTIONS,
  CALLBACKS,
} from '../../../../../test/helpers/incremental-resolution.js';
import { stubEnv, restoreEnv } from '../../../support/fixtures.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from '../../../support/fixtures.js';
import { closeLbug } from '../../../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../../../dist/core/run-analyze.js';
import { commitAll } from '../../../../../test/helpers/temp-git-repo.js';
import { compilerImportTrace } from '../../import-trace.mjs';
import {
  readCallTargets,
  readRelationTargets,
} from '../../../../../test/helpers/incremental-test-repo.js';
import { createTempDir } from '../../../../../test/helpers/test-db.js';

const installed = 'node_modules/@scope/config/base.json';
const aliases = (root: string, lib: string) =>
  JSON.stringify({
    compilerOptions: { paths: { '@lib/*': [root + '/' + lib + '/*'] } },
  }) + '\n';
const lock = (version: string) =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: { 'node_modules/@scope/config': { version } },
  }) + '\n';

const aliasedProject = {
  'libA/work.ts': 'export function work() { return 1; }\n',
  'libB/work.ts': 'export function work() { return 2; }\n',
  'app.ts': "import { work } from '@lib/work';\nexport function main() { return work(); }\n",
};
const targets = {
  importsFrom: 'app.ts',
  caller: 'Function:app.ts:main',
  before: ['Function:libA/work.ts:work'],
  after: ['Function:libB/work.ts:work'],
};
const vueDir = 'a/'.repeat(25);
const vueManifest = (type: string) =>
  JSON.stringify({
    type,
    imports: { '#widget': { import: './modern.vue', require: './legacy.vue' } },
  });

const CASES: ConfigCase[] = [
  {
    name: 'Vue-only package format changes in an ignored manifest beyond discovery depth',
    sameHead: true,
    files: {
      '.gitignore': '.gitnexus/\n' + vueDir + 'package.json\n',
      'tsconfig.json': '{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}',
      [vueDir + 'package.json']: vueManifest('module'),
      [vueDir + 'App.vue']: `<script setup lang="ts">
import { work } from '#widget';
function main() { return work(); }
</script>`,
      [vueDir + 'modern.vue']: '<script lang="ts">export function work() { return 1; }</script>',
      [vueDir + 'legacy.vue']: '<script lang="ts">export function work() { return 2; }</script>',
    },
    edit: { [vueDir + 'package.json']: vueManifest('commonjs') },
    caller: 'Function:' + vueDir + 'App.vue:main',
    importsFrom: vueDir + 'App.vue',
    before: ['Function:' + vueDir + 'modern.vue:work'],
    after: ['Function:' + vueDir + 'legacy.vue:work'],
  },
  {
    name: 'Nuxt rewrites the generated auto-import map at unchanged HEAD',
    files: {
      '.gitignore': '.gitnexus/\n.nuxt/\n',
      '.nuxt/imports.d.ts': "export { useThing } from '../libA/work'\n",
      'libA/work.ts': 'export function useThing() { return 1; }\n',
      'libB/work.ts': 'export function useThing() { return 2; }\n',
      'app.ts': 'export function main() { return useThing(); }\n',
    },
    edit: { '.nuxt/imports.d.ts': "export { useThing } from '../libB/work'\n" },
    sameHead: true,
    importsFrom: 'app.ts',
    caller: 'File:app.ts',
    before: ['Function:libA/work.ts:useThing'],
    after: ['Function:libB/work.ts:useThing'],
  },
  ...[false, true].map(
    (sameHead): ConfigCase => ({
      name: `installed config base with ${sameHead ? 'unchanged HEAD' : 'a lockfile update'}`,
      files: {
        ...aliasedProject,
        '.gitignore': '.gitnexus/\nnode_modules/\n',
        'tsconfig.json': '{"extends":"@scope/config/base.json"}\n',
        'package-lock.json': lock('1.0.0'),
        [installed]: aliases('../../..', 'libA'),
      },
      edit: {
        [installed]: aliases('../../..', 'libB'),
        ...(!sameHead && { 'package-lock.json': lock('2.0.0') }),
      },
      sameHead,
      ...targets,
    }),
  ),
  {
    name: 'ignored local config base',
    files: {
      ...aliasedProject,
      '.gitnexusignore': 'settings/aliases.json\n',
      'tsconfig.json': '{"extends":"./settings/aliases.json"}\n',
      'settings/aliases.json': aliases('..', 'libA'),
    },
    edit: { 'settings/aliases.json': aliases('..', 'libB') },
    ...targets,
  },
  {
    name: 'tsconfig paths alias',
    files: {
      'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["libA/*"]}}}\n',
      ...aliasedProject,
    },
    edit: {
      'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    ...targets,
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
      ...aliasedProject,
    },
    edit: {
      'tsconfig.base.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    ...targets,
  },
  {
    name: 'tsconfig base reached through extends under an arbitrary name',
    files: {
      'tsconfig.json': '{"extends":"./settings/aliases.json"}\n',
      'settings/aliases.json':
        '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libA/*"]}}}\n',
      ...aliasedProject,
    },
    edit: {
      'settings/aliases.json':
        '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    ...targets,
  },
  {
    name: 'tsconfig base reached through a chain of extends, edited at the far end',
    files: {
      'tsconfig.json': '{"extends":"./settings/middle"}\n',
      'settings/middle.json': '{"extends":"../shared/aliases.cfg"}\n',
      'shared/aliases.cfg': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libA/*"]}}}\n',
      ...aliasedProject,
    },
    edit: {
      'shared/aliases.cfg': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    ...targets,
  },
  {
    // `extends` reads any existing file as JSON, whatever its extension says it is.
    name: 'tsconfig base reached through extends whose name is a source file',
    files: {
      'tsconfig.json': '{"extends":"./settings/base.ts"}\n',
      'settings/base.ts': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libA/*"]}}}\n',
      ...aliasedProject,
    },
    edit: {
      'settings/base.ts': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    ...targets,
  },
  {
    // `go.mod` is a configuration file by name, but only to the Go provider.
    name: 'tsconfig base reached through extends whose name is another language manifest',
    files: {
      'tsconfig.json': '{"extends":"./settings/go.mod"}\n',
      'settings/go.mod': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libA/*"]}}}\n',
      ...aliasedProject,
    },
    edit: {
      'settings/go.mod': '{"compilerOptions":{"baseUrl":"..","paths":{"@lib/*":["libB/*"]}}}\n',
    },
    ...targets,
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
      ...aliasedProject,
    },
    edit: {
      'app.project.json':
        '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["libB/*"]}},"include":["app.ts","libA","libB"]}\n',
    },
    ...targets,
  },
  ...[
    { config: 'vite.config.ts' },
    { config: 'vite.config.mjs' },
    { config: 'vite.config.cts' },
    { config: 'vite.config.ts', sameHead: true },
  ].map(
    ({ config, sameHead }): ConfigCase => ({
      name: `${sameHead ? 'ignored ' : ''}${config} library entry`,
      sameHead,
      files: {
        ...(sameHead && { '.gitignore': `packages/lib/${config}\n` }),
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
      importsFrom: 'packages/app/main.ts',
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
    importsFrom: 'packages/app/main.ts',
    caller: 'Function:packages/app/main.ts:main',
    before: ['Function:packages/a/index.ts:work'],
    after: ['Function:packages/b/index.ts:work'],
  },
];
describe('incremental analyze re-resolves unchanged files when build configuration changes', () => {
  it.each(CASES)(
    '$name matches a cold rebuild',
    registerIncrementalCases({
      runFullAnalysis,
      closeLbug,
      expect,
      stubEnv,
      restoreEnv,
    }),
    180_000,
  );

  it('refreshes installed file ownership beyond workspace discovery', async () => {
    const temp = await createTempDir();
    try {
      const root = await fs.realpath(temp.dbPath);
      stubIsolatedStorage(root, stubEnv);
      const repo = path.join(root, 'repo');
      const file = (name: string) => path.join(repo, name);
      const app = 'd/'.repeat(26) + 'app/';
      const source = "import { work } from 'lib';\nexport function main() { return work(); }\n";
      const entry = app + 'src/use.cts';
      await makeRepo(repo, {
        '.gitignore': '.gitnexus/\nnode_modules/\n',
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', types: [] },
          files: ['use.cts', entry],
        }),
        'packages/lib/package.json': JSON.stringify({ name: 'lib', main: '.' }),
        'packages/lib/index.ts': 'export function work() { return 1; }\n',
        'first.ts': 'export function work() { return 2; }\n',
        'next.ts': 'export function work() { return 3; }\n',
        'use.cts': source,
        [entry]: source,
        [app + 'docs/package.json']: '{}',
      });
      const install = async (prefix: string) => {
        await fs.mkdir(file(prefix + 'node_modules'));
        await fs.symlink(file('packages/lib'), file(prefix + 'node_modules/lib'), 'junction');
      };
      const check = async (target: string) => {
        const trace = compilerImportTrace(repo, file('tsconfig.json'));
        for (const [from, expected] of [
          ['use.cts', 'first.ts'],
          [entry, target],
        ] as const) {
          expect(trace.get(file(from))?.get('lib')).toBe(file(expected));
          expect(await readRelationTargets(repo, 'File:' + from, 'IMPORTS')).toEqual([
            'File:' + expected,
          ]);
          expect(await readCallTargets(repo, 'Function:' + from + ':main')).toEqual([
            'Function:' + expected + ':work',
          ]);
        }
      };
      await install('');
      await fs.symlink(file('first.ts'), file('node_modules/lib.ts'), 'file');
      await runFullAnalysis(repo, OPTIONS, CALLBACKS);
      await check('first.ts');

      // No indexed file changes. A nearer installation hides the outer file, then
      // gains its own sibling. The root importer must keep its original target.
      await install(app);
      const link = await runFullAnalysis(repo, OPTIONS, CALLBACKS);
      await check('packages/lib/index.ts');
      expect(link.incrementalStats).toMatchObject({
        writeMode: 'incremental',
        changedFiles: 0,
        reparsedFiles: 0,
      });
      await fs.symlink(file('next.ts'), file(app + 'node_modules/lib.ts'), 'file');
      const peer = await runFullAnalysis(repo, OPTIONS, CALLBACKS);
      await check('next.ts');
      expect(peer.incrementalStats).toMatchObject({
        writeMode: 'incremental',
        changedFiles: 0,
        reparsedFiles: 0,
      });

      // A manifest-only directory cannot introduce another importer.
      await install(app + 'docs/');
      expect((await runFullAnalysis(repo, OPTIONS, CALLBACKS)).alreadyUpToDate).toBe(true);
    } finally {
      await closeLbug();
      restoreEnv();
      await temp.cleanup();
    }
  }, 180_000);

  // Review on #4533: removing the last recognised config used to drop the
  // recorded row digests, so every candidate compared unequal and was rewritten,
  // and restoring the config then had no baseline either.
  it('removing and restoring an unrelated last config rewrites nothing', async () => {
    const temp = await createTempDir();
    try {
      const root = await fs.realpath(temp.dbPath);
      stubIsolatedStorage(root, stubEnv);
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
      restoreEnv();
      await temp.cleanup();
    }
  }, 180_000);
});
