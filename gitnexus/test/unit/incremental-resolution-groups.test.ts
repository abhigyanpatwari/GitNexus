import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportedLanguages } from 'gitnexus-shared';
import {
  collectResolutionConfigReadFiles,
  collectResolutionConfigReads,
  collectResolutionGroupFiles,
  hasResolutionGroups,
} from '../../src/core/incremental/resolution-groups.js';
import { VITE_CONFIG_FILES } from '../../src/core/ingestion/languages/typescript/workspace-packages.js';
import { isCsharpResolutionConfigFile } from '../../src/core/ingestion/languages/csharp/constructor-projects.js';
import {
  captureResolutionInputs,
  createResolutionInputTracker,
} from '../../src/core/incremental/resolution-inputs.js';
import { loadTsconfigIndex } from '../../src/core/ingestion/languages/typescript/tsconfig.js';
import { loadNuxtAutoImports } from '../../src/core/ingestion/languages/typescript/nuxt-auto-imports.js';
import { loadRubyResolutionConfig } from '../../src/core/ingestion/languages/ruby/resolution-config.js';
import { loadSwiftWorkspaceConfig } from '../../src/core/ingestion/languages/swift/workspace-config.js';
import { loadCsharpResolutionConfig } from '../../src/core/ingestion/languages/csharp/resolution-config.js';
import { loadRustResolutionConfig } from '../../src/core/ingestion/languages/rust/cargo-targets.js';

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

  it('includes extensionless scripts, whose language only their text names', () => {
    const files = ['app.py', 'bin/tool', 'web.ts', 'README.md'];
    const python = new Set(['app.py', 'bin/tool']);
    expect(collectResolutionGroupFiles(['bin/removed'], files)).toEqual(python);
    expect(collectResolutionGroupFiles(['lib.py'], files)).toEqual(python);
    expect(collectResolutionGroupFiles(['tsconfig.json'], files)).toEqual(
      new Set(['web.ts', 'bin/tool']),
    );
  });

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
    ['a Python file', ['web/app.ts', 'models/other.py'], true],
    ['only languages without a group', ['web/app.ts', 'models/other.rb', 'README.md'], false],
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
      'lib/main.rb',
      'Sources/App/Main.swift',
      'app/Client.cs',
      'lib/a.c',
      'lib/b.cpp',
      'lib/include.h',
      'models/Foo.py',
      'README.md',
    ];
    const jsFamily = ['web/app.ts', 'web/legacy.js', 'web/View.vue'];
    const goFiles = ['cmd/main.go', 'util/util.go'];
    const rustFiles = ['app/src/main.rs', 'liba/src/lib.rs'];
    const cFamily = ['lib/a.c', 'lib/b.cpp', 'lib/include.h'];

    it.each([
      ['tsconfig.json', jsFamily],
      ['packages/app/tsconfig.app.json', jsFamily],
      ['jsconfig.json', jsFamily],
      ['types/global.d.ts', jsFamily],
      ['types\\global.d.mts', jsFamily],
      ['types/global.d.cts', jsFamily],
      ['packages/utils/package.json', jsFamily],
      ['pnpm-workspace.yaml', jsFamily],
      ['pnpm-workspace.yml', jsFamily],
      ['lerna.json', jsFamily],
      ['go.mod', goFiles],
      ['go.work', goFiles],
      ['composer.json', ['src/Client.php']],
      ['gems/Gemfile', ['lib/main.rb']],
      ['Gemfile.lock', ['lib/main.rb']],
      ['gems/example.gemspec', ['lib/main.rb']],
      ['nested/Package.swift', ['Sources/App/Main.swift']],
      ['nested/Package@swift-6.swift', ['Sources/App/Main.swift']],
      ['Package@swift-6.4.swift', ['Sources/App/Main.swift']],
      ['nested\\Package@swift-6.4.1.swift', ['Sources/App/Main.swift']],
      ['App.xcodeproj/project.pbxproj', ['Sources/App/Main.swift']],
      ['app/App.csproj', ['app/Client.cs']],
      ['app\\Directory.Build.props', ['app/Client.cs']],
      ['Directory.Build.targets', ['app/Client.cs']],
      ['compile_flags.txt', cFamily],
      ['src/.ccls', cFamily],
      ['src/.clangd', cFamily],
      ['build/compile_commands.json', cFamily],
      ['lib\\out\\compile_commands.json', cFamily],
      ['lib/release/compile_commands.json', cFamily],
      ['CMakeLists.txt', cFamily],
      ['.vscode/c_cpp_properties.json', cFamily],
      // `cargo-targets.ts` reads workspace members and other manifests alike.
      ['Cargo.toml', rustFiles],
      ['app/Cargo.toml', rustFiles],
      ['vendor/fork/Cargo.toml', rustFiles],
      // `workspace-packages.ts` reads `build.lib.entry` from the first of these names.
      ...VITE_CONFIG_FILES.map((name): [string, string[]] => [`packages/ui/${name}`, jsFamily]),
    ])('makes every file of the reading providers a candidate when %s changes', (config, files) => {
      expect(collectResolutionGroupFiles([config], repo)).toEqual(new Set(files));
    });

    it('rechecks extensionless consumers for both tracked and ignored manifest edits', () => {
      const sources = ['lib/main.rb', 'tools/Rakefile', 'Gemfile', 'main.cpp'];
      const expected = new Set(sources.slice(0, 3));
      expect(collectResolutionGroupFiles(['Gemfile'], sources)).toEqual(expected);
      expect(collectResolutionConfigReadFiles([], sources, new Map(), new Set(['ruby']))).toEqual(
        expected,
      );
    });

    it('only matches a database at the direct build locations the C-family loader probes', () => {
      expect(
        collectResolutionGroupFiles(
          [
            'vendor/CMakeLists.txt',
            'lib\\vendor\\.clangd',
            'build/compile_flags.txt',
            'lib/cmake-build-fast/.ccls',
            'vendor/build/compile_commands.json',
            'out/nested/compile_commands.json',
            'dist/.vscode/c_cpp_properties.json',
          ],
          repo,
        ),
      ).toEqual(new Set());
    });

    it('follows the C# project reader’s Windows path comparison for MSBuild inputs', () => {
      for (const name of [
        'src\\APP.CSPROJ',
        'src/directory.build.PROPS',
        'DIRECTORY.BUILD.targets',
        'directory.packages.props',
        'directory.build.rsp',
      ]) {
        expect(isCsharpResolutionConfigFile(name, 'win32')).toBe(true);
        expect(isCsharpResolutionConfigFile(name, 'linux')).toBe(false);
      }
      expect(isCsharpResolutionConfigFile('DIRECTORY.BUILD.props.bak', 'win32')).toBe(false);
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
        'types/global.ts',
        'types/global.mts',
        'types/global.cts',
        'types/global.d.tsx',
        'types/global.d.ts.bak',
        'my-package.json',
        'go.mod.orig',
        'go.work.sum',
        'Gemfile.bak',
        'App.csproj.cache',
        'Directory.Build.props.bak',
        'compile_flags.txt.in',
        'project.pbxproj',
        'c_cpp_properties.json',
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

    it('uses recorded providers instead of guessing the owner of ambiguous headers', async () => {
      const files = ['Foo.m', 'Foo.h'];
      const root = await makeRepo({ 'compile_flags.txt': '-Iinc\n' });
      const indexed = createResolutionInputTracker(root);
      await indexed.onResolutionConfig(SupportedLanguages.ObjectiveC, undefined);
      const observed = await captureResolutionInputs(root, files, indexed.digests, [
        ...indexed.providers,
      ]);
      expect(observed.changed.size).toBe(0);
      // Legacy indexes have no provider inventory and must still discover settings.
      expect((await captureResolutionInputs(root, files)).changed).toContain(
        SupportedLanguages.CPlusPlus,
      );
    });

    it.each([
      {
        language: SupportedLanguages.Ruby,
        source: 'Rakefile',
        manifest: 'Gemfile',
        before: 'gem "client", path: "./libA"',
        after: 'gem "client", path: "./libB"',
        load: loadRubyResolutionConfig,
      },
      {
        language: SupportedLanguages.Swift,
        source: 'main.swift',
        manifest: 'Package.swift',
        before: 'let package = Package(name: "Pkg", targets: [.target(name: "Lib", path: "libA")])',
        after: 'let package = Package(name: "Pkg", targets: [.target(name: "Lib", path: "libB")])',
        load: loadSwiftWorkspaceConfig,
      },
      {
        language: SupportedLanguages.CSharp,
        source: 'App.cs',
        manifest: 'App.csproj',
        before:
          '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Remove="A.cs"/></ItemGroup></Project>',
        after:
          '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Remove="B.cs"/></ItemGroup></Project>',
        load: loadCsharpResolutionConfig,
      },
      {
        language: SupportedLanguages.Rust,
        source: 'src/lib.rs',
        manifest: 'Cargo.toml',
        before: '[package]\nname = "pkg"\nversion = "1.0.0"\nedition = "2015"\n',
        after: '[package]\nname = "pkg"\nversion = "1.0.0"\nedition = "2021"\n',
        load: loadRustResolutionConfig,
      },
    ])(
      'detects an unscanned $manifest edit using the settings consumed by the resolver',
      async ({ language, source, manifest, before, after, load }) => {
        const root = await makeRepo({ [source]: '', [manifest]: before });
        const files = [source];
        const first = await captureResolutionInputs(root, files);
        expect(first.changed).toEqual(new Set([language]));
        const loaded = await load(root);
        await fs.writeFile(path.join(root, manifest), after);
        const indexed = createResolutionInputTracker(root, first.digests);
        await indexed.onResolutionConfig(language, loaded);
        expect(indexed.digests).toEqual(first.digests);
        const next = await captureResolutionInputs(root, files, indexed.digests);
        expect(next.changed).toEqual(new Set([language]));
        expect((await captureResolutionInputs(root, files, next.digests)).changed.size).toBe(0);
      },
    );

    it('detects reordered include paths in a build tree outside the source inventory', async () => {
      const database = 'build/compile_commands.json';
      const command = (paths: string[]) =>
        JSON.stringify([{ file: 'main.cpp', arguments: ['clang++', ...paths, '-c', 'main.cpp'] }]);
      const root = await makeRepo({ [database]: command(['-Ia', '-Ib']) });
      const files = ['main.cpp', 'other.c', 'unrelated.py'];
      const initial = await captureResolutionInputs(root, files);
      const providers = new Set([SupportedLanguages.C, SupportedLanguages.CPlusPlus]);
      expect(initial.changed).toEqual(providers);
      const write = (args: string[]) => fs.writeFile(path.join(root, database), command(args));
      await write(['-O2', '-Ia', '-Ib']);
      expect((await captureResolutionInputs(root, files, initial.digests)).changed.size).toBe(0);
      await write(['-Ib', '-Ia']);
      const reordered = await captureResolutionInputs(root, files, initial.digests);
      expect(reordered.changed).toEqual(providers);
      expect(
        collectResolutionConfigReadFiles([], files, reordered.reads, reordered.changed),
      ).toEqual(new Set(['main.cpp', 'other.c']));
    });

    it.each(['directoryScopes', 'translationUnits', 'cmakeLinkHeaders'])(
      'compares %s by key while preserving the order of include paths',
      async (key) => {
        const paths = (dirs: string[]) =>
          key === 'cmakeLinkHeaders'
            ? dirs
            : { headerSearchPaths: dirs, userHeaderSearchPaths: [] };
        const snapshot = async (files: string[], dirs: string[]) => {
          const tracker = createResolutionInputTracker('.');
          await tracker.onResolutionConfig(SupportedLanguages.CPlusPlus, {
            headers: new Set(),
            [key]: new Map(files.map((file) => [file, paths(dirs)])),
          });
          return tracker.digests[SupportedLanguages.CPlusPlus];
        };
        const first = await snapshot(['a', 'b'], ['include', 'other']);
        expect(first).toBeDefined();
        expect(await snapshot(['b', 'a'], ['include', 'other'])).toEqual(first);
        expect(await snapshot(['a', 'b'], ['other', 'include'])).not.toEqual(first);
      },
    );

    it('tracks client and server mappings only for the provider that loaded them', async () => {
      const imports = '.nuxt/imports.d.ts';
      const root = await makeRepo({
        [imports]: "export { useThing } from '../lib/work'\n",
        'lib/work.ts': 'export function useThing() {}',
        'server/utils/auth.ts': 'export function verify() {}',
      });
      const before = await captureResolutionInputs(root, jsFamily);
      const nuxtAutoImports = await loadNuxtAutoImports(root);
      await fs.writeFile(
        path.join(root, imports),
        "export { useThing as renamed } from '../lib/work'\n",
      );
      const tracker = createResolutionInputTracker(root);
      await tracker.onResolutionConfig(SupportedLanguages.TypeScript, { nuxtAutoImports });
      expect(tracker.digests).toEqual(before.digests);
      const renamed = await captureResolutionInputs(root, jsFamily, tracker.digests);
      expect(renamed.changed).toEqual(new Set([SupportedLanguages.TypeScript]));
      await fs.writeFile(
        path.join(root, 'server/utils/auth.ts'),
        'export function authenticate() {}',
      );
      const server = await captureResolutionInputs(root, jsFamily, renamed.digests);
      expect(server.changed).toEqual(renamed.changed);
      expect((await captureResolutionInputs(root, jsFamily, server.digests)).changed.size).toBe(0);
    });

    it('tracks package type overrides and Express versions even for unnamed packages', async () => {
      const manifest = (type: string, express: string) =>
        JSON.stringify({ type, dependencies: { express } });
      const root = await makeRepo({
        'package.json': '{"type":"module"}',
        'web/package.json': manifest('commonjs', '^4.18.0'),
      });
      const before = await captureResolutionInputs(root, jsFamily);
      const target = path.join(root, 'web/package.json');
      await fs.writeFile(target, manifest('module', '^4.18.0'));
      const module = await captureResolutionInputs(root, jsFamily, before.digests);
      expect(module.changed).toEqual(
        new Set([
          SupportedLanguages.JavaScript,
          SupportedLanguages.TypeScript,
          SupportedLanguages.Vue,
        ]),
      );
      await fs.writeFile(target, manifest('module', '^5.0.0'));
      expect((await captureResolutionInputs(root, jsFamily, module.digests)).changed).toEqual(
        new Set([SupportedLanguages.JavaScript, SupportedLanguages.TypeScript]),
      );
    });

    it('distinguishes an empty authoritative namespace set from the implicit default', async () => {
      const mappings = { psr4: new Map([['Lib\\', ['src']]]) };
      const first = createResolutionInputTracker('.');
      await first.onResolutionConfig(SupportedLanguages.PHP, mappings);
      const next = createResolutionInputTracker('.', first.digests);
      await next.onResolutionConfig(SupportedLanguages.PHP, {
        ...mappings,
        authoritativePsr4: new Set(),
      });
      expect(next.changed).toEqual(new Set([SupportedLanguages.PHP]));
    });

    it('compares installed project settings once for the active language family', async () => {
      const base = 'node_modules/@scope/preset/base.json';
      const options = (target: string) =>
        JSON.stringify({ compilerOptions: { paths: { '@/*': ['../../../' + target + '/*'] } } });
      const root = await makeRepo({
        'tsconfig.json': '{"extends":"@scope/preset/base.json"}',
        [base]: options('first'),
      });
      const files = ['a.ts', 'b.js', 'c.vue', 'other.py', 'd.php'];
      const before = await captureResolutionInputs(root, files);
      expect(before.reads.get('typescript')).toBe(before.reads.get('javascript'));
      expect(before.reads.get('typescript')).not.toContain(base);
      expect(Object.keys(before.digests).sort()).toEqual(['javascript', 'typescript', 'vue']);
      expect(JSON.stringify(before.digests)).not.toMatch(/first|preset|node_modules/);
      await fs.writeFile(path.join(root, base), '\n' + options('first'));
      const unchanged = await captureResolutionInputs(root, files, before.digests);
      expect(unchanged.changed.size).toBe(0);
      await fs.writeFile(path.join(root, base), options('next'));
      const after = await captureResolutionInputs(root, files, before.digests);
      expect(collectResolutionConfigReadFiles([], files, after.reads, after.changed)).toEqual(
        new Set(['a.ts', 'b.js', 'c.vue']),
      );
      await fs.unlink(path.join(root, base));
      const removed = await captureResolutionInputs(root, files, after.digests);
      expect(removed.changed).toEqual(after.changed);
    });

    it('records the settings used to build the graph even when the disk has already changed', async () => {
      const root = await makeRepo({
        'tsconfig.json': '{"extends":"./settings/old.json"}',
        'settings/old.json': '{"compilerOptions":{"strict":true}}',
      });
      const files = ['caller.ts'];
      const before = await captureResolutionInputs(root, files);
      const tsconfigs = await loadTsconfigIndex(root);
      await fs.writeFile(path.join(root, 'tsconfig.json'), '{}');
      const tracker = createResolutionInputTracker(root);
      await tracker.onResolutionConfig(SupportedLanguages.TypeScript, { tsconfigs });
      expect(tracker.digests).toEqual(before.digests);
      const reads = await collectResolutionConfigReads(root, ['settings/old.json'], tracker.reads);
      expect(reads.get('typescript')).toContain('settings/old.json');
      expect((await captureResolutionInputs(root, files, tracker.digests)).changed).toEqual(
        new Set(['typescript']),
      );
    });

    it('handles a package-local manifest appearing and disappearing outside the scan', async () => {
      const root = await makeRepo({ 'api/app.php': '' });
      const files = ['api/app.php', 'a.ts', 'lib/One.php'];
      const manifest = path.join(root, 'api/composer.json');
      const empty = await captureResolutionInputs(root, files);
      expect(empty.digests).toEqual({});
      await fs.writeFile(manifest, JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'src/' } } }));
      const added = await captureResolutionInputs(root, files, empty.digests);
      expect(added.changed).toEqual(new Set(['php']));
      expect(added.digests.php).toMatch(/^[a-f0-9]{64}$/);
      expect((await captureResolutionInputs(root, files, added.digests)).changed.size).toBe(0);
      await fs.unlink(manifest);
      const deleted = await captureResolutionInputs(root, files, added.digests);
      expect(deleted.changed).toEqual(new Set(['php']));
      expect(deleted.digests).toEqual({});
    });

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
