import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runtimeParseIdentity } from '../bundled-worker.mjs';
import { compareCodeUnits } from '../compare.mjs';
import { runPipelineFromRepo, writeFixtureRepo, type PipelineResult } from './fixtures.js';
import { loadParseCache, saveParseCache } from '../../../dist/storage/parse-cache.js';

function calls({ graph }: PipelineResult) {
  return Array.from(
    graph.iterRelationshipsByType('CALLS'),
    (edge) => edge.sourceId + ' -> ' + edge.targetId,
  ).sort(compareCodeUnits);
}

/** Replay the worker's per-file packs, which store both parse facts and scopes. */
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
    await saveParseCache(storage, cache);
    const replay = await loadParseCache(storage, identity, storage);
    const published = replay.fileResults?.live;
    assert.ok(published, 'Expected a file result store on disk');
    const scopes = [...published.records.values()].filter((record) => record.scopesLength > 0);
    assert.deepEqual(
      scopes.map((record) => record.path).sort(compareCodeUnits),
      Object.keys(files).sort(compareCodeUnits),
    );
    const warm = await runPipelineFromRepo(root, () => {}, {
      workerPoolSize: 1,
      parseCache: replay,
    });
    assert.equal(warm.usedWorkerPool, false);
    assert.equal(warm.parseCacheHitFileCount, Object.keys(files).length);
    assert.deepEqual(warm.scopeExtractionFailures, []);
    assert.deepEqual(calls(warm), calls(cold));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
