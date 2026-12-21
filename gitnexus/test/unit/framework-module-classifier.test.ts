import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadTsconfigIndex } from '../../src/core/ingestion/languages/typescript/tsconfig.js';
import { frameworkModuleClassifier } from '../../src/core/ingestion/languages/typescript/framework-module-classifier.js';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-module-classifier-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return root;
}

describe('frameworkModuleClassifier', () => {
  it('reads path aliases only from the tsconfig that governs the importer', async () => {
    const tsconfigs = await loadTsconfigIndex(
      repo({
        'packages/web/tsconfig.json': JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@web/*': ['src/*'] } },
        }),
        'packages/api/tsconfig.json': JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { 'fs/*': ['src/*'] } },
        }),
      }),
    );
    const modules = frameworkModuleClassifier(() => ({ tsconfigs }));
    expect(modules.mayBeLocal('packages/web/src/server.ts', '@web/paths')).toBe(true);
    // `@web/*` is another project's alias: from the API package it names a package.
    expect(modules.mayBeLocal('packages/api/src/server.ts', '@web/paths')).toBe(false);
    // An alias wins over a built-in's name, as TypeScript resolves it.
    expect(modules.mayBeLocal('packages/api/src/server.ts', 'fs/routes')).toBe(true);
    expect(modules.mayBeLocal('packages/web/src/server.ts', 'fs/routes')).toBe(false);
  });

  it('treats relative and #imports specifiers as local, built-ins and packages as external', () => {
    const modules = frameworkModuleClassifier(() => undefined);
    expect(modules.mayBeLocal('src/a.ts', './missing')).toBe(true);
    expect(modules.mayBeLocal('src/a.ts', '#config')).toBe(true);
    expect(modules.mayBeLocal('src/a.ts', 'node:fs')).toBe(false);
    expect(modules.mayBeLocal('src/a.ts', 'fs/promises')).toBe(false);
    expect(modules.mayBeLocal('src/a.ts', 'lodash')).toBe(false);
    expect(modules.runsCode('src/a.vue')).toBe(true);
    expect(modules.runsCode('src/a.json')).toBe(false);
  });
});
