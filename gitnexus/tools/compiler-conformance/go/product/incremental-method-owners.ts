import { execFileSync } from 'node:child_process';
import { fixtureGitExecutable } from '../../../../test/helpers/git-executable.js';
import { unlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { writeFixtureRepo } from '../../../../test/helpers/resolution-graph.js';
import path from 'node:path';
import assert from 'node:assert/strict';
import { after, it } from 'node:test';
import { closeLbug, executeQuery, initLbug } from '../../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../../dist/core/run-analyze.js';
import { getStoragePaths } from '../../../../dist/storage/repo-manager.js';
import { commitAll, initGitRepo } from '../../../../test/helpers/temp-git-repo.js';
import { createTempDir } from '../../../../test/helpers/test-db.js';

const storageKeys = [
  'GITNEXUS_HOME',
  'GITNEXUS_SHARED_STORE',
  'GITNEXUS_LBUG_EXTENSION_INSTALL',
  'GITNEXUS_STORAGE_PATH',
  'GITNEXUS_STORAGE_ROOT',
];

function storageEnvironment() {
  return Object.fromEntries(storageKeys.map((key) => [key, process.env[key]]));
}

const incomingEnvironment = storageEnvironment();
after(() => assert.deepEqual(storageEnvironment(), incomingEnvironment));

const WINDOWS_FILE = 'variants/value_windows.go';
const WINDOWS_SOURCE = 'package variants\ntype Value struct {}\n';
const LINUX_OWNER = {
  owner: 'Struct:variants/value_linux.go:Value',
  method: 'Method:variants/method.go:Value.Run#0',
};
const SENTINEL_OWNER = {
  owner: 'Struct:other/value.go:Sentinel',
  method: 'Method:other/value.go:Sentinel.Keep#0',
};

async function readOwners(repo: string): Promise<Record<string, unknown>[]> {
  await initLbug(getStoragePaths(repo).lbugPath, { skipFts: true });
  try {
    return await executeQuery(
      "MATCH (s:Struct)-[r:CodeRelation]->(m:Method) WHERE r.type = 'HAS_METHOD' " +
        'RETURN s.id AS owner, m.id AS method ORDER BY owner, method',
    );
  } finally {
    await closeLbug();
  }
}

it(
  'persists ownership changes between untouched siblings after deleting and readding a build variant',
  { timeout: 180_000 },
  async (t) => {
    const temp = await createTempDir();
    t.after(async () => {
      await closeLbug();
      await temp.cleanup();
    });
    const root = await fs.realpath(temp.dbPath);
    const previous = storageEnvironment();
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    Object.assign(process.env, {
      GITNEXUS_HOME: path.join(root, 'home'),
      GITNEXUS_SHARED_STORE: 'off',
      GITNEXUS_LBUG_EXTENSION_INSTALL: 'load-only',
    });
    delete process.env.GITNEXUS_STORAGE_PATH;
    delete process.env.GITNEXUS_STORAGE_ROOT;
    const repo = path.join(root, 'incremental');
    const coldRepo = path.join(root, 'cold');
    const sources = new Map([
      ['.gitignore', '.gitnexus/\n'],
      ['go.mod', 'module example.com/owners\n\ngo 1.22\n'],
      ['variants/value_linux.go', 'package variants\ntype Value struct {}\n'],
      [WINDOWS_FILE, WINDOWS_SOURCE],
      ['variants/method.go', 'package variants\nfunc (v Value) Run() {}\n'],
      ['other/value.go', 'package other\ntype Sentinel struct {}\nfunc (s Sentinel) Keep() {}\n'],
    ]);
    for (const target of [repo, coldRepo]) {
      writeFixtureRepo(target, Object.fromEntries(sources));
      initGitRepo(target);
      execFileSync(fixtureGitExecutable(), ['config', 'commit.gpgsign', 'false'], { cwd: target });
      commitAll(target, 'ambiguous receiver owner');
    }
    const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
    const callbacks = { onProgress: () => {} };
    const expectColdParity = async (expected: Record<string, unknown>[]): Promise<void> => {
      // The control rebuilds from source with a fresh parser pass at each stage.
      await runFullAnalysis(coldRepo, { ...options, force: true, useParseCache: false }, callbacks);
      const cold = await readOwners(coldRepo);
      assert.deepEqual(cold, expected);
      assert.deepEqual(await readOwners(repo), cold);
    };

    await runFullAnalysis(repo, options, callbacks);
    await expectColdParity([SENTINEL_OWNER]);

    // Neither endpoint of the newly resolved edge is edited. The only changed
    // path is gone, so it has no new-graph boundary edge or source to inspect.
    for (const target of [repo, coldRepo]) {
      unlinkSync(path.join(target, WINDOWS_FILE));
      commitAll(target, 'remove Windows declaration');
    }
    const removed = await runFullAnalysis(repo, options, callbacks);
    assert.partialDeepStrictEqual(removed.incrementalStats, {
      changedFiles: 1,
      deletedFiles: 1,
      writeMode: 'incremental',
    });
    await expectColdParity([SENTINEL_OWNER, LINUX_OWNER]);

    // Ambiguity must also remove the stored edge; no current HAS_METHOD edge
    // remains for boundary expansion to discover either unchanged endpoint.
    for (const target of [repo, coldRepo]) {
      writeFileSync(path.join(target, WINDOWS_FILE), WINDOWS_SOURCE);
      commitAll(target, 'restore Windows declaration');
    }
    const restored = await runFullAnalysis(repo, options, callbacks);
    assert.partialDeepStrictEqual(restored.incrementalStats, {
      changedFiles: 1,
      deletedFiles: 0,
      writeMode: 'incremental',
    });
    await expectColdParity([SENTINEL_OWNER]);
  },
);
