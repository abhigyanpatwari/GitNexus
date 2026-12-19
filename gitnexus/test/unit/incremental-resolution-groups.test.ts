import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectResolutionConfigReadFiles,
  collectResolutionConfigReads,
  collectResolutionGroupFiles,
  hasResolutionGroups,
} from '../../src/core/incremental/resolution-groups.js';
import { VITE_CONFIG_FILES } from '../../src/core/ingestion/languages/typescript/workspace-packages.js';

beforeEach(() => {
  vi.stubEnv('GITNEXUS_MAX_PROPERTY_DISPATCH_EDGES_PER_KEY', undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('incremental resolution groups', () => {
  it('refreshes Java across directories when an unmentioned package type changes or is deleted', () => {
    const javaFiles = ['models/Foo.java', 'generated/Mid.java', 'app/A.java'];
    const mixed = [...javaFiles, 'models/Other.py', 'models/Other.ts'];
    for (const changed of ['generated/Mid.java', 'removed/Base.java', 'New.java']) {
      expect(collectResolutionGroupFiles([changed], mixed)).toEqual(new Set(javaFiles));
    }
  });

  it.each([
    ['C#', ['App/Client.cs', 'App/AppHelper.cs', 'Lib/LibHelper.cs'], 'App/Removed.cs'],
    [
      'Kotlin',
      ['app/Client.kt', 'app/AppHelper.kt', 'lib/LibHelper.kt', 'build.gradle.kts'],
      'app/Removed.kt',
    ],
  ])(
    'refreshes every %s file when a namespace or package member is changed or deleted',
    (_label, members, deleted) => {
      const mixed = [...members, 'models/Foo.java', 'web/app.ts'];
      for (const changed of [members[1], deleted]) {
        expect(collectResolutionGroupFiles([changed], mixed)).toEqual(new Set(members));
      }
    },
  );

  const files = [
    'pkg/value_linux.go',
    'pkg/method.go',
    'pkg/internal_test.go',
    'pkg/external_test.go',
    'pkg/other.ts',
    'pkg/sub/value.go',
    'elsewhere/value.go',
  ];

  it('includes current package siblings when the changed path was deleted', () => {
    expect(collectResolutionGroupFiles(['pkg/value_windows.go'], files)).toEqual(
      new Set(files.slice(0, 4)),
    );
  });

  it('groups added and edited members without crossing directories or languages', () => {
    const changed = ['pkg/value_linux.go', 'pkg/method.go', 'pkg/new.go', 'elsewhere/value.go'];
    expect(collectResolutionGroupFiles(changed, [...files, 'pkg/new.go'])).toEqual(
      new Set([...files.slice(0, 4), 'pkg/new.go', 'elsewhere/value.go']),
    );
  });

  it('does not expand files whose provider has no resolution grouping hook', () => {
    expect(collectResolutionGroupFiles(['pkg/other.ts', 'pkg/README.md'], files)).toEqual(
      new Set(),
    );
    expect(collectResolutionGroupFiles([], files)).toEqual(new Set());
  });

  it('supports root packages and normalized directory keys for Windows paths', () => {
    expect(collectResolutionGroupFiles(['removed.go'], ['method.go', 'sub/method.go'])).toEqual(
      new Set(['method.go']),
    );
    expect(collectResolutionGroupFiles(['pkg\\removed.go'], files)).toEqual(
      new Set(files.slice(0, 4)),
    );
  });

  it.each([
    ['a Java file', ['web/app.ts', 'models/Foo.java'], true],
    ['a Go file', ['pkg/method.go'], true],
    ['a C# file', ['web/app.ts', 'App/Client.cs'], true],
    ['a Kotlin file', ['web/app.ts', 'app/Client.kt'], true],
    ['only languages without a group', ['web/app.ts', 'models/other.py', 'README.md'], false],
    ['Rust sources but no Cargo manifest', ['src/main.rs', 'src/lib.rs'], false],
    ['no files', [], false],
  ])('reports whether a repository with %s has a resolution group', (_label, paths, expected) => {
    expect(hasResolutionGroups(paths)).toBe(expected);
  });

  describe('build configuration read by a resolver (#4531)', () => {
    const repo = [
      'tsconfig.json',
      'web/app.ts',
      'web/legacy.js',
      'web/View.vue',
      'go.mod',
      'cmd/main.go',
      'util/util.go',
      'composer.json',
      'src/Client.php',
      'Cargo.toml',
      'app/Cargo.toml',
      'app/src/main.rs',
      'liba/src/lib.rs',
      'models/Foo.py',
      'README.md',
    ];
    const jsFamily = ['web/app.ts', 'web/legacy.js', 'web/View.vue'];
    const goFiles = ['cmd/main.go', 'util/util.go'];
    const rustFiles = ['app/src/main.rs', 'liba/src/lib.rs'];

    it.each([
      ['tsconfig.json', jsFamily],
      ['packages/app/tsconfig.app.json', jsFamily],
      ['jsconfig.json', jsFamily],
      ['packages/utils/package.json', jsFamily],
      ['pnpm-workspace.yaml', jsFamily],
      ['pnpm-workspace.yml', jsFamily],
      ['lerna.json', jsFamily],
      ['go.mod', goFiles],
      ['go.work', goFiles],
      ['composer.json', ['src/Client.php']],
      // `cargo-targets.ts` reads workspace members and other manifests alike.
      ['Cargo.toml', rustFiles],
      ['app/Cargo.toml', rustFiles],
      ['vendor/fork/Cargo.toml', rustFiles],
      // `workspace-packages.ts` reads `build.lib.entry` from the first of these names.
      ...VITE_CONFIG_FILES.map((name): [string, string[]] => [`packages/ui/${name}`, jsFamily]),
    ])('makes every file of the reading providers a candidate when %s changes', (config, files) => {
      expect(collectResolutionGroupFiles([config], repo)).toEqual(new Set(files));
    });

    it('treats a deleted config file like a changed one', () => {
      const withoutConfig = repo.filter((p) => p !== 'composer.json');
      expect(collectResolutionGroupFiles(['composer.json'], withoutConfig)).toEqual(
        new Set(['src/Client.php']),
      );
      const withoutManifest = repo.filter((p) => p !== 'app/Cargo.toml');
      expect(collectResolutionGroupFiles(['app/Cargo.toml'], withoutManifest)).toEqual(
        new Set(rustFiles),
      );
    });

    it('matches config names only, not lookalikes, and accepts Windows separators', () => {
      for (const path of [
        'tsconfig.json.bak',
        'my-package.json',
        'go.mod.orig',
        'go.work.sum',
        // `cargo package` keeps the unnormalized manifest under this name; no resolver reads it.
        'Cargo.toml.orig',
        'Cargo.lock',
        'MyCargo.toml',
        'rust-toolchain.toml',
      ]) {
        expect(collectResolutionGroupFiles([path], repo)).toEqual(new Set());
      }
      expect(collectResolutionGroupFiles(['sub\\go.mod'], repo)).toEqual(new Set(goFiles));
      expect(collectResolutionGroupFiles(['crates\\app\\Cargo.toml'], repo)).toEqual(
        new Set(rustFiles),
      );
    });

    it('leaves languages that read no config unaffected', () => {
      const changed = collectResolutionGroupFiles(['tsconfig.json', 'go.mod'], repo);
      expect(changed.has('models/Foo.py')).toBe(false);
      expect(changed.has('src/Client.php')).toBe(false);
      expect(changed.has('app/src/main.rs')).toBe(false);
    });

    it.each([
      ['a tsconfig', ['web/app.ts', 'tsconfig.json']],
      ['a package manifest', ['package.json', 'models/Foo.py']],
      ['a composer manifest', ['composer.json']],
      ['a Cargo manifest', ['Cargo.toml', 'src/main.rs']],
    ])('records row digests for a repository with %s', (_label, paths) => {
      expect(hasResolutionGroups(paths)).toBe(true);
    });
  });

  describe('configuration reached by following references (#4533)', () => {
    const jsFamily = ['web/app.ts', 'web/legacy.js', 'web/View.vue'];
    const repo = [...jsFamily, 'tsconfig.json', 'models/Foo.py'];
    const roots: string[] = [];

    afterEach(async () => {
      await Promise.all(
        roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
      );
    });

    async function makeRepo(files: Record<string, string | { link: string }>): Promise<string> {
      const root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-test-config-reads-')),
      );
      roots.push(root);
      for (const [name, content] of Object.entries(files)) {
        const target = path.join(root, name);
        await fs.mkdir(path.dirname(target), { recursive: true });
        if (typeof content === 'string') await fs.writeFile(target, content);
        else await fs.symlink(content.link, target, 'dir');
      }
      return root;
    }

    // As an array, so `toContain` is a plain list membership check.
    const listed = (reads: Awaited<ReturnType<typeof collectResolutionConfigReads>>): string[] => [
      ...(reads.get('typescript') ?? []),
    ];
    const readsOf = async (root: string, changed: string[]): Promise<string[]> =>
      listed(await collectResolutionConfigReads(root, changed));

    it('makes the files of the reading providers candidates when a followed file changes', () => {
      const reads = new Map(
        ['typescript', 'javascript', 'vue'].map((id) => [id, new Set(['settings/aliases.json'])]),
      );
      const candidates = (changed: string) =>
        collectResolutionConfigReadFiles([changed], repo, reads);
      expect(candidates('settings/aliases.json')).toEqual(new Set(jsFamily));
      expect(candidates('settings/other.json')).toEqual(new Set());
      expect(candidates('settings\\aliases.json')).toEqual(new Set(jsFamily));
    });

    it.each([
      [
        'a relative base with any name',
        { extends: './settings/aliases.cfg' },
        'settings/aliases.cfg',
      ],
      [
        'a base found by appending .json',
        { extends: './settings/aliases' },
        'settings/aliases.json',
      ],
      ['a base missing now', { extends: './gone/base' }, 'gone/base.json'],
      ['a project reference', { references: [{ path: './config/app.json' }] }, 'config/app.json'],
    ])('lists %s', async (_label, tsconfig, expected) => {
      const root = await makeRepo({
        'tsconfig.json': JSON.stringify(tsconfig),
        'settings/aliases.cfg': '{}',
        'settings/aliases.json': '{}',
        'config/app.json': '{}',
      });
      const reads = await readsOf(root, ['unrelated.txt']);
      expect(reads).toContain(expected);
      expect(reads).toContain('tsconfig.json');
    });

    // The base is named through a package that `node_modules` links into the repository. Whatever
    // stands at the linked path, the read lists the repository path of the base and nothing under
    // `node_modules`: that path is what a change to the base is reported as.
    it.each([
      ['a file', { 'packages/tsconfig/base.json': '{}' }],
      ['missing beside another file', { 'packages/tsconfig/other.json': '{}' }],
      ['missing with its whole directory', {}],
      // The file that was there before is deleted when a directory takes its place.
      ['a directory', { 'packages/tsconfig/base.json/notes.txt': '' }],
    ])(
      'lists a base behind a package link under its repository path when it is %s',
      async (_label, packageFiles) => {
        const root = await makeRepo({
          'tsconfig.json': JSON.stringify({ extends: '@acme/tsconfig/base.json' }),
          ...packageFiles,
          'node_modules/@acme/tsconfig': { link: '../../packages/tsconfig' },
        });
        const reads = await readsOf(root, ['packages/tsconfig/base.json']);
        expect(reads).toContain('packages/tsconfig/base.json');
        expect(reads.filter((file) => file.includes('node_modules'))).toEqual([]);
      },
    );

    it('stops following package links that point at each other', async () => {
      const root = await makeRepo({
        'tsconfig.json': JSON.stringify({ extends: '@acme/tsconfig/base.json' }),
        'node_modules/@acme/tsconfig': { link: '../other' },
        'node_modules/other': { link: './@acme/tsconfig' },
      });
      // The walk ends, and nothing under node_modules is listed.
      expect(await readsOf(root, ['unrelated.txt'])).toEqual(['tsconfig.json']);
    });

    it('lists a followed base under its repository path when the checkout is reached through a link', async () => {
      const root = await makeRepo({
        'tsconfig.json': JSON.stringify({ extends: '@acme/tsconfig/base.json' }),
        'packages/tsconfig/base.json': '{}',
        'node_modules/@acme/tsconfig': { link: '../../packages/tsconfig' },
      });
      const linkedRoot = `${root}-link`;
      await fs.symlink(root, linkedRoot, 'dir');
      roots.push(linkedRoot);
      const reads = await readsOf(linkedRoot, ['packages/tsconfig/base.json']);
      expect(reads).toContain('packages/tsconfig/base.json');
      expect(
        [...reads].filter((file) => file.startsWith('..') || file.includes('node_modules')),
      ).toEqual([]);
    });

    it('never lists a file outside the repository', async () => {
      const root = await makeRepo({
        'tsconfig.json': JSON.stringify({ extends: '../outside.json' }),
      });
      expect(
        [...(await readsOf(root, ['unrelated.txt']))].filter((f) => f.startsWith('..')),
      ).toEqual([]);
    });

    it.each([['tsconfig.json'], ['vite.config.ts']])(
      'reads nothing from the repository when only %s changed: its name already says it',
      async (changed) => {
        const root = await makeRepo({
          'tsconfig.json': '{"extends":"./base.cfg"}',
          'base.cfg': '{}',
        });
        expect((await collectResolutionConfigReads(root, [changed])).size).toBe(0);
      },
    );

    it('lists a base whose name is a source file when only that file changed', async () => {
      // `extends` reads any existing file as JSON: `base.ts` here holds `paths`, not code.
      const root = await makeRepo({
        'tsconfig.json': '{"extends":"./settings/base.ts"}',
        'settings/base.ts': '{"compilerOptions":{"paths":{}}}',
        'web/app.ts': 'export const x = 1;',
      });
      const reads = await collectResolutionConfigReads(root, ['settings/base.ts']);
      expect(listed(reads)).toContain('settings/base.ts');
      const candidates = collectResolutionConfigReadFiles(
        ['settings/base.ts'],
        ['web/app.ts', 'models/Foo.py'],
        reads,
      );
      expect(candidates).toEqual(new Set(['web/app.ts']));
    });

    it('asks the TypeScript reader about a base another provider claims by name', async () => {
      // `go.mod` is Go configuration by name; here it is a tsconfig base too.
      const root = await makeRepo({
        'tsconfig.json': '{"extends":"./settings/go.mod"}',
        'settings/go.mod': '{"compilerOptions":{"paths":{}}}',
        'web/app.ts': 'export const x = 1;',
      });
      const reads = await collectResolutionConfigReads(root, ['settings/go.mod']);
      expect(listed(reads)).toContain('settings/go.mod');
      const candidates = collectResolutionConfigReadFiles(
        ['settings/go.mod'],
        ['web/app.ts', 'cmd/main.go'],
        reads,
      );
      expect(candidates).toEqual(new Set(['web/app.ts']));
    });

    it('does not list an ordinary source file that no config read', async () => {
      const root = await makeRepo({
        'tsconfig.json': '{"extends":"./settings/base.ts"}',
        'settings/base.ts': '{}',
        'web/app.ts': 'export const x = 1;',
      });
      const reads = await collectResolutionConfigReads(root, ['web/app.ts']);
      expect(listed(reads)).not.toContain('web/app.ts');
      expect(collectResolutionConfigReadFiles(['web/app.ts'], ['web/app.ts'], reads)).toEqual(
        new Set(),
      );
    });
  });
});

describe('property-dispatch budget invalidation', () => {
  it.each([
    'added.ts',
    'removed.js',
    'pkg/deleted.go',
    'views/deleted.vue',
    'Rakefile',
    'nested/Gemfile',
    'removed/Guardfile',
    'old/Vagrantfile',
    'Brewfile',
  ])('checks current source rows after a change to %s when the budget is enabled', (changed) => {
    vi.stubEnv('GITNEXUS_MAX_PROPERTY_DISPATCH_EDGES_PER_KEY', '5');
    const sources = [
      'left.ts',
      'right.js',
      'view.vue',
      'pkg/model.go',
      'Model.java',
      'Rakefile',
      'nested/Gemfile',
      'Guardfile',
      'Vagrantfile',
      'Brewfile',
      'lib/hooks.rb',
    ];
    expect(collectResolutionGroupFiles([changed], [...sources, 'README.md'])).toEqual(
      new Set(sources),
    );
    expect(collectResolutionGroupFiles([], sources)).toEqual(new Set());
    expect(collectResolutionGroupFiles(['README.md'], sources)).toEqual(new Set());
    expect(hasResolutionGroups(['left.ts'])).toBe(true);
    expect(hasResolutionGroups(['Rakefile'])).toBe(true);
    expect(hasResolutionGroups(['README.md'])).toBe(false);
  });
});
