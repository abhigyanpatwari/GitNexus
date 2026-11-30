import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as lbugAdapter from '../../src/core/lbug/lbug-adapter.js';
import { LBUG_QUERY_BATCH_SIZE } from '../../src/core/lbug/query-batch.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { getStoragePaths } from '../../src/storage/repo-manager.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

async function readFetchState(repo: string) {
  await lbugAdapter.initLbug(getStoragePaths(repo).lbugPath, { skipFts: true });
  try {
    const targets = await lbugAdapter.executeQuery(
      "MATCH (f:File)-[e:CodeRelation]->(r:Route) WHERE e.type = 'FETCHES' " +
        'RETURN f.filePath AS client, r.id AS route ORDER BY client, route',
    );
    const [route] = await lbugAdapter.executeQuery(
      "MATCH (r:Route {id: 'Route:GET /api/users/me'}) RETURN r.unverifiedConsumers AS count",
    );
    return { targets, unverified: Number(route.count ?? 0) };
  } finally {
    await lbugAdapter.closeLbug();
  }
}

it.each([
  ['with a surviving exact target edge', true],
  ['with no surviving target edge', false],
])(
  'refreshes an unchanged route and client %s',
  async (_scenario, includeProfile) => {
    const temp = await createTempDir();
    const deletedFiles = vi.spyOn(lbugAdapter, 'deleteNodesForFiles');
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
      deletedFiles.mockClear();
      const removed = await runFullAnalysis(repo, options, callbacks);
      const removals = deletedFiles.mock.calls.flatMap(([files]) => files);
      expect(removals).toContain('guest.ts');
      expect(removals).not.toContain('me.ts');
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
      await lbugAdapter.closeLbug();
      deletedFiles.mockRestore();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  },
  180_000,
);

it('stops after a failed route count batch and retries without changing unrelated routes', async () => {
  const temp = await createTempDir();
  try {
    await lbugAdapter.initLbug(path.join(temp.dbPath, 'db'), { skipFts: true });
    const routeCount = 2 * LBUG_QUERY_BATCH_SIZE + 1;
    await lbugAdapter.executeQuery(
      `UNWIND range(0, ${routeCount}) AS i CREATE (:Route {id: 'route' + CAST(i AS STRING), unverifiedConsumers: 0})`,
    );
    const changes = Array.from({ length: routeCount }, (_, i) => ({
      id: `route${i}`,
      count: i + 1,
    }));
    const failing = [...changes];
    failing[LBUG_QUERY_BATCH_SIZE] = { id: 'missing', count: 1 };
    await expect(lbugAdapter.updateRouteConsumerCounts(failing)).rejects.toThrow(
      'A stored Route disappeared',
    );
    const [first] = await lbugAdapter.executeQuery(
      "MATCH (r:Route {id: 'route0'}) RETURN r.unverifiedConsumers AS n",
    );
    expect(Number(first.n)).toBe(1);
    const [thirdBatch] = await lbugAdapter.executePrepared(
      'MATCH (r:Route {id: $id}) RETURN r.unverifiedConsumers AS n',
      { id: changes[2 * LBUG_QUERY_BATCH_SIZE].id },
    );
    expect(Number(thirdBatch.n)).toBe(0);

    await lbugAdapter.updateRouteConsumerCounts(changes);
    const rows = await lbugAdapter.executeQuery(
      'MATCH (r:Route) RETURN r.id AS id, r.unverifiedConsumers AS n',
    );
    expect(new Map(rows.map(({ id, n }) => [id, Number(n)]))).toEqual(
      new Map([...changes.map(({ id, count }) => [id, count] as const), [`route${routeCount}`, 0]]),
    );
  } finally {
    await lbugAdapter.closeLbug();
    await temp.cleanup();
  }
});
