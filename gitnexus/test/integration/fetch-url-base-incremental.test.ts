/**
 * A base constant lives in one module and the requests through it in others.
 * When only the constant changes, an incremental analyze must move the links
 * of the unchanged clients, and agree with a full analyze of the same commit.
 *
 * The test opens the graph database, so it runs in the `lbug-db` project
 * (`vitest.config.ts`, and `scripts/cross-platform-tests.ts` for the other
 * platforms).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as lbugAdapter from '../../src/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { getStoragePaths } from '../../src/storage/repo-manager.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

async function readFetchTargets(repo: string) {
  await lbugAdapter.initLbug(getStoragePaths(repo).lbugPath, { skipFts: true });
  try {
    return await lbugAdapter.executeQuery(
      "MATCH (f:File)-[e:CodeRelation]->(r:Route) WHERE e.type = 'FETCHES' " +
        'RETURN f.filePath AS client, r.id AS route ORDER BY client, route',
    );
  } finally {
    await lbugAdapter.closeLbug();
  }
}

it('moves the links of unchanged clients when the base constant changes', async () => {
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
    const constants = (base: string) => `export const API_BASE = '${base}';\n`;
    await write('.gitignore', '.gitnexus/\n');
    await write('v1.ts', route('/api/users'));
    await write('v2.ts', route('/v2/users'));
    await write('plain.ts', route('/users'));
    await write('constants.ts', constants('/api'));
    await write(
      'client.ts',
      "import { API_BASE } from './constants';\n" +
        'export const readUsers = () => fetch(`${API_BASE}/users`);\n',
    );
    initGitRepo(repo);
    commitAll(repo, 'request the users under /api');

    const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
    const callbacks = { onProgress: () => {} };
    // The URL as written reaches `/users` at every stage; the base path adds
    // the route it is served under.
    const linkedTo = (...routeIds: string[]) =>
      routeIds.map((route) => ({ client: 'client.ts', route }));
    const underApi = linkedTo('Route:GET /api/users', 'Route:GET /users');
    const underV2 = linkedTo('Route:GET /users', 'Route:GET /v2/users');
    await runFullAnalysis(repo, options, callbacks);
    expect(await readFetchTargets(repo)).toEqual(underApi);

    await write('constants.ts', constants('/v2'));
    commitAll(repo, 'move the base to /v2');
    const moved = await runFullAnalysis(repo, options, callbacks);
    expect(moved.incrementalStats?.writeMode).toBe('incremental');
    expect(await readFetchTargets(repo)).toEqual(underV2);
    await runFullAnalysis(repo, { ...options, force: true, useParseCache: false }, callbacks);
    expect(await readFetchTargets(repo)).toEqual(underV2);

    // A base under which no route is served leaves the URL as written alone.
    await write('constants.ts', constants('/v3'));
    commitAll(repo, 'move the base to a path nothing serves');
    const unserved = await runFullAnalysis(repo, options, callbacks);
    expect(unserved.incrementalStats?.writeMode).toBe('incremental');
    expect(await readFetchTargets(repo)).toEqual(linkedTo('Route:GET /users'));
    await runFullAnalysis(repo, { ...options, force: true, useParseCache: false }, callbacks);
    expect(await readFetchTargets(repo)).toEqual(linkedTo('Route:GET /users'));

    await write('constants.ts', constants('/api'));
    commitAll(repo, 'restore the base');
    const restored = await runFullAnalysis(repo, options, callbacks);
    expect(restored.incrementalStats?.writeMode).toBe('incremental');
    expect(await readFetchTargets(repo)).toEqual(underApi);
  } finally {
    await lbugAdapter.closeLbug();
    vi.unstubAllEnvs();
    await temp.cleanup();
  }
}, 240_000);
