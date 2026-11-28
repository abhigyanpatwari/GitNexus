import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { closeLbug, executeQuery, initLbug } from '../../src/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { getStoragePaths } from '../../src/storage/repo-manager.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

async function readFetchTargets(repo: string) {
  await initLbug(getStoragePaths(repo).lbugPath, { skipFts: true });
  try {
    return await executeQuery(
      "MATCH (f:File)-[e:CodeRelation]->(r:Route) WHERE e.type = 'FETCHES' " +
        'RETURN f.filePath AS client, r.id AS route ORDER BY client, route',
    );
  } finally {
    await closeLbug();
  }
}

it('updates an unchanged client when a competing route disappears and returns', async () => {
  const temp = await createTempDir();
  try {
    const root = await fs.realpath(temp.dbPath);
    const repo = path.join(root, 'repo');
    await fs.mkdir(repo);
    vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
    vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
    vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
    vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');

    const write = (file: string, source: string) => fs.writeFile(path.join(repo, file), source);
    const route = (url: string) =>
      "import { Router } from 'express';\nconst router = Router();\n" +
      `router.get('${url}', (_req, res) => res.json({}));\n`;
    const competing = route('/api/users/guest');
    await write('.gitignore', '.gitnexus/\n');
    await write('me.ts', route('/api/users/me'));
    await write('guest.ts', competing);
    await write(
      'client.ts',
      'export const readUser = (id: string) => fetch(`/api/users/${id}`);\n',
    );
    await write('profile.ts', "export const readProfile = () => fetch('/api/users/me');\n");
    initGitRepo(repo);
    commitAll(repo, 'add two matching routes');

    const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
    const callbacks = { onProgress: () => {} };
    const profile = { client: 'profile.ts', route: 'Route:GET /api/users/me' };
    await runFullAnalysis(repo, options, callbacks);
    expect(await readFetchTargets(repo)).toEqual([profile]);

    await fs.unlink(path.join(repo, 'guest.ts'));
    commitAll(repo, 'remove the competing route');
    const removed = await runFullAnalysis(repo, options, callbacks);
    expect(removed.incrementalStats?.writeMode).toBe('incremental');
    const single = [{ client: 'client.ts', route: 'Route:GET /api/users/me' }, profile];
    expect(await readFetchTargets(repo)).toEqual(single);
    await runFullAnalysis(repo, { ...options, force: true, useParseCache: false }, callbacks);
    expect(await readFetchTargets(repo)).toEqual(single);

    await write('guest.ts', competing);
    commitAll(repo, 'restore the ambiguity');
    const restored = await runFullAnalysis(repo, options, callbacks);
    expect(restored.incrementalStats?.writeMode).toBe('incremental');
    expect(await readFetchTargets(repo)).toEqual([profile]);
  } finally {
    await closeLbug();
    vi.unstubAllEnvs();
    await temp.cleanup();
  }
}, 180_000);
