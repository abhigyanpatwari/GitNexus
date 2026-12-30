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

/** Verify the exact call site in addition to the complete list of source and target pairs. */
export function assertCallAt(
  graph: PipelineResult['graph'],
  caller: string,
  target: string,
  span: string,
) {
  const id = 'rel:CALLS:' + caller + '->' + target + ':' + span;
  assert.ok(graph.getRelationship(id), id);
}

/** Replay the worker's per-file packs, which store both parse facts and scopes. */
export async function assertCachedCalls(
  files: Record<string, string>,
  expected: string[],
  verify?: (result: PipelineResult) => void,
) {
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
    verify?.(cold);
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
    const callEdges = ({ graph }: PipelineResult) =>
      [...graph.iterRelationshipsByType('CALLS')].sort((a, b) => compareCodeUnits(a.id, b.id));
    assert.deepEqual(callEdges(warm), callEdges(cold));
    verify?.(warm);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
