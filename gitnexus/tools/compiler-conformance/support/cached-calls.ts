import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runtimeParseIdentity } from '../bundled-worker.mjs';
import { compareCodeUnits } from '../compare.mjs';
import { runPipelineFromRepo, writeFixtureRepo, type PipelineResult } from './fixtures.js';
import { loadParseCache, saveParseCache } from '../../../dist/storage/parse-cache.js';
import {
  getDurableParsedFileDir,
  pruneAndSaveDurableParsedFileStore,
} from '../../../dist/storage/parsedfile-store.js';

function calls({ graph }: PipelineResult) {
  return Array.from(
    graph.iterRelationshipsByType('CALLS'),
    (edge) => edge.sourceId + ' -> ' + edge.targetId,
  ).sort(compareCodeUnits);
}

/** Exercise worker serialization and durable scope replay on the same sources. */
export async function assertCachedCalls(files: Record<string, string>, expected: string[]) {
  const identity = await runtimeParseIdentity();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-call-replay-'));
  const root = path.join(temp, 'repo');
  const storage = path.join(temp, 'store');
  try {
    fs.mkdirSync(root);
    writeFixtureRepo(root, files);
    const cache = await loadParseCache(storage, identity, storage);
    const cold = await runPipelineFromRepo(root, () => {}, {
      workerPoolSize: 1,
      parseCache: cache,
    });
    assert.equal(cold.usedWorkerPool, true);
    assert.deepEqual(calls(cold), [...expected].sort(compareCodeUnits));
    const keys = await saveParseCache(storage, cache);
    await pruneAndSaveDurableParsedFileStore(
      getDurableParsedFileDir(storage),
      identity.base,
      new Set(keys),
    );
    const warm = await runPipelineFromRepo(root, () => {}, {
      workerPoolSize: 1,
      parseCache: await loadParseCache(storage, identity, storage),
    });
    assert.equal(warm.usedWorkerPool, false);
    assert.equal(warm.parseCacheHitFileCount, Object.keys(files).length);
    assert.deepEqual(warm.scopeExtractionFailures, []);
    assert.deepEqual(calls(warm), calls(cold));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
