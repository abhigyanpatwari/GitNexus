/**
 * Laravel DI: full pipeline cold vs warm durable parse cache (worker parity).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  getRelationships,
  it,
  restoreEnv,
  runPipelineFromRepo,
  stubEnv,
  type PipelineResult,
  writeFixtureRepo,
} from '../../../support/fixtures.js';
import { bundledParseWorker, runtimeParseIdentity } from '../../../bundled-worker.mjs';
import {
  loadParseCache,
  pruneCache,
  saveParseCache,
  type ParseCache,
} from '../../../../../dist/storage/parse-cache.js';
import {
  getDurableParsedFileDir,
  pruneAndSaveDurableParsedFileStore,
} from '../../../../../dist/storage/parsedfile-store.js';
import { laravelDiCoreFiles } from './laravel-di-fixture.js';

const parseIdentity = await runtimeParseIdentity();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'php-laravel-di-warm-'));
afterAll(() => {
  restoreEnv();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
});

interface Runs {
  readonly cold: PipelineResult;
  readonly warm: PipelineResult;
}

function injectEdges(result: PipelineResult): string[] {
  return getRelationships(result, 'INJECTS')
    .map(
      (e) =>
        `${e.sourceFilePath}|${e.source}|${e.targetFilePath}|${e.target}|${e.rel.reason}|${e.rel.confidence}`,
    )
    .sort();
}

async function coldThenWarm(): Promise<Runs> {
  const repoRoot = path.join(temp, 'repo');
  writeFixtureRepo(repoRoot, laravelDiCoreFiles);
  const storage = fs.mkdtempSync(path.join(temp, 'cache-'));
  const coldCache: ParseCache = {
    identity: parseIdentity,
    entries: new Map(),
    usedKeys: new Set(),
    storagePath: storage,
    writeStoragePath: storage,
    onDiskKeys: new Set(),
  };
  const pipelineOpts = {
    parseCache: coldCache,
    parseWorkerUrl: bundledParseWorker,
    workerPoolSize: 1,
  };
  const cold = await runPipelineFromRepo(repoRoot, () => {}, pipelineOpts);
  pruneCache(coldCache, coldCache.usedKeys);
  const savedKeys = await saveParseCache(storage, coldCache);
  await pruneAndSaveDurableParsedFileStore(
    getDurableParsedFileDir(storage),
    parseIdentity.base,
    new Set(savedKeys),
  );
  const warmCache = await loadParseCache(storage, parseIdentity, storage);
  const warm = await runPipelineFromRepo(repoRoot, () => {}, {
    ...pipelineOpts,
    parseCache: warmCache ?? undefined,
  });
  return { cold, warm };
}

describe('Laravel DI warm durable cache (#3941)', () => {
  let runs: Runs;
  beforeAll(async () => {
    stubEnv('GITNEXUS_WORKER_READY_TIMEOUT_MS', '60000');
    runs = await coldThenWarm();
  }, 180_000);

  it('answers warm from cache without a worker pool', () => {
    expect(runs.cold.usedWorkerPool).toBe(true);
    expect(runs.warm.usedWorkerPool).toBe(false);
  });

  it('keeps the same INJECTS edges as a cold full pipeline run', () => {
    const cold = injectEdges(runs.cold);
    expect(injectEdges(runs.warm)).toEqual(cold);
    expect(cold.some((line) => line.includes('Report') && line.includes('Audit'))).toBe(true);
    expect(cold.length).toBeGreaterThanOrEqual(1);
  });
});
