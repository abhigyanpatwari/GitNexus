import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { closeLbug, executeQuery, initLbug } from '../../src/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { getStoragePaths } from '../../src/storage/repo-manager.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

async function readFetchState(repo: string) {
  await initLbug(getStoragePaths(repo).lbugPath, { skipFts: true });
  try {
    const targets = await executeQuery(
      "MATCH (f:File)-[e:CodeRelation]->(r:Route) WHERE e.type = 'FETCHES' " +
        'RETURN f.filePath AS client, r.id AS route ORDER BY client, route',
    );
    const [route] = await executeQuery(
      "MATCH (r:Route {id: 'Route:GET /api/users/me'}) RETURN r.unverifiedConsumers AS count",
    );
    return { targets, unverified: Number(route.count ?? 0) };
  } finally {
    await closeLbug();
  }
}

it.each([
  ['with a surviving exact target edge', true],
  ['with no surviving target edge', false],
])(
  'refreshes an unchanged route and client %s',
  async (_scenario, includeProfile) => {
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
      await write('health.ts', route('/health'));
      await write('health-client.ts', "export const readHealth = () => fetch('/health');\n");
      await write(
        'client.ts',
        "import { request } from 'http-client';\n" +
          "export const possible = () => request('/api/users/me');\n" +
          'export const readUser = (id: string) => fetch(`/api/users/${id}`);\n',
      );
      const retainedTargets = [{ client: 'health-client.ts', route: 'Route:GET /health' }];
      if (includeProfile) {
        await write('profile.ts', "export const readProfile = () => fetch('/api/users/me');\n");
        retainedTargets.push({ client: 'profile.ts', route: 'Route:GET /api/users/me' });
      }
      initGitRepo(repo);
      commitAll(repo, 'add two matching routes');

      const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
      const callbacks = { onProgress: () => {} };
      const ambiguous = { targets: retainedTargets, unverified: 1 };
      await runFullAnalysis(repo, options, callbacks);
      expect(await readFetchState(repo)).toEqual(ambiguous);

      await fs.unlink(path.join(repo, 'guest.ts'));
      commitAll(repo, 'remove the competing route');
      const removed = await runFullAnalysis(repo, options, callbacks);
      expect(removed.incrementalStats?.writeMode).toBe('incremental');
      const single = {
        targets: [{ client: 'client.ts', route: 'Route:GET /api/users/me' }, ...retainedTargets],
        unverified: 0,
      };
      expect(await readFetchState(repo)).toEqual(single);
      await runFullAnalysis(repo, { ...options, force: true, useParseCache: false }, callbacks);
      expect(await readFetchState(repo)).toEqual(single);

      await write('guest.ts', competing);
      commitAll(repo, 'restore the ambiguity');
      const restored = await runFullAnalysis(repo, options, callbacks);
      expect(restored.incrementalStats?.writeMode).toBe('incremental');
      expect(await readFetchState(repo)).toEqual(ambiguous);
      await runFullAnalysis(repo, { ...options, force: true, useParseCache: false }, callbacks);
      expect(await readFetchState(repo)).toEqual(ambiguous);
    } finally {
      await closeLbug();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  },
  180_000,
);
