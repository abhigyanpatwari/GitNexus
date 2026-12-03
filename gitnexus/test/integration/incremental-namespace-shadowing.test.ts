import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { closeLbug, executeQuery, initLbug } from '../../src/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { getStoragePaths } from '../../src/storage/repo-manager.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

// A type in the caller's own namespace/package shadows a same-named type the
// caller imports. Same-namespace visibility creates no IMPORTS edge, so the
// importer walk never reaches the unchanged caller when the shadowing file is
// deleted or re-added, and only a cold rebuild re-binds its call.
interface ShadowCase {
  language: string;
  files: Record<string, string>;
  shadowFile: string;
  shadowWithoutMethod: string;
  caller: string;
  shadowTarget: string;
  importedTarget: string;
}

const CASES: ShadowCase[] = [
  {
    language: 'C#',
    files: {
      'Client.cs':
        'using Lib;\nnamespace App { public class Client { public void Run() { Helper.Do(); } } }\n',
      'AppHelper.cs':
        'namespace App { public static class Helper { public static void Do() { } } }\n',
      'LibHelper.cs':
        'namespace Lib { public static class Helper { public static void Do() { } } }\n',
    },
    shadowFile: 'AppHelper.cs',
    shadowWithoutMethod:
      'namespace App { public static class Helper { public static void Other() { } } }\n',
    caller: 'Method:Client.cs:Client.Run#0',
    shadowTarget: 'Method:AppHelper.cs:Helper.Do#0',
    importedTarget: 'Method:LibHelper.cs:Helper.Do#0',
  },
  {
    language: 'Kotlin',
    files: {
      'Client.kt': 'package app\nimport lib.*\nclass Client { fun run() { Helper.doIt() } }\n',
      'AppHelper.kt': 'package app\nobject Helper { fun doIt() {} }\n',
      'LibHelper.kt': 'package lib\nobject Helper { fun doIt() {} }\n',
    },
    shadowFile: 'AppHelper.kt',
    shadowWithoutMethod: 'package app\nobject Helper { fun other() {} }\n',
    caller: 'Method:Client.kt:Client.run#0',
    shadowTarget: 'Method:AppHelper.kt:Helper.doIt#0',
    importedTarget: 'Method:LibHelper.kt:Helper.doIt#0',
  },
];

async function readCallTargets(repo: string, caller: string): Promise<string[]> {
  await initLbug(getStoragePaths(repo).lbugPath, { skipFts: true });
  try {
    const rows = await executeQuery(
      "MATCH (a)-[r:CodeRelation]->(b) WHERE r.type = 'CALLS' AND a.id = " +
        `'${caller}' RETURN b.id AS target ORDER BY target`,
    );
    return rows.map((row) => String(row.target));
  } finally {
    await closeLbug();
  }
}

describe('incremental analyze re-binds unchanged callers when a same-namespace type changes', () => {
  it.each(CASES)(
    '$language: deleting and re-adding the shadowing type matches a cold rebuild',
    async (c) => {
      const temp = await createTempDir();
      try {
        const root = await fs.realpath(temp.dbPath);
        vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
        vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
        vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
        vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
        vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
        const repo = path.join(root, 'incremental');
        const coldRepo = path.join(root, 'cold');
        for (const target of [repo, coldRepo]) {
          await fs.mkdir(target, { recursive: true });
          await fs.writeFile(path.join(target, '.gitignore'), '.gitnexus/\n');
          for (const [file, source] of Object.entries(c.files)) {
            await fs.writeFile(path.join(target, file), source);
          }
          initGitRepo(target);
          execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: target });
          commitAll(target, 'shadowing type in the caller namespace');
        }
        const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
        const callbacks = { onProgress: () => {} };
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
      } finally {
        await closeLbug();
        vi.unstubAllEnvs();
        await temp.cleanup();
      }
    },
    180_000,
  );
});
