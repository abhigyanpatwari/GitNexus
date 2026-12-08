import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as adapter from '../../src/core/lbug/lbug-adapter.js';
import { _isTestFixturePathForTest } from '../../src/core/lbug/lbug-config.js';
import { getStoragePaths } from '../../src/storage/repo-manager.js';
import { readCallTargets } from '../helpers/incremental-test-repo.js';
import { createTempDir, type TestDBHandle } from '../helpers/test-db.js';

describe('readCallTargets', () => {
  let repo: TestDBHandle;

  beforeEach(async () => {
    repo = await createTempDir('gitnexus-test-call-targets-');
    const { lbugPath } = getStoragePaths(repo.dbPath);
    await fs.mkdir(path.dirname(lbugPath), { recursive: true });
  });

  afterEach(async () => {
    await adapter.closeLbug();
    await repo.cleanup();
  });

  it('uses a directory prefix the stale-sidecar sweep recognises as a test fixture', () => {
    expect(_isTestFixturePathForTest(path.join(repo.dbPath, 'lbug'))).toBe(true);
  });

  it.each(["Function:it's.ts:main", 'Function:back\\slash.ts:main', 'Function:a.ts:main'])(
    'reads the targets of the caller %s as a value, never as query text',
    async (caller) => {
      await adapter.initLbug(getStoragePaths(repo.dbPath).lbugPath, { skipFts: true });
      await adapter.executePrepared(
        'UNWIND $rows AS row CREATE (:Function {id: row.id, name: row.id, filePath: row.id})',
        { rows: [{ id: caller }, { id: 'Function:b.ts:zed' }, { id: 'Function:b.ts:alpha' }] },
      );
      await adapter.executePrepared(
        `MATCH (a:Function {id: $caller}), (b:Function)
         WHERE b.id <> $caller
         CREATE (a)-[:CodeRelation {type: 'CALLS'}]->(b)`,
        { caller },
      );
      await adapter.closeLbug();

      expect(await readCallTargets(repo.dbPath, caller)).toEqual([
        'Function:b.ts:alpha',
        'Function:b.ts:zed',
      ]);
    },
  );
});
