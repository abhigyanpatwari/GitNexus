import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { commitAll, initGitRepo } from './temp-git-repo.js';
import { readRelationTargets } from './incremental-test-repo.js';
import { createTempDir } from './test-db.js';

import type { runFullAnalysis } from '../../src/core/run-analyze.js';
import type { closeLbug } from '../../src/core/lbug/lbug-adapter.js';
import type { ResolutionTests } from './resolution-matrix.js';

interface IncrementalRuntime {
  runFullAnalysis: typeof runFullAnalysis;
  closeLbug: typeof closeLbug;
  stubEnv(name: string, value: string | undefined): void;
  restoreEnv(): void;
  expect: ResolutionTests['expect'];
}

// #4531: editing build configuration (path aliases, package names, module
// paths, autoload maps) re-targets imports between files that did not change.
// Nothing imports the config file, so the importer walk never reaches those
// files; only a cold rebuild re-bound their IMPORTS and CALLS edges.
export interface ConfigCase {
  name: string;
  files: Record<string, string>;
  /** New contents per path; null deletes the file. */
  edit: Record<string, string | null>;
  /** Also compare the persisted imports of this file against a cold rebuild. */
  importsFrom?: string;
  /** A dependency installation can change the input without touching Git. */
  sameHead?: boolean;
  /** Use a File ID for a language whose include has no callable target. */
  relation?: 'IMPORTS' | 'CALLS';
  caller: string;
  before: string[];
  after: string[];
}

// A type in the caller's own namespace/package shadows a same-named type the
// caller imports. Same-namespace visibility creates no IMPORTS edge, so the
// importer walk never reaches the unchanged caller when the shadowing file is
// deleted or re-added, and only a cold rebuild re-binds its call.
export interface ShadowCase {
  language: string;
  files: Record<string, string>;
  shadowFile: string;
  shadowWithoutMethod: string;
  caller: string;
  shadowTarget: string;
  importedTarget: string;
}

export async function writeFiles(
  target: string,
  files: Record<string, string | null>,
): Promise<void> {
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

export async function makeRepo(target: string, files: Record<string, string>): Promise<void> {
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, '.gitignore'), '.gitnexus/\n');
  await writeFiles(target, files);
  initGitRepo(target);
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: target });
  commitAll(target, 'initial layout');
}

export function stubIsolatedStorage(root: string, stubEnv: IncrementalRuntime['stubEnv']): void {
  stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
  stubEnv('GITNEXUS_STORAGE_PATH', undefined);
  stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
  stubEnv('GITNEXUS_SHARED_STORE', 'off');
  stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
}

export const OPTIONS = { skipAgentsMd: true, skipSkills: true, skipFts: true };
export const CALLBACKS = { onProgress: () => {} };

/** Compare persisted calls in an unchanged caller with a fresh, uncached analysis after every edit. */
export function registerIncrementalCases({
  runFullAnalysis,
  closeLbug,
  stubEnv,
  restoreEnv,
  expect,
}: IncrementalRuntime) {
  return async (c: ConfigCase | ShadowCase) => {
    const temp = await createTempDir();
    try {
      const root = await fs.realpath(temp.dbPath);
      stubIsolatedStorage(root, stubEnv);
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
        const relation = ('relation' in c && c.relation) || 'CALLS';
        const cold = await readRelationTargets(coldRepo, c.caller, relation);
        expect(cold).toEqual(expected);
        expect(await readRelationTargets(repo, c.caller, relation)).toEqual(cold);
        if ('importsFrom' in c && c.importsFrom) {
          const source = 'File:' + c.importsFrom;
          const imports = await readRelationTargets(coldRepo, source, 'IMPORTS');
          expect(imports.length > 0).toEqual(true);
          expect(await readRelationTargets(repo, source, 'IMPORTS')).toEqual(imports);
        }
      };

      await runFullAnalysis(repo, options, callbacks);
      if ('shadowFile' in c) {
        await expectColdParity([c.shadowTarget]);

        // Only the shadowing file changes; caller and imported type are untouched.
        for (const target of [repo, coldRepo]) {
          await fs.unlink(path.join(target, c.shadowFile));
          commitAll(target, 'remove the shadowing type');
        }
        const removed = await runFullAnalysis(repo, options, callbacks);
        expect(removed.incrementalStats).toMatchObject({
          deletedFiles: 1,
          writeMode: 'incremental',
        });
        await expectColdParity([c.importedTarget]);

        // The re-added type shadows the import again but lacks the method, so
        // the stored edge to the imported type must be removed.
        for (const target of [repo, coldRepo]) {
          await fs.writeFile(path.join(target, c.shadowFile), c.shadowWithoutMethod);
          commitAll(target, 'restore the shadowing type without the method');
        }
        const restored = await runFullAnalysis(repo, options, callbacks);
        expect(restored.incrementalStats).toMatchObject({
          deletedFiles: 0,
          writeMode: 'incremental',
        });
        await expectColdParity([]);
      } else {
        await expectColdParity(c.before);

        // Only configuration changes; the caller and both targets are untouched.
        for (const target of [repo, coldRepo]) {
          await writeFiles(target, c.edit);
          if (!c.sameHead) commitAll(target, 'edit build configuration');
        }
        const edited = await runFullAnalysis(repo, options, callbacks);
        expect(edited.incrementalStats).toMatchObject({ writeMode: 'incremental' });
        await expectColdParity(c.after);
        if (c.sameHead) {
          const unchanged = await runFullAnalysis(repo, options, callbacks);
          expect(unchanged.alreadyUpToDate).toEqual(true);
        }
      }
    } finally {
      await closeLbug();
      restoreEnv();
      await temp.cleanup();
    }
  };
}
