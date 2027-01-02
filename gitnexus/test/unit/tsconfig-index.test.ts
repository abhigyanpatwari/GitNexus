/**
 * `tsconfig` loading for module resolution (#2953).
 *
 * The previous loader read three filenames at the repo root, required `paths`
 * to exist, and kept only `targets[0]`. Each arm here is one of the things that
 * made it unusable for resolution — and the `extends` arms are where the
 * subtlety is, because `baseUrl` and `paths` routinely live in different files.
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  projectFileSelections,
  selectProjectRoots,
} from '../../src/core/ingestion/languages/typescript/declaration-companions.js';
import {
  type TsconfigScope,
  loadTsconfigIndex,
  projectTsconfigFor,
  sameModuleKind,
  sameResolutionOptions,
  tsconfigFor,
} from '../../src/core/ingestion/languages/typescript/tsconfig.js';

const roots: string[] = [];

function repo(files: Readonly<Record<string, string>>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-tsc-'));
  roots.push(root);
  for (const [rel, contents] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return root;
}

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('extends chains', () => {
  it('inherits `baseUrl` from the config it extends', async () => {
    const root = repo({
      'tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
      'tsconfig.json': JSON.stringify({ extends: './tsconfig.base.json' }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    expect(scope?.baseUrl).toBe('src');
  });

  it('resolves own `paths` targets against the INHERITED baseUrl', async () => {
    // The subtle one. This config declares `paths` but no `baseUrl`, so the
    // effective base is the inherited `src`. Resolving the targets against this
    // config's own directory instead loads the right alias pattern and points
    // every target at the wrong place — an alias that silently resolves to
    // nothing, or worse to a same-named file one directory up.
    const root = repo({
      'tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
      'tsconfig.json': JSON.stringify({
        extends: './tsconfig.base.json',
        compilerOptions: { paths: { '@/*': ['./features/*'] } },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    expect(scope?.paths[0]?.targets).toEqual(['src/features/*']);
  });

  it('lets an own `baseUrl` win over the inherited one', async () => {
    const root = repo({
      'tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
      'tsconfig.json': JSON.stringify({
        extends: './tsconfig.base.json',
        compilerOptions: { baseUrl: 'app', paths: { '@/*': ['./features/*'] } },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'app/main.ts');

    expect(scope?.baseUrl).toBe('app');
    expect(scope?.paths[0]?.targets).toEqual(['app/features/*']);
  });

  it('rebases a base config’s `baseUrl` to that config’s own directory', async () => {
    // `extends` does not rebase: `"baseUrl": "."` inside `configs/` means
    // `configs/`, even when extended from the repo root.
    const root = repo({
      'configs/tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
      'tsconfig.json': JSON.stringify({ extends: './configs/tsconfig.base.json' }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    expect(scope?.baseUrl).toBe('configs');
  });

  it('reads a package-form `extends` out of node_modules when it is installed', async () => {
    // `node_modules` is not INDEXED — it is dependency code, not the
    // repository's own — but that is different from not reading it. A shared
    // internal base is exactly where a monorepo puts the `paths` its packages
    // import through, so refusing to open it loses aliases the repository does
    // declare.
    const root = repo({
      'node_modules/@acme/tsconfig/tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: 'src', paths: { '~/*': ['./shared/*'] } },
      }),
      'tsconfig.json': JSON.stringify({ extends: '@acme/tsconfig' }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    // Resolved relative to the config that DECLARED them, which is tsc's rule
    // and not an artefact of reading from `node_modules`: `extends` never
    // rebases `baseUrl`. So a package base points at its own directory, and
    // that is worth pinning rather than wishing away — it is the reason a
    // published base config rarely contributes aliases a repo's own files
    // resolve through, and why the `@tsconfig/*` family (which sets `target`
    // and `lib`, never `paths`) is a no-op here either way.
    expect(scope?.baseUrl).toBe('node_modules/@acme/tsconfig/src');
    expect(scope?.paths[0]?.targets).toEqual(['node_modules/@acme/tsconfig/src/shared/*']);
  });

  // tsc 7.0.2 on these three trees: TS6053 (file 'pkg/cfg' not found) and nothing inherited for
  // the first, `cfg.json` read for the second, `cfg.json/tsconfig.json` read for the third.
  it.each([
    ['only a file with the name as written', 'pkg/cfg', { cfg: 'written' }, undefined],
    [
      'that file beside one ending in .json',
      'pkg/cfg',
      { cfg: 'written', 'cfg.json': 'json' },
      ['node_modules/pkg/json/*'],
    ],
    [
      'a directory whose name ends in .json',
      'pkg/cfg.json',
      { 'cfg.json/tsconfig.json': 'inside' },
      ['node_modules/pkg/cfg.json/inside/*'],
    ],
  ])('reads a package-form `extends` as tsc does: %s', async (_label, spec, files, expected) => {
    const aliasing = (dir: string) =>
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '~/*': [`./${dir}/*`] } } });
    const root = repo({
      ...Object.fromEntries(
        Object.entries(files).map(([file, dir]) => [`node_modules/pkg/${file}`, aliasing(dir)]),
      ),
      'tsconfig.json': JSON.stringify({ extends: spec }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    expect(scope?.paths[0]?.targets).toEqual(expected);
  });

  it('keeps the extending config’s own options when the package is not installed', async () => {
    // An un-installed checkout is a shape a static analyser must expect and a
    // compiler may refuse. Degrading to fewer resolutions is correct; inventing
    // a base is not.
    const root = repo({
      'tsconfig.json': JSON.stringify({
        extends: '@tsconfig/node20/tsconfig.json',
        compilerOptions: { baseUrl: 'src' },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    expect(scope?.baseUrl).toBe('src');
  });

  it('prefers an exact `paths` pattern over a wildcard that also matches', async () => {
    // `a` and `a*` both match `a` with the same literal prefix length, so
    // sorting on length alone left tsc's exact-wins rule to declaration order.
    const root = repo({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { 'a*': ['./wild/*'], a: ['./exact'] },
        },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');
    const exact = scope?.paths.find((mapping) => mapping.pattern === 'a');

    expect(exact?.targets).toEqual(['exact']);
  });
});

describe('which config governs a file', () => {
  it('prunes root artifact configs while keeping nested source directories', async () => {
    const root = repo({
      'generated/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: 'root-artifact' } }),
      'packages/api/generated/tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: 'src' },
      }),
    });
    const index = await loadTsconfigIndex(root);

    expect(tsconfigFor(index, 'generated/main.ts')).toBeNull();
    expect(tsconfigFor(index, 'packages/api/generated/main.ts')?.baseUrl).toBe(
      'packages/api/generated/src',
    );
  });

  it('lets a child config with no baseUrl shadow the root, rather than inheriting it', async () => {
    // The child project declares no `baseUrl`, which in TypeScript means its
    // non-relative specifiers are PACKAGE lookups. Dropping the empty child let
    // `tsconfigFor` fall through to the root and apply the root's aliases to
    // the child's files — inventing a resolution the child never declared.
    const root = repo({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
      'apps/web/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
    });
    const index = await loadTsconfigIndex(root);

    const child = tsconfigFor(index, 'apps/web/src/main.ts');
    expect(child?.dir).toBe('apps/web');
    expect(child?.baseUrl).toBeNull();
    expect(child?.paths).toEqual([]);

    // The root still governs everything outside that package.
    expect(tsconfigFor(index, 'tools/script.ts')?.baseUrl).toBe('');
  });

  it('takes the nearest config, not the root one', async () => {
    const root = repo({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
      'apps/web/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
    });
    const index = await loadTsconfigIndex(root);

    // A monorepo's per-package config is what governs that package's files;
    // the root config governing them was the old loader's whole model.
    expect(tsconfigFor(index, 'apps/web/src/main.ts')?.baseUrl).toBe('apps/web/src');
    expect(tsconfigFor(index, 'tools/script.ts')?.baseUrl).toBe('');
  });
});

describe('parsing', () => {
  it('reads a config written as JSONC', async () => {
    const root = repo({
      'tsconfig.json': `{
        // the base for absolute imports
        "compilerOptions": {
          /* block */
          "baseUrl": "src",
        },
      }`,
    });

    expect(tsconfigFor(await loadTsconfigIndex(root), 'src/a.ts')?.baseUrl).toBe('src');
  });

  it('keeps every `paths` target, in order', async () => {
    // The old loader kept `targets[0]`, which silently mis-resolves the common
    // `["./src/*", "./generated/*"]` shape.
    const root = repo({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*', './generated/*'] } },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/a.ts');

    expect(scope?.paths[0]?.targets).toEqual(['src/*', 'generated/*']);
  });

  it('encodes a repo-root target as the bare `*`', async () => {
    // `"*": ["./*"]` resolves to the repo root itself, so the repo-relative
    // prefix is empty and the suffix is the whole target. `/*` substitutes to
    // `/lib/date`, which `resolveFile` never matches — see the unit assertions
    // in `tsconfig-rebase-target.test.ts` for both path flavours.
    const root = repo({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '*': ['./*'], '@/*': ['./src/*'] } },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/a.ts');

    expect(scope?.paths.find((mapping) => mapping.pattern === '*')?.targets).toEqual(['*']);
    // The common alias is unaffected — only the empty-prefix case changes.
    expect(scope?.paths.find((mapping) => mapping.pattern === '@/*')?.targets).toEqual(['src/*']);
  });

  it('returns null for a repo with no config at all', async () => {
    expect(await loadTsconfigIndex(repo({ 'src/a.ts': '' }))).toBeNull();
  });
});

describe('solution-style configs (#4613)', () => {
  // A solution-style `tsconfig.json` (`"files": []` plus `references`) owns no
  // files: tsserver opens a file in the referenced project that includes it.
  // The nearest-config rule must not hand the file to the empty solution when
  // that project sits in the same directory (the Vite default layout).
  const references = [{ path: './tsconfig.app.json' }, { path: './tsconfig.node.json' }];
  const viteLayout = {
    'tsconfig.json': JSON.stringify({ files: [], references }),
    'tsconfig.app.json': JSON.stringify({
      compilerOptions: { module: 'esnext', paths: { '@/*': ['./src/*'] } },
      include: ['src'],
    }),
    'tsconfig.node.json': JSON.stringify({
      compilerOptions: { module: 'nodenext' },
      include: ['vite.config.ts'],
    }),
  };

  it.each([{ files: [] }, { include: [] }, { files: [], include: [] }])(
    'delegates the explicit empty selection %j to referenced projects',
    async (selection) => {
      const index = await loadTsconfigIndex(
        repo({
          ...viteLayout,
          'tsconfig.json': JSON.stringify({ ...selection, references }),
        }),
      );

      const app = projectTsconfigFor(index, 'src/components/Panel.tsx', sameResolutionOptions);
      expect(app?.paths.map((mapping) => mapping.pattern)).toEqual(['@/*']);
      expect(app?.module).toBe('esnext');
      expect(projectTsconfigFor(index, 'vite.config.ts', sameResolutionOptions)?.module).toBe(
        'nodenext',
      );
    },
  );

  it('matches an explicit filename below a wildcard directory in a referenced project', async () => {
    const index = await loadTsconfigIndex(
      repo({
        ...viteLayout,
        'tsconfig.app.json': JSON.stringify({
          compilerOptions: { paths: { '@/*': ['./src/*'] } },
          include: ['src/*/entry.ts'],
        }),
      }),
    );
    const select = (file: string) => projectTsconfigFor(index, file, sameResolutionOptions);
    expect(select('src/pkg/entry.ts')?.paths.map((mapping) => mapping.pattern)).toEqual(['@/*']);
    expect(select('src/pkg/other.ts')?.files).toEqual([]);
    expect(select('src/pkg/nested/entry.ts')?.files).toEqual([]);
  });

  it.each([
    ['src/v1.0', false],
    ['src/v1.0/**/*', true],
  ] as const)(
    'matches tsc project selection for the dotted include %s',
    async (pattern, included) => {
      const index = await loadTsconfigIndex(
        repo({
          ...viteLayout,
          'tsconfig.app.json': JSON.stringify({
            compilerOptions: { paths: { '@/*': ['./src/*'] } },
            include: [pattern],
          }),
        }),
      );
      const project = projectTsconfigFor(index, 'src/v1.0/app.ts', sameResolutionOptions);
      expect(project?.paths.some(({ pattern }) => pattern === '@/*')).toBe(included);
    },
  );

  it('uses the recursive default include for a project inside a dotted directory', async () => {
    const index = await loadTsconfigIndex(
      repo({
        'v1.0/tsconfig.json': viteLayout['tsconfig.json'],
        'v1.0/tsconfig.app.json': JSON.stringify({ compilerOptions: { module: 'esnext' } }),
        'v1.0/tsconfig.node.json': viteLayout['tsconfig.node.json'],
      }),
    );
    expect(projectTsconfigFor(index, 'v1.0/src/app.ts', sameResolutionOptions)?.module).toBe(
      'esnext',
    );
  });

  it.each([
    [{}, false, false],
    [{ include: ['**/*'] }, false, false],
    [{ exclude: [] }, true, true],
    [{ exclude: ['src'] }, true, true],
    [{ files: ['out/gen.ts'] }, true, false],
  ] as const)('applies implicit output exclusions with %j', async (selection, out, types) => {
    const index = await loadTsconfigIndex(
      repo({
        'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './app.json' }] }),
        'config/base.json': JSON.stringify({
          compilerOptions: { outDir: '../out', declaration: true, declarationDir: '../types.v1' },
        }),
        'app.json': JSON.stringify({
          extends: './config/base.json',
          compilerOptions: { module: 'esnext' },
          ...selection,
        }),
      }),
    );
    const selected = (file: string) =>
      projectTsconfigFor(index, file, sameModuleKind)?.module === 'esnext';
    expect(selected('out/gen.ts')).toBe(out);
    expect(selected('types.v1/gen.d.ts')).toBe(types);
  });

  it('applies the derived output directory after resolving extends', async () => {
    const index = await loadTsconfigIndex(
      repo({
        'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './app.json' }] }),
        'config/base.json': JSON.stringify({ compilerOptions: { outDir: '../out' } }),
        'app.json': JSON.stringify({
          extends: './config/base.json',
          compilerOptions: { outDir: 'new', module: 'esnext' },
        }),
      }),
    );
    expect(projectTsconfigFor(index, 'out/gen.ts', sameModuleKind)?.module).toBe('esnext');
    expect(projectTsconfigFor(index, 'new/gen.ts', sameModuleKind)?.module).toBeUndefined();
  });

  it('keeps the solution config for a file no referenced project includes', async () => {
    const index = await loadTsconfigIndex(repo(viteLayout));

    const scope = projectTsconfigFor(index, 'scripts/release.ts', sameResolutionOptions);
    expect(scope?.files).toEqual([]);
    expect(scope?.paths).toEqual([]);
  });

  it('uses the projects that include a file when they agree', async () => {
    const options = { compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['lib/*'] } } };
    const index = await loadTsconfigIndex(
      repo({
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: './a.project.json' }, { path: './b.project.json' }],
        }),
        'a.project.json': JSON.stringify({ ...options, include: ['src'] }),
        'b.project.json': JSON.stringify({ ...options, include: ['src', 'test'] }),
      }),
    );

    expect(
      projectTsconfigFor(index, 'src/main.ts', sameResolutionOptions)?.paths.map((m) => m.pattern),
    ).toEqual(['@lib/*']);
  });

  it('declines when the projects that include a file disagree', async () => {
    const index = await loadTsconfigIndex(
      repo({
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: './a.project.json' }, { path: './b.project.json' }],
        }),
        'a.project.json': JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['libA/*'] } },
          include: ['src'],
        }),
        'b.project.json': JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['libB/*'] } },
          include: ['src'],
        }),
      }),
    );

    // Two programs map `@lib/*` differently: picking either one would publish
    // an edge the other program contradicts, so the file keeps the solution.
    const scope = projectTsconfigFor(index, 'src/main.ts', sameResolutionOptions);
    expect(scope?.files).toEqual([]);
    expect(scope?.paths).toEqual([]);
  });

  it('compares only the options each caller reads', async () => {
    const shared = { '@/*': ['./shared/*'] };
    const index = await loadTsconfigIndex(
      repo({
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.node.json' }],
        }),
        'tsconfig.app.json': JSON.stringify({
          compilerOptions: { module: 'esnext', paths: shared },
          include: ['src', 'shared'],
        }),
        'tsconfig.node.json': JSON.stringify({
          compilerOptions: { module: 'nodenext', paths: shared },
          include: ['vite.config.ts', 'shared'],
        }),
      }),
    );

    // Both programs map `@/*` alike, so the alias resolves although their
    // `module` kinds differ; the module kind itself stays undecided.
    const resolution = projectTsconfigFor(index, 'shared/util.ts', sameResolutionOptions);
    expect(resolution?.paths.map((m) => m.pattern)).toEqual(['@/*']);
    expect(projectTsconfigFor(index, 'shared/util.ts', sameModuleKind)?.module).toBeUndefined();
  });

  it('reads the module kind when the including projects share it but not their aliases', async () => {
    const index = await loadTsconfigIndex(
      repo({
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: './a.project.json' }, { path: './b.project.json' }],
        }),
        'a.project.json': JSON.stringify({
          compilerOptions: { module: 'nodenext', paths: { '@lib/*': ['libA/*'] } },
          include: ['src'],
        }),
        'b.project.json': JSON.stringify({
          compilerOptions: { module: 'nodenext', paths: { '@lib/*': ['libB/*'] } },
          include: ['src'],
        }),
      }),
    );

    expect(projectTsconfigFor(index, 'src/main.ts', sameModuleKind)?.module).toBe('nodenext');
    expect(projectTsconfigFor(index, 'src/main.ts', sameResolutionOptions)?.paths).toEqual([]);
  });

  it('leaves a dot-prefixed directory out of an include wildcard, as tsc does', async () => {
    const index = await loadTsconfigIndex(repo(viteLayout));

    // tsc's `include` wildcards skip names that start with a dot:
    // `tsc -p tsconfig.app.json --listFilesOnly` does not list `src/.gen/g.ts`.
    expect(projectTsconfigFor(index, 'src/.gen/g.ts', sameResolutionOptions)?.files).toEqual([]);
    expect(
      projectTsconfigFor(index, 'src/gen/g.ts', sameResolutionOptions)?.paths.map((m) => m.pattern),
    ).toEqual(['@/*']);
  });

  it.each([
    {},
    { include: ['src'] },
    { files: [], include: ['src'] },
    { files: ['src/main.ts'], include: [] },
  ])('keeps a config that selects files itself in charge for %j', async (selection) => {
    const index = await loadTsconfigIndex(
      repo({
        'tsconfig.json': JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@root/*': ['src/*'] } },
          ...selection,
          references: [{ path: './tsconfig.app.json' }],
        }),
        'tsconfig.app.json': JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } },
          include: ['src'],
        }),
      }),
    );

    expect(
      projectTsconfigFor(index, 'src/main.ts', sameResolutionOptions)?.paths.map((m) => m.pattern),
    ).toEqual(['@root/*']);
  });

  it('leaves tsconfigFor, which global declarations use for ownership, on the nearest config', async () => {
    const index = await loadTsconfigIndex(repo(viteLayout));

    // Script globals keep their own program membership (#4084); only module
    // options move to the referenced project.
    expect(tsconfigFor(index, 'src/components/Panel.tsx')?.files).toEqual([]);
  });

  it('still prefers tsconfig.json over the base it extends in the same directory', async () => {
    const index = await loadTsconfigIndex(
      repo({
        'tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
        'tsconfig.json': JSON.stringify({
          extends: './tsconfig.base.json',
          compilerOptions: { paths: { '@/*': ['*'] } },
        }),
      }),
    );

    expect(
      projectTsconfigFor(index, 'src/main.ts', sameResolutionOptions)?.paths.map((m) => m.pattern),
    ).toEqual(['@/*']);
  });
});

it('matches TypeScript wildcard root priority across coexisting sibling files', () => {
  const paths = [
    'a.ts',
    'a.tsx',
    'a.d.ts',
    'a.js',
    'a.jsx',
    'b.mts',
    'b.d.mts',
    'b.mjs',
    'c.cts',
    'c.d.cts',
    'c.cjs',
    'd.d.ts',
    'd.js',
    'd.jsx',
  ];
  const files = new Set(paths);
  function selected(include: string[], explicit?: string[]) {
    const project: TsconfigScope = {
      dir: '',
      baseUrl: null,
      paths: [],
      allowJs: true,
      files: explicit,
      include,
    };
    const projects = projectFileSelections([project]);
    return paths.filter(
      (file) => explicit?.includes(file) || !selectProjectRoots(file, projects, files).next().done,
    );
  }
  expect(selected(['**/*'])).toEqual(['a.ts', 'b.mts', 'c.cts', 'c.d.cts', 'd.d.ts', 'd.js']);
  expect(selected(['*.tsx', '*.d.cts', 'b.mts', '*.js', '**/*'])).toEqual([
    'a.ts',
    'b.mts',
    'b.d.mts',
    'c.cts',
    'd.d.ts',
    'd.jsx',
  ]);
  expect(selected(['**/*'], ['a.tsx', 'c.d.cts'])).toEqual([
    'a.ts',
    'a.tsx',
    'b.mts',
    'c.cts',
    'c.d.cts',
    'd.d.ts',
    'd.js',
  ]);
  expect(selected(['*.tsx', '*.mjs', '*.cjs', '*.jsx'])).toEqual([
    'a.tsx',
    'b.mjs',
    'c.cjs',
    'd.jsx',
  ]);
});
