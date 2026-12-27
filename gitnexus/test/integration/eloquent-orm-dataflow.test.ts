/** Integration: Eloquent ORM QUERIES edges through parse + orm phase. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { generateId } from '../../src/lib/utils.js';
import {
  ormGraphIdentitySuffix,
  ormTargetKeyForTable,
} from '../../src/core/ingestion/languages/php/eloquent-target-key.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import * as adapter from '../../src/core/lbug/lbug-adapter.js';
import { getStoragePaths } from '../../src/storage/repo-manager.js';
import { execFileSync } from 'node:child_process';
import { createTempDir } from '../helpers/test-db.js';
import { emptyParseCache, loadParseCache, saveParseCache } from '../../src/storage/parse-cache.js';
import { mergeStagedDurableParsedFileStore } from '../../src/storage/parsedfile-store.js';
import { runtimeParseIdentity } from '../helpers/runtime-parse-identity.js';
import type { PipelineResult } from '../../src/types/pipeline.js';

const REPO = path.resolve(__dirname, '..', 'fixtures', 'orm-repo-php');
const CONTROLLER = 'app/Http/OrderController.php';

function queryEdgeIds(result: PipelineResult): string[] {
  const ids: string[] = [];
  for (const rel of result.graph.iterRelationships()) {
    if (rel.type === 'QUERIES') ids.push(rel.id);
  }
  return ids.sort();
}

const eloquentTableNodeId = (table: string) =>
  generateId('CodeElement', ormGraphIdentitySuffix(ormTargetKeyForTable('.', table)));

function expectControllerQueries(result: PipelineResult) {
  const fileId = generateId('File', CONTROLLER);
  const appUsersNode = eloquentTableNodeId('app_users');
  const ordersNode = eloquentTableNodeId('orders');

  const reasons = new Map<string, string>();
  for (const rel of result.graph.iterRelationships()) {
    if (rel.type !== 'QUERIES') continue;
    const source = result.graph.getNode(rel.sourceId);
    if (source?.id !== fileId) continue;
    reasons.set(rel.id, rel.reason ?? '');
  }

  expect(reasons.get(generateId('QUERIES', `${fileId}->${appUsersNode}:where`))).toBe(
    'eloquent-where',
  );
  expect(reasons.get(generateId('QUERIES', `${fileId}->${appUsersNode}:create`))).toBe(
    'eloquent-create',
  );
  expect(reasons.get(generateId('QUERIES', `${fileId}->${ordersNode}:find`))).toBe('eloquent-find');
  expect(reasons.get(generateId('QUERIES', `${fileId}->${appUsersNode}:table`))).toBe(
    'eloquent-table',
  );
}

describe('Eloquent ORM dataflow', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(REPO, () => {});
  }, 60000);

  it('creates exact QUERIES edge ids for cross-file Eloquent and DB facade on the same table', () => {
    expectControllerQueries(result);
    expect(queryEdgeIds(result)).toHaveLength(4);
  });

  it('does not create QUERIES from model-only files without query sites', () => {
    for (const rel of result.graph.iterRelationships()) {
      if (rel.type !== 'QUERIES') continue;
      const source = result.graph.getNode(rel.sourceId);
      const filePath = String(source?.properties.filePath ?? '');
      expect(filePath.includes('Models/')).toBe(false);
    }
  });

  it('replays identical QUERIES edge ids on a warm parse cache run', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'eloquent-orm-cache-'));
    try {
      const storage = path.join(temp, 'cache');
      fs.mkdirSync(storage);
      const identity = await runtimeParseIdentity();
      const coldCache = emptyParseCache(identity, {
        storagePath: storage,
        writeStoragePath: storage,
      });
      const cold = await runPipelineFromRepo(REPO, () => {}, {
        parseCache: coldCache,
        workerPoolSize: 2,
      });
      const keys = await saveParseCache(storage, coldCache);
      await mergeStagedDurableParsedFileStore(storage, storage, identity.base, new Set(keys));
      const warm = await runPipelineFromRepo(REPO, () => {}, {
        parseCache: await loadParseCache(storage, identity, storage),
        workerPoolSize: 1,
      });
      expect(warm.reparsedFileCount).toBe(0);
      expect(warm.parseCacheHitFileCount).toBe(cold.totalFileCount);
      expect(queryEdgeIds(warm)).toEqual(queryEdgeIds(cold));
      expectControllerQueries(warm);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }, 120000);

  describe('persisted analyze + DB reopen', () => {
    let home: Awaited<ReturnType<typeof createTempDir>>;
    let repoDir: string;

    beforeEach(async () => {
      home = await createTempDir();
      vi.stubEnv('GITNEXUS_HOME', home.dbPath);
      repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eloquent-orm-persist-'));
      fs.cpSync(REPO, repoDir, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: repoDir });
      execFileSync(
        'git',
        [
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@t',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'init',
        ],
        { cwd: repoDir },
      );
    });

    afterEach(async () => {
      await adapter.closeLbug();
      vi.unstubAllEnvs();
      fs.rmSync(repoDir, { recursive: true, force: true });
      await home.cleanup();
    });

    async function queryQueriesEdgesFromDisk(
      repoPath: string,
    ): Promise<Array<{ id: string; reason: string }>> {
      const { lbugPath } = getStoragePaths(repoPath);
      await adapter.initLbug(lbugPath, { skipFts: true });
      try {
        const rows = await adapter.executeQuery(
          `MATCH (f:File)-[r:CodeRelation]->(m)
           WHERE r.type = 'QUERIES' AND f.filePath = '${CONTROLLER}'
           RETURN f.id AS source, m.id AS target, r.type AS type, r.reason AS reason
           ORDER BY source, target, type`,
        );
        return rows.map((row: { source: string; target: string; reason?: string }) => {
          const reason = String(row.reason ?? '');
          const method = reason.replace(/^eloquent-/, '');
          return {
            id: generateId('QUERIES', `${row.source}->${row.target}:${method}`),
            reason,
          };
        });
      } finally {
        await adapter.closeLbug();
      }
    }

    it('persists QUERIES edge endpoints and reason across LadybugDB close and reopen', async () => {
      await runFullAnalysis(
        repoDir,
        { skipAgentsMd: true, skipFts: true, registryName: 'eloquent-orm-persist' },
        { onProgress() {} },
      );
      const diskEdges = await queryQueriesEdgesFromDisk(repoDir);
      expect(diskEdges).toHaveLength(4);
      expect(diskEdges.map((e) => e.reason).sort()).toEqual([
        'eloquent-create',
        'eloquent-find',
        'eloquent-table',
        'eloquent-where',
      ]);
      const warmPipeline = await runPipelineFromRepo(repoDir, () => {});
      expect(queryEdgeIds(warmPipeline).sort()).toEqual(diskEdges.map((e) => e.id).sort());
      expectControllerQueries(warmPipeline);
    }, 180000);
  });
});
