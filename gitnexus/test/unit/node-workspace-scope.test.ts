/**
 * Which directories the workspace ADMITS as packages (#2953 review).
 *
 * Reading manifests is not the same as trusting them. An earlier draft
 * registered every `package.json` the repo-wide scan found, which recreates the
 * false-positive half of #2953 from a different source: an app importing
 * registry package `foo` binds to an excluded fixture or example that happens
 * to declare `name: "foo"`. This repository is itself the example —
 * `test/fixtures/**` declares `@repo/utils` among others.
 *
 * So the boundary is the workspace declaration, and these arms are about where
 * it is read from and what it admits.
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTsModule } from '../../src/core/ingestion/languages/typescript/module-resolution.js';
import {
  importsExpressFour,
  loadNodeWorkspacePackages,
  nodePackageIsEsm,
} from '../../src/core/ingestion/languages/typescript/workspace-packages.js';

const roots: string[] = [];

/** Write a throwaway repo from a `relativePath -> contents` map. */
function repo(files: Readonly<Record<string, string>>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ws-'));
  roots.push(root);
  for (const [rel, contents] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return root;
}

const pkg = (name: string): string => JSON.stringify({ name, main: 'src/index.ts' });

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('workspace boundary', () => {
  it('keeps Vue configuration snapshots stable while rename reads fresh package data', async () => {
    const { vueScopeResolver } =
      await import('../../src/core/ingestion/languages/vue/scope-resolver.js');
    const { loadResolutionConfig, captureResolutionConfig, refreshResolutionConfig } =
      vueScopeResolver;
    if (!loadResolutionConfig || !captureResolutionConfig || !refreshResolutionConfig)
      throw new Error('Missing configuration hook');
    const root = repo({ 'app/package.json': '{"type":"module"}' });
    const files = ['app/Widget.vue'];
    const configured = (esm: boolean) => ({
      nodeWorkspacePackages: { packageModules: new Map([['app', esm]]) },
    });
    const initial = await loadResolutionConfig(root);
    const scan = await captureResolutionConfig(root, files);
    expect(initial).toMatchObject(configured(true));
    expect(scan).toMatchObject(configured(true));

    fs.writeFileSync(path.join(root, 'app/package.json'), '{"type":"commonjs"}');
    expect(await refreshResolutionConfig(root, files)).toMatchObject(configured(false));
    expect(await captureResolutionConfig(root, files)).toMatchObject(configured(true));
    expect(await captureResolutionConfig(root, [...files])).toMatchObject(configured(false));

    // Previous Vue callers passed a fresh flag before the separate refresh hook.
    const load: (root: string, fresh?: boolean) => unknown = loadResolutionConfig;
    expect(await load(root, true)).toMatchObject(configured(false));
    expect(await load(root)).toMatchObject(configured(true));
  });
  it('bounds deeply nested private targets outside the workspace without guessing a fallback', async () => {
    // Build the JSON directly so the serializer never has to recurse through the fixture.
    const depth = 10_000;
    const arrays = '['.repeat(depth) + '"./first.js"' + ']'.repeat(depth);
    const conditions = '{"default":'.repeat(depth) + '"./first.js"' + '}'.repeat(depth);
    const root = repo({
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/member/package.json': `{"name":"member","exports":{
        "./unknown":[${arrays},"./decoy.js"],"./ok":"./ok.js"
      }}`,
      'other/package.json': `{"name":"excluded","imports":{
        "#array":[${arrays},"./decoy.js"],
        "#conditions":{"import":${conditions},"default":"./decoy.js"},
        "#ok":{"unused":${conditions},"default":[{"import":"./ok.js"}]},
        "#indirect":["#array","./decoy.js"],
        "#export":["member/unknown","./decoy.js"],
        "#prior":["./ok.js",${arrays}],
        "#redirect":"#prior"
      }}`,
    });
    const workspacePackages = await loadNodeWorkspacePackages(root);
    expect(workspacePackages?.byName.has('member')).toBe(true);
    expect(workspacePackages?.byName.has('excluded')).toBe(false);
    const allFilePaths = new Set([
      'other/first.js',
      'other/decoy.js',
      'other/ok.js',
      'packages/member/first.js',
      'packages/member/decoy.js',
      'packages/member/ok.js',
    ]);
    for (const fromFile of ['other/index.mjs', 'other/index.ts']) {
      const ctx = { fromFile, allFilePaths, workspacePackages, tsconfigs: null };
      expect(resolveTsModule('#ok', ctx)).toBe('other/ok.js');
      expect(resolveTsModule('#array', ctx)).toBeNull();
      expect(resolveTsModule('#conditions', ctx)).toBeNull();
      expect(resolveTsModule('#indirect', ctx)).toBeNull();
    }
    const ctx = { fromFile: 'other/index.ts', allFilePaths, workspacePackages, tsconfigs: null };
    expect(resolveTsModule('#redirect', ctx)).toBe('other/ok.js');
    expect(resolveTsModule('member/ok', ctx)).toBe('packages/member/ok.js');
    expect(resolveTsModule('#export', ctx)).toBeNull();
  });

  it('uses the nearest package format beyond the workspace discovery depth', async () => {
    const deep = Array.from({ length: 25 }, (_, i) => `d${i}`).join('/');
    const root = repo({
      'package.json': JSON.stringify({ type: 'module', workspaces: ['packages/*'] }),
      [`${deep}/common/package.json`]: JSON.stringify({ type: 'commonjs', name: 'deep-common' }),
      [`${deep}/common/nested/package.json`]: JSON.stringify({ type: 'module' }),
      [`${deep}/untyped/package.json`]: '{}',
    });
    const packages = await loadNodeWorkspacePackages(root);
    expect(nodePackageIsEsm(`${deep}/common/src/x.js`, packages)).toBe(false);
    expect(nodePackageIsEsm(`${deep}/common/nested/x.ts`, packages)).toBe(true);
    expect(nodePackageIsEsm(`${deep}/untyped/x.js`, packages)).toBe(false);
    expect(nodePackageIsEsm(`${deep}/other/x.js`, packages)).toBe(true);
    expect(packages?.byName.has('deep-common')).toBe(false);
  });

  it('finds a deeply nested module even when no shallow package uses ESM', async () => {
    const deep = Array.from({ length: 26 }, () => 'level').join('/');
    const root = repo({ [`${deep}/package.json`]: JSON.stringify({ type: 'module' }) });
    const packages = await loadNodeWorkspacePackages(root);
    expect(nodePackageIsEsm(`${deep}/x.js`, packages)).toBe(true);
    expect(nodePackageIsEsm('outside/x.js', packages)).toBe(false);
  });

  it('skips a linked package directory beyond the discovery depth', async () => {
    const deep = Array.from({ length: 25 }, () => 'level').join('/');
    const root = repo({ [`${deep}/ordinary/package.json`]: '{"type":"module"}' });
    const other = repo({ 'package.json': '{"type":"module"}' });
    fs.symlinkSync(other, path.join(root, deep, 'linked'), 'junction');
    const packages = await loadNodeWorkspacePackages(root);
    expect(nodePackageIsEsm(`${deep}/ordinary/x.js`, packages)).toBe(true);
    expect(nodePackageIsEsm(`${deep}/missing/x.js`, packages)).toBe(false);
    expect(nodePackageIsEsm(`${deep}/linked/x.js`, packages)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'skips a linked manifest beyond the discovery depth',
    async () => {
      const deep = Array.from({ length: 25 }, () => 'level').join('/');
      const root = repo({ [`${deep}/target.json`]: '{"type":"module"}' });
      fs.symlinkSync('target.json', path.join(root, deep, 'package.json'));
      const packages = await loadNodeWorkspacePackages(root);
      expect(nodePackageIsEsm(`${deep}/x.js`, packages)).toBe(false);
    },
  );

  it('captures only governing input formats and observes edits on a fresh capture', async () => {
    const deep = Array.from({ length: 25 }, () => 'level').join('/');
    const root = repo({
      [`${deep}/used/package.json`]: '{"type":"module"}',
      [`${deep}/unused/package.json`]: '{"type":"module"}',
      [`${deep}/node_modules/ignored/package.json`]: '{"type":"module"}',
    });
    const used = `${deep}/used/src/index.js`;
    const unused = `${deep}/unused/index.js`;
    const ignored = `${deep}/node_modules/ignored/src/index.ts`;
    const unseeded = await loadNodeWorkspacePackages(root);
    expect(nodePackageIsEsm(unused, unseeded)).toBe(true);
    const filePaths = [used, `${deep}/unused/asset.svg`, ignored];
    const captured = await loadNodeWorkspacePackages(root, { scanFiles: filePaths });
    expect(nodePackageIsEsm(used, captured)).toBe(true);
    expect(captured?.packageModules?.has(`${deep}/unused`)).toBe(false);
    expect(captured?.packageModules?.has(`${deep}/node_modules/ignored`)).toBe(false);
    fs.writeFileSync(path.join(root, deep, 'used/package.json'), '{}');
    expect(nodePackageIsEsm(used, captured)).toBe(true);
    const fresh = await loadNodeWorkspacePackages(root, { fresh: true, filePaths });
    expect(nodePackageIsEsm(used, fresh)).toBe(false);
    expect(await loadNodeWorkspacePackages(root, { scanFiles: filePaths })).toBe(captured);
    const nextScan = await loadNodeWorkspacePackages(root, { scanFiles: [...filePaths] });
    expect(nodePackageIsEsm(used, nextScan)).toBe(false);
  });

  // The extensions are the ones language detection gives the JavaScript and TypeScript providers.
  it.each(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'])(
    'captures the Express declaration above a %s file beyond the discovery depth',
    async (extension) => {
      const deep = Array.from({ length: 25 }, () => 'level').join('/');
      const root = repo({ [`${deep}/app/package.json`]: '{"dependencies":{"express":"^4.21.2"}}' });
      const file = `${deep}/app/src/routes${extension}`;
      const packages = await loadNodeWorkspacePackages(root, { scanFiles: [file] });
      expect(importsExpressFour(file, { nodeWorkspacePackages: packages })).toBe(true);
    },
  );

  it('freezes the package format of a Vue script beyond the discovery depth', async () => {
    const dir = 'a/'.repeat(25) + 'app';
    const manifest = dir + '/package.json';
    const root = repo({ [manifest]: '{"type":"module"}' });
    const file = dir + '/src/App.vue';
    const packages = await loadNodeWorkspacePackages(root, { scanFiles: [file] });
    fs.writeFileSync(path.join(root, manifest), '{"type":"commonjs"}');
    expect(nodePackageIsEsm(file, packages)).toBe(true);
    const fresh = await loadNodeWorkspacePackages(root, { fresh: true, filePaths: [file] });
    expect(nodePackageIsEsm(file, fresh)).toBe(false);
  });

  it('does not capture the manifest of an unrelated asset', async () => {
    const deep = Array.from({ length: 25 }, () => 'level').join('/');
    const root = repo({ [`${deep}/app/package.json`]: '{"dependencies":{"express":"^4.21.2"}}' });
    const file = `${deep}/app/src/routes.svg`;
    const packages = await loadNodeWorkspacePackages(root, { scanFiles: [file] });
    expect(packages?.expressDirs?.has(`${deep}/app`)).toBe(false);
  });

  it('inherits the nearest parent module format without admitting packages outside the checkout', async () => {
    const parent = repo({
      'package.json': JSON.stringify({ name: 'outside', type: 'module' }),
      'app/repo/src/index.ts': '',
      'app/repo/nested/package.json': '{}',
      'app/node_modules/dependency/src/index.ts': '',
    });
    const packages = await loadNodeWorkspacePackages(path.join(parent, 'app/repo'));
    expect(nodePackageIsEsm('src/index.ts', packages)).toBe(true);
    expect(nodePackageIsEsm('nested/index.ts', packages)).toBe(false);
    expect(packages?.byName.has('outside')).toBe(false);
    const dependency = await loadNodeWorkspacePackages(
      path.join(parent, 'app/node_modules/dependency'),
    );
    expect(nodePackageIsEsm('src/index.ts', dependency)).toBe(false);
  });

  // `require('express')` resolves upward from the checkout as the module format does, so a
  // checkout inside a package that declares Express is read like one inside a package that
  // declares `"type": "module"`.
  const express = (range: string): string => JSON.stringify({ dependencies: { express: range } });
  it.each([
    ['a parent declares Express 4 and the checkout has no manifest', {}, true],
    [
      'the checkout declares Express 5 under a parent that declares 4',
      { 'app/repo': '^5.3.0' },
      false,
    ],
    [
      'the checkout declares Express 4 under a parent that declares 5',
      { 'app/repo': '^4.21.2' },
      true,
    ],
    ['the checkout manifest does not declare express', { 'app/repo': null }, true],
    ['an intermediate manifest does not declare express', { app: null }, true],
    [
      'the nearest declaring ancestor is Express 5 and a farther one is 4',
      { app: '^5.3.0' },
      false,
    ],
  ] as const)('reads the parent Express declaration: %s', async (_label, manifests, expected) => {
    const parent = repo({
      'package.json': express('~4.21.0'),
      'app/repo/src/server.ts': '',
    });
    for (const [dir, range] of Object.entries(manifests)) {
      fs.writeFileSync(
        path.join(parent, dir, 'package.json'),
        range === null ? JSON.stringify({ name: 'no-express' }) : express(range),
      );
    }
    const packages = await loadNodeWorkspacePackages(path.join(parent, 'app/repo'));
    expect(importsExpressFour('src/server.ts', { nodeWorkspacePackages: packages })).toBe(expected);
  });

  it.each([
    ['the checkout is a node_modules directory', 'node_modules/dep'],
    [
      'a node_modules directory lies between the checkout and the declaring manifest',
      'node_modules/dep/repo',
    ],
  ])(
    'does not read an Express declaration beyond a node_modules boundary: %s',
    async (_label, at) => {
      const parent = repo({
        'package.json': express('~4.21.0'),
        [`${at}/src/server.ts`]: '',
      });
      const packages = await loadNodeWorkspacePackages(path.join(parent, at));
      expect(importsExpressFour('src/server.ts', { nodeWorkspacePackages: packages })).toBe(false);
    },
  );

  it.each([
    ['is not valid JSON', '{ not json'],
    ['is not an object', 'null'],
  ])('stops at a parent manifest that %s, as the module format does', async (_label, contents) => {
    const parent = repo({
      'package.json': express('~4.21.0'),
      'app/package.json': contents,
      'app/repo/src/server.ts': '',
    });
    const packages = await loadNodeWorkspacePackages(path.join(parent, 'app/repo'));
    expect(importsExpressFour('src/server.ts', { nodeWorkspacePackages: packages })).toBe(false);
  });

  it('captures fresh rename configuration without replacing the indexing memo', async () => {
    const root = repo({ 'package.json': pkg('original') });
    const indexed = await loadNodeWorkspacePackages(root);
    fs.writeFileSync(path.join(root, 'package.json'), pkg('changed'));
    const fresh = await loadNodeWorkspacePackages(root, { fresh: true });
    expect(fresh?.byName.has('changed')).toBe(true);
    expect(fresh?.byName.has('original')).toBe(false);
    expect(await loadNodeWorkspacePackages(root)).toBe(indexed);
    expect(indexed?.byName.has('original')).toBe(true);
  });
  it('admits a package the pnpm globs declare', async () => {
    const root = repo({
      'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
      'package.json': JSON.stringify({ name: 'root', private: true }),
      'packages/utils/package.json': pkg('@repo/utils'),
    });

    const packages = await loadNodeWorkspacePackages(root);

    expect(packages?.byName.has('@repo/utils')).toBe(true);
  });

  it('refuses a package outside those globs', async () => {
    const root = repo({
      'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
      'package.json': JSON.stringify({ name: 'root', private: true }),
      'packages/utils/package.json': pkg('@repo/utils'),
      // A fixture or example. Declares a name, is not a workspace member.
      'examples/demo/package.json': pkg('lodash'),
    });

    const packages = await loadNodeWorkspacePackages(root);

    expect(packages?.byName.has('@repo/utils')).toBe(true);
    // The pointed case: an app importing registry `lodash` must not bind here.
    expect(packages?.byName.has('lodash')).toBe(false);
  });

  it('reads npm/yarn `workspaces` from the root manifest', async () => {
    const root = repo({
      'package.json': JSON.stringify({ name: 'root', workspaces: ['apps/*'] }),
      'apps/web/package.json': pkg('@repo/web'),
      'vendored/copy/package.json': pkg('@repo/vendored'),
    });

    const packages = await loadNodeWorkspacePackages(root);

    expect(packages?.byName.has('@repo/web')).toBe(true);
    expect(packages?.byName.has('@repo/vendored')).toBe(false);
  });

  it('reads the yarn object form', async () => {
    const root = repo({
      'package.json': JSON.stringify({ name: 'root', workspaces: { packages: ['apps/*'] } }),
      'apps/web/package.json': pkg('@repo/web'),
    });

    const packages = await loadNodeWorkspacePackages(root);

    expect(packages?.byName.has('@repo/web')).toBe(true);
  });

  it('prunes root artifact workspaces while keeping nested source directories', async () => {
    const root = repo({
      'package.json': JSON.stringify({
        name: 'root',
        workspaces: ['generated/*', 'packages/*/generated'],
      }),
      'generated/apiclient/package.json': pkg('@repo/root-artifact'),
      'packages/api/generated/package.json': pkg('@repo/generated-source'),
    });

    const packages = await loadNodeWorkspacePackages(root);

    expect(packages?.byName.has('@repo/root-artifact')).toBe(false);
    expect(packages?.byName.has('@repo/generated-source')).toBe(true);
  });

  it('honours a `!` exclusion', async () => {
    const root = repo({
      'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n  - "!packages/internal"\n',
      'package.json': JSON.stringify({ name: 'root' }),
      'packages/utils/package.json': pkg('@repo/utils'),
      'packages/internal/package.json': pkg('@repo/internal'),
    });

    const packages = await loadNodeWorkspacePackages(root);

    expect(packages?.byName.has('@repo/utils')).toBe(true);
    expect(packages?.byName.has('@repo/internal')).toBe(false);
  });

  it('matches `**` across segments', async () => {
    const root = repo({
      'pnpm-workspace.yaml': 'packages:\n  - "packages/**"\n',
      'package.json': JSON.stringify({ name: 'root' }),
      'packages/group/nested/package.json': pkg('@repo/nested'),
    });

    const packages = await loadNodeWorkspacePackages(root);

    expect(packages?.byName.has('@repo/nested')).toBe(true);
  });

  it('admits only the root when the repo declares no workspace', async () => {
    const root = repo({
      'package.json': pkg('just-one-package'),
      // A nested manifest in a repo with no workspace declaration is not a
      // member of anything — which is exactly this repository's own shape, and
      // why its `test/fixtures/**` manifests must not register.
      'test/fixtures/thing/package.json': pkg('@repo/utils'),
    });

    const packages = await loadNodeWorkspacePackages(root);

    expect(packages?.byName.has('just-one-package')).toBe(true);
    expect(packages?.byName.has('@repo/utils')).toBe(false);
  });

  it('gives a package with a root-less `exports` map no root entries', async () => {
    // The loader half of the rule: when `exports` is present it is the whole
    // interface, so `main` and the conventional `src/index` fallback must not
    // be offered for the bare package name.
    const root = repo({
      'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
      'package.json': JSON.stringify({ name: 'root' }),
      'packages/inner/package.json': JSON.stringify({
        name: '@repo/inner',
        main: 'src/index.ts',
        exports: { './nest': './src/nest.ts' },
      }),
    });

    const packages = await loadNodeWorkspacePackages(root);
    const inner = packages?.byName.get('@repo/inner');

    expect(inner?.entries).toEqual([]);
    expect(inner?.subpathExports.get('nest')).toEqual(['packages/inner/src/nest.ts']);
  });

  it('keeps legacy and conventional root entries when there is no `exports`', async () => {
    const root = repo({
      'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
      'package.json': JSON.stringify({ name: 'root' }),
      'packages/utils/package.json': JSON.stringify({ name: '@repo/utils', main: 'src/index.ts' }),
    });

    const packages = await loadNodeWorkspacePackages(root);

    expect(packages?.byName.get('@repo/utils')?.entries).toContain('packages/utils/src/index');
  });

  it('returns null when the repo has no manifest at all', async () => {
    const root = repo({ 'src/main.ts': 'export const x = 1;\n' });

    expect(await loadNodeWorkspacePackages(root)).toBeNull();
  });
});
