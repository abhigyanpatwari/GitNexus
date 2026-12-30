import path from 'node:path';
import fs from 'node:fs/promises';
import lbug from '@ladybugdb/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VectorStore,
  type VectorNodeReceipt,
  type VectorStoreOptions,
} from '../../src/core/lbug/vector-store.js';
import { resolveAnalysisResourceBudget } from '../../src/core/analysis-resource-budget.js';
import { openLbugConnection, closeLbugConnection } from '../../src/core/lbug/lbug-config.js';
import { createTempDir, type TestDBHandle } from '../helpers/test-db.js';
import { EmbeddingGraphSource } from '../../src/core/lbug/embedding-source.js';
import { runEmbeddingJob } from '../../src/core/embeddings/embedding-job-runner.js';
import {
  createEmbeddingWorkManifest,
  loadEmbeddingWorkManifest,
} from '../../src/core/embeddings/embedding-work-manifest.js';
import { EmbeddingJobJournal } from '../../src/storage/embedding-job-journal.js';
import { HttpEmbeddingError } from '../../src/core/embeddings/http-client.js';
import type { EmbeddableNode } from '../../src/core/embeddings/types.js';
import { iterateEmbeddingInputs } from '../../src/core/embeddings/embedding-inputs.js';
import { resolveEmbeddingConfig } from '../../src/core/embeddings/config.js';
import { createHash, randomUUID } from 'node:crypto';
import { searchVectorGeneration } from '../../src/core/embeddings/vector-generation-search.js';
import * as readerPool from '../../src/core/lbug/pool-adapter.js';
import type { RepoMeta } from '../../src/storage/repo-meta.js';
import { saveMeta, loadMeta } from '../../src/storage/repo-manager.js';
import { publishVectorGeneration } from '../../src/core/embeddings/vector-publication.js';
import {
  prepareAnalysisPublication,
  publishPreparedAnalysis,
} from '../../src/core/analysis-publication.js';
import { ExtensionManager } from '../../src/core/lbug/extension-loader.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { CircuitOpenError } from 'gitnexus-shared';

let temporary: TestDBHandle | undefined;
let store: VectorStore;
const chunk = (chunkIndex: number) => ({
  chunkIndex,
  startLine: 1,
  endLine: 2,
  embedding: [0.1, 0.2, 0.3, 0.4],
});
/** A reuse source whose unit lookup answers each node independently. */
const reuseEach = (receipt: (nodeId: string, contentHash: string) => VectorNodeReceipt | null) => ({
  async reusableNodes(requests: ReadonlyArray<{ nodeId: string; contentHash: string }>) {
    const found = new Map<string, VectorNodeReceipt>();
    for (const { nodeId, contentHash } of requests) {
      const match = receipt(nodeId, contentHash);
      if (match) found.set(nodeId, match);
    }
    return found;
  },
});
async function setup() {
  temporary = await createTempDir();
  vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'never');
  const options: VectorStoreOptions = {
    directory: temporary.dbPath,
    identity: 'a'.repeat(64),
    dimensions: 4,
    bufferPoolBytes: 64 * 1024 * 1024,
    threads: 1,
    batchBytes: 64 * 1024,
    mode: 'create',
  };
  store = await VectorStore.open(options);
  return options;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await store?.close();
  store = undefined;
  await temporary?.cleanup();
  temporary = undefined;
  vi.unstubAllEnvs();
});

async function runnerFixture(
  count: number,
  content = 'const value = "漢😀";',
  nodeLabel: EmbeddableNode['label'] = 'Const',
) {
  const options = await setup();
  const node = (id: string): EmbeddableNode => ({
    id,
    name: id.split(':').at(-1),
    label: nodeLabel,
    filePath: 'source.ts',
    content,
    startLine: 1,
    endLine: 1,
  });
  const fetch = vi.fn(async (_label: string, ids: readonly string[]) => ids.map(node));
  const source = {
    async *scan(label: string) {
      if (label !== nodeLabel) return;
      for (let i = 0; i < count; i++)
        yield {
          id: `${nodeLabel}:source.ts:n${String(i).padStart(5, '0')}`,
          contentBytes: Buffer.byteLength(content),
          metadataBytes: 1024,
        };
    },
    fetch,
  };
  const manifest = await createEmbeddingWorkManifest(options.directory, 'source', source);
  let journal = await EmbeddingJobJournal.create(options.directory, options.identity, manifest);
  const initializeProvider = vi.fn(async () => {});
  const provider = vi.fn(async (texts: string[]) =>
    texts.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4])),
  );
  const run = (extra = {}) =>
    runEmbeddingJob({
      directory: options.directory,
      manifest,
      source,
      journal,
      store,
      queueBytes: 32 * 1024 * 1024,
      config: { subBatchSize: 8, maxInputChars: 1024 },
      provider,
      initializeProvider,
      ...extra,
    });
  const reopen = async (recover = false) => {
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'resume' });
    const selection = await loadEmbeddingWorkManifest(options.directory, 'source');
    journal = await (recover ? EmbeddingJobJournal.recover : EmbeddingJobJournal.open).call(
      EmbeddingJobJournal,
      options.directory,
      options.identity,
      selection,
    );
  };
  return {
    options,
    source,
    manifest,
    get journal() {
      return journal;
    },
    initializeProvider,
    provider,
    run,
    reopen,
  };
}

describe('rebased pending vector inputs', () => {
  it('reuses matching groups in place, relocates lines, recomputes changed inputs and prunes deleted nodes', async () => {
    const f = await runnerFixture(2);
    const { contentHashForNode } = await import('../../src/core/embeddings/embedding-pipeline.js');
    const { resolveEmbeddingConfig } = await import('../../src/core/embeddings/config.js');
    const ids = ['Const:source.ts:n00000', 'Const:source.ts:n00001', 'Const:source.ts:deleted'];
    const nodes = await f.source.fetch('Const', ids);
    const hash = contentHashForNode(
      nodes[0],
      resolveEmbeddingConfig({ subBatchSize: 8, maxInputChars: 1024 }),
    );
    for (const [i, id] of ids.entries()) {
      const inputHash = i === 0 ? hash : 'previous-input';
      await store.beginNodes([
        { nodeId: id, contentHash: inputHash, sourceStartLine: 9, sourceEndLine: 9 },
      ]);
      await store.append(id, inputHash, [{ ...chunk(0), startLine: 9, endLine: 9 }]);
      const receipt = await store.finishNode(id, inputHash, 1);
      await store.checkpointUnit([receipt]);
    }
    const inode = (await fs.stat(path.join(f.options.directory, 'vectors'))).ino;
    const result = await f.run({ revalidateStoredInputs: true });
    expect(result.state).toMatchObject({
      completedNodes: 1,
      reusedNodes: 1,
      failedNodes: 0,
      chunks: 2,
    });
    expect(f.provider.mock.calls.flatMap(([texts]) => texts)).toHaveLength(1);
    expect(await store.reusable(ids[2], 'previous-input')).toBeNull();
    const moved = await store.reusable(ids[0], hash);
    expect(moved).toMatchObject({ sourceStartLine: 1, sourceEndLine: 1 });
    if (!moved) throw new Error('Matching input was not retained');
    expect(await store.readChunks(moved, 0, 1)).toMatchObject([{ startLine: 1, endLine: 1 }]);
    expect((await fs.stat(path.join(f.options.directory, 'vectors'))).ino).toBe(inode);
  });

  it('revalidates a rebased unit with one relocation commit instead of one per node (#3870)', async () => {
    const f = await runnerFixture(64);
    const { contentHashForNode } = await import('../../src/core/embeddings/embedding-pipeline.js');
    const ids = Array.from(
      { length: 64 },
      (_, i) => `Const:source.ts:n${String(i).padStart(5, '0')}`,
    );
    const nodes = await f.source.fetch('Const', ids);
    const config = resolveEmbeddingConfig({ subBatchSize: 8, maxInputChars: 1024 });
    const stored = nodes.map((node) => ({
      nodeId: node.id,
      contentHash: contentHashForNode(node, config),
      sourceStartLine: 9,
      sourceEndLine: 9,
    }));
    await store.beginNodes(stored);
    await store.appendBatch(
      stored.map((node) => ({ ...node, ...chunk(0), startLine: 9, endLine: 9 })),
    );
    await store.checkpointUnit(
      await store.finishNodes(stored.map((node) => ({ ...node, chunks: 1 }))),
    );
    const queries = vi.spyOn(lbug.Connection.prototype, 'query');
    const result = await f.run({ revalidateStoredInputs: true });
    const commits = queries.mock.calls.filter(([sql]) => sql === 'COMMIT').length;
    queries.mockRestore();
    expect(result.state).toMatchObject({ reusedNodes: 64, failedNodes: 0, chunks: 64 });
    expect(f.provider).not.toHaveBeenCalled();
    expect(commits).toBeLessThanOrEqual(2);
    const moved = await store.reusable(ids[63], stored[63].contentHash);
    expect(moved).toMatchObject({ sourceStartLine: 1, sourceEndLine: 1 });
  });

  it('refuses to prune when current-selection coverage is missing', async () => {
    await setup();
    const id = 'Const:source.ts:retained';
    await store.beginNode(id, 'hash');
    await store.append(id, 'hash', [chunk(0)]);
    await store.finishNode(id, 'hash', 1);
    await expect(store.pruneUnselected('b'.repeat(64), 1)).rejects.toThrow('no groups pruned');
    expect(await store.reusable(id, 'hash')).not.toBeNull();
    await store.markSelected('b'.repeat(64), [id]);
    await expect(store.pruneUnselected('c'.repeat(64), 1)).rejects.toThrow('no groups pruned');
    await store.pruneUnselected('b'.repeat(64), 1);
    expect(await store.reusable(id, 'hash')).not.toBeNull();
  });

  it('prunes an empty new selection and leaves a valid empty artifact', async () => {
    await setup();
    const id = 'Const:source.ts:deleted';
    await store.beginNode(id, 'hash');
    await store.append(id, 'hash', [chunk(0)]);
    await store.finishNode(id, 'hash', 1);
    await store.markSelected('b'.repeat(64), [id]);
    await store.pruneUnselected('c'.repeat(64), 0);
    expect(await store.reusable(id, 'hash')).toBeNull();
    expect(await store.seal(0, 0)).toBe('exact');
  });

  it('keeps sealed artifacts immutable through every rebase operation', async () => {
    await setup();
    const id = 'Const:source.ts:retained';
    await store.beginNode(id, 'hash');
    await store.append(id, 'hash', [chunk(0)]);
    await store.finishNode(id, 'hash', 1);
    await store.seal(1, 1);
    expect(store.isSealed).toBe(true);
    await expect(store.reuseNode({ nodeId: id, contentHash: 'hash' })).rejects.toThrow('immutable');
    await expect(store.markSelected('b'.repeat(64), [id])).rejects.toThrow('immutable');
    await expect(store.pruneUnselected('b'.repeat(64), 0)).rejects.toThrow('immutable');
    expect(await store.reusable(id, 'hash')).not.toBeNull();
  });

  it('relocates a multi-batch group without copying or changing its vectors', async () => {
    await setup();
    const id = 'Function:source.ts:large';
    await store.beginNodes([
      { nodeId: id, contentHash: 'hash', sourceStartLine: 10, sourceEndLine: 309 },
    ]);
    for (let start = 0; start < 300; start += 100) {
      await store.append(
        id,
        'hash',
        Array.from({ length: 100 }, (_, i) => ({
          ...chunk(start + i),
          startLine: start + i + 10,
          endLine: start + i + 10,
        })),
      );
    }
    await store.finishNode(id, 'hash', 300);
    expect(await store.reuseNode({ nodeId: id, contentHash: 'changed' })).toBeNull();
    const receipt = await store.reuseNode({
      nodeId: id,
      contentHash: 'hash',
      sourceStartLine: 15,
      sourceEndLine: 314,
    });
    expect(receipt?.chunks).toBe(300);
    if (!receipt) throw new Error('Complete group was not retained');
    const first = (await store.readChunks(receipt, 0, 1))[0];
    const last = (await store.readChunks(receipt, 299, 1))[0];
    expect(first).toMatchObject({ startLine: 15, endLine: 15 });
    expect(last).toMatchObject({ startLine: 314, endLine: 314 });
    expect(first.embedding).toEqual(last.embedding);
    expect(first.embedding[0]).toBeCloseTo(0.1);
    await store.markSelected('b'.repeat(64), [id]);
    await store.pruneUnselected('b'.repeat(64), 1);
    await store.seal(1, 300);
  });
});

describe('bounded durable embedding runner', () => {
  it.each([256, 512])(
    'retains generated writes within a %i KiB queue until durable completion',
    async (queueKiB) => {
      const fixture = await runnerFixture(64);
      const append = vi.spyOn(store, 'appendBatch');
      const result = await fixture.run({ queueBytes: queueKiB * 1024 });
      expect(result.state).toMatchObject({ completedNodes: 64, chunks: 64, failedUnits: 0 });
      expect(result.peakQueueBytes).toBeLessThanOrEqual(queueKiB * 1024);
      expect(append.mock.calls.flatMap(([rows]) => rows)).toHaveLength(64);
      if (queueKiB === 512)
        expect(append.mock.calls.length).toBeLessThan(fixture.provider.mock.calls.length);
      await fixture.reopen();
      fixture.provider.mockClear();
      expect((await fixture.run()).state.chunks).toBe(64);
      expect(fixture.provider).not.toHaveBeenCalled();
    },
  );

  it('keeps several provider requests in flight per unit and stores every chunk in order (#3870)', async () => {
    const content = Array.from({ length: 12 }, (_, i) => `  const value${i} = ${i};`).join('\n');
    const fixture = await runnerFixture(4, content, 'Function');
    const config = resolveEmbeddingConfig({
      subBatchSize: 2,
      maxInputChars: 1024,
      chunkSize: 80,
      overlap: 0,
      chunkStrategy: 'fixed',
    });
    const ids = Array.from(
      { length: 4 },
      (_, i) => `Function:source.ts:n${String(i).padStart(5, '0')}`,
    );
    const nodes = await fixture.source.fetch('Function', ids);
    const vector = (text: string) =>
      Float32Array.from(createHash('sha256').update(text).digest().subarray(0, 4));
    const expected = new Map<string, number[][]>();
    for (const node of nodes) {
      const vectors: number[][] = [];
      for await (const input of iterateEmbeddingInputs(node, config))
        vectors.push(Array.from(vector(input.text)));
      expect(vectors.length).toBeGreaterThan(config.subBatchSize);
      expected.set(node.id, vectors);
    }
    const chunks = [...expected.values()].reduce((sum, vectors) => sum + vectors.length, 0);
    const open: Array<() => void> = [];
    fixture.provider.mockImplementation(async (texts) => {
      await new Promise<void>((resolve) => open.push(resolve));
      return texts.map(vector);
    });
    const running = fixture.run({ providerConcurrency: 4, config });
    const batches = Math.ceil(chunks / config.subBatchSize);
    for (let released = 0; released < batches; released += 4) {
      await vi.waitFor(() => expect(open).toHaveLength(Math.min(4, batches - released)));
      for (const release of open.splice(0).reverse()) release();
    }
    const result = await running;
    expect(
      fixture.provider.mock.calls.every(([texts]) => texts.length <= config.subBatchSize),
    ).toBe(true);
    expect(result.state).toMatchObject({ completedNodes: 4, chunks, failedUnits: 0 });
    await fixture.reopen();
    const receipts = await store.completedNodes(ids);
    expect(receipts.size).toBe(4);
    for (const [id, vectors] of expected) {
      const receipt = receipts.get(id)!;
      expect(
        (await store.readChunks(receipt, 0, receipt.chunks)).map((row) => row.embedding),
      ).toEqual(vectors);
    }
  });

  it('completes copied groups together at the unit boundary without provider requests', async () => {
    const fixture = await runnerFixture(64);
    const finish = vi.spyOn(store, 'finishNodes');
    const queries = vi.spyOn(lbug.Connection.prototype, 'query');
    const result = await fixture.run({
      queueBytes: 512 * 1024,
      reuse: {
        options: { batchBytes: 64 * 1024 },
        ...reuseEach((nodeId, contentHash) => ({
          nodeId,
          contentHash,
          chunks: 1,
          complete: true,
          sourceStartLine: 1,
        })),
        async readChunks() {
          return [chunk(0)];
        },
      },
    });
    expect(fixture.provider).not.toHaveBeenCalled();
    expect(result.state).toMatchObject({ reusedNodes: 64, completedNodes: 0, chunks: 64 });
    expect(finish).toHaveBeenCalledTimes(1);
    expect(result.peakQueueBytes).toBeLessThanOrEqual(512 * 1024);
    // A complete unit must not pay one durable native commit per reused node.
    expect(queries.mock.calls.filter(([sql]) => sql === 'COMMIT').length).toBeLessThan(10);
  });

  it('bounds copied and generated vectors together and preserves complete mixed coverage', async () => {
    const fixture = await runnerFixture(65);
    const result = await fixture.run({
      queueBytes: 512 * 1024,
      reuse: {
        options: { batchBytes: 64 * 1024 },
        ...reuseEach((nodeId, contentHash) =>
          Number(nodeId.slice(-5)) < 33
            ? { nodeId, contentHash, chunks: 1, complete: true, sourceStartLine: 1 }
            : null,
        ),
        async readChunks() {
          return [chunk(0)];
        },
      },
    });
    expect(result.state).toMatchObject({ reusedNodes: 33, completedNodes: 32, chunks: 65 });
    const submitted = fixture.provider.mock.calls.flatMap(([texts]) => texts);
    expect(submitted).toHaveLength(32);
    expect(new Set(submitted).size).toBe(32);
    expect(result.peakQueueBytes).toBeLessThanOrEqual(512 * 1024);
  });

  it.each(['read', 'write', 'cancel'] as const)(
    'replays a copy %s interruption without duplicate chunks or provider requests',
    async (fault) => {
      const fixture = await runnerFixture(64);
      let fail = true;
      const controller = new AbortController();
      const append = store.appendBatch.bind(store);
      vi.spyOn(store, 'appendBatch').mockImplementation(async (chunks) => {
        await append(chunks);
        if (fail && fault === 'write') throw new Error('injected reuse failure');
      });
      const reuse = {
        options: { batchBytes: 64 * 1024 },
        ...reuseEach((nodeId, contentHash) => ({
          nodeId,
          contentHash,
          chunks: 1,
          complete: true,
          sourceStartLine: 1,
        })),
        async readChunks(receipt: { nodeId: string }) {
          if (fail && receipt.nodeId.endsWith('n00055')) {
            if (fault === 'read') throw new Error('injected reuse failure');
            if (fault === 'cancel') controller.abort(new Error('injected reuse failure'));
          }
          return [chunk(0)];
        },
      };
      await expect(
        fixture.run({ reuse, queueBytes: 512 * 1024, signal: controller.signal }),
      ).rejects.toThrow('reuse failure');
      expect(fixture.journal.snapshot()).toMatchObject({ reusedNodes: 0, chunks: 0 });
      expect(fixture.journal.snapshot().active).not.toBeNull();
      await fixture.reopen();
      fail = false;
      const result = await fixture.run({ reuse, queueBytes: 512 * 1024 });
      expect(result.state).toMatchObject({ reusedNodes: 64, completedNodes: 0, chunks: 64 });
      expect(fixture.provider).not.toHaveBeenCalled();
      expect(result.peakQueueBytes).toBeLessThanOrEqual(512 * 1024);
    },
  );

  it('refuses a symlinked native shadow sidecar before opening the artifact', async () => {
    const options = await setup();
    await store.close();
    const target = path.join(options.directory, 'unrelated-file');
    await fs.writeFile(target, 'retain this');
    await fs.symlink(target, path.join(options.directory, 'vectors.shadow'));
    await expect(VectorStore.open({ ...options, mode: 'resume' })).rejects.toThrow(
      'owned regular file',
    );
    expect(await fs.readFile(target, 'utf8')).toBe('retain this');
  });
  it('never bootstraps over an unidentified nonempty native catalog', async () => {
    temporary = await createTempDir();
    const options = {
      directory: temporary.dbPath,
      identity: 'a'.repeat(64),
      dimensions: 4,
      bufferPoolBytes: 64 * 1024 * 1024,
      threads: 1,
      batchBytes: 64 * 1024,
      mode: 'resume' as const,
      recoverEmptyBootstrap: true,
    };
    const file = path.join(options.directory, 'vectors');
    let handle = await openLbugConnection(lbug, file, {
      bufferPoolBytes: options.bufferPoolBytes,
      threads: 1,
    });
    const execute = async (sql: string) => {
      const result = await handle.conn.query(sql);
      for (const part of Array.isArray(result) ? result : [result]) part.close();
    };
    await execute('CREATE NODE TABLE PreviousWork (id STRING, PRIMARY KEY(id))');
    await execute("CREATE (:PreviousWork {id:'retain-this'})");
    await closeLbugConnection(handle);
    await expect(VectorStore.open(options)).rejects.toThrow();
    handle = await openLbugConnection(lbug, file, {
      bufferPoolBytes: options.bufferPoolBytes,
      threads: 1,
    });
    try {
      const result = await handle.conn.query('MATCH (n:PreviousWork) RETURN n.id AS id');
      const parts = Array.isArray(result) ? result : [result];
      expect(parts[0].getNextSync()).toEqual({ id: 'retain-this' });
      parts.forEach((part) => part.close());
    } finally {
      await closeLbugConnection(handle);
    }
  });
  it('recovers an interrupted vector bootstrap only with explicit empty-catalog admission', async () => {
    temporary = await createTempDir();
    const options = {
      directory: temporary.dbPath,
      identity: 'a'.repeat(64),
      dimensions: 4,
      bufferPoolBytes: 64 * 1024 * 1024,
      threads: 1,
      batchBytes: 64 * 1024,
      mode: 'create' as const,
    };
    await expect(
      promisify(execFile)(process.execPath, [
        fileURLToPath(new URL('../helpers/interrupted-vector-bootstrap.mjs', import.meta.url)),
        JSON.stringify(options),
      ]),
    ).rejects.toMatchObject({ code: 73 });
    await expect(VectorStore.open({ ...options, mode: 'resume' })).rejects.toThrow();
    store = await VectorStore.open({ ...options, mode: 'resume', recoverEmptyBootstrap: true });
    await store.beginNode('Function:a:test', 'hash');
    await store.append('Function:a:test', 'hash', [chunk(0)]);
    const receipt = await store.finishNode('Function:a:test', 'hash', 1);
    await store.checkpointUnit([receipt]);
    expect(await store.reusable('Function:a:test', 'hash')).toMatchObject({
      complete: true,
      chunks: 1,
    });
  });

  it.each(['checksum', 'missing', 'accounting'])(
    'recovers a damaged failed-unit %s without repeating acknowledged provider requests',
    async (damage) => {
      const fixture = await runnerFixture(65);
      fixture.provider.mockImplementation(async (texts) => {
        if (texts.some((text) => text.includes('n00064')))
          throw new HttpEmbeddingError('bad input', { status: 400 });
        return texts.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4]));
      });
      expect((await fixture.run()).state).toMatchObject({
        completedUnits: 1,
        failedUnits: 1,
        completedNodes: 64,
      });
      const failedFile = path.join(fixture.options.directory, 'failed-0000000000000001.json');
      if (damage === 'missing') await fs.unlink(failedFile);
      else if (damage === 'checksum') await fs.writeFile(failedFile, '{broken');
      else {
        const { readEmbeddingJobRecord, writeEmbeddingJobRecord } =
          await import('../../src/storage/embedding-job.js');
        const record = (await readEmbeddingJobRecord(
          fixture.options.directory,
          path.basename(failedFile),
        )) as { intent: { nodes: number } };
        await writeEmbeddingJobRecord(fixture.options.directory, path.basename(failedFile), {
          ...record,
          intent: { ...record.intent, nodes: 2 },
        });
      }
      await fixture.reopen(true);
      fixture.provider.mockClear();
      fixture.provider.mockImplementation(async (texts) =>
        texts.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4])),
      );
      const result = await fixture.run();
      expect(result.state).toMatchObject({
        phase: 'indexing',
        failedUnits: 0,
        reusedNodes: 64,
        completedNodes: 1,
        chunks: 65,
      });
      expect(fixture.provider.mock.calls.flatMap(([texts]) => texts)).toHaveLength(1);
      expect(
        (await fs.readdir(fixture.options.directory)).some((name) =>
          name.startsWith('job.json.preserved-'),
        ),
      ).toBe(true);
    },
  );
  it('copies compatible complete vectors into a new generation without re-embedding', async () => {
    const fixture = await runnerFixture(3, 'const value = "漢😀";'.repeat(300));
    const first = await fixture.run();
    const previous = store;
    const directory = path.join(fixture.options.directory, 'next-generation');
    await fs.mkdir(directory);
    const manifest = await createEmbeddingWorkManifest(directory, 'new-source', fixture.source);
    const identity = 'b'.repeat(64);
    const journal = await EmbeddingJobJournal.create(directory, identity, manifest);
    store = await VectorStore.open({ ...fixture.options, directory, identity });
    const shiftedSource = {
      ...fixture.source,
      fetch: async (label: string, ids: readonly string[]) =>
        (await fixture.source.fetch(label, ids)).map((node) => ({
          ...node,
          startLine: 50,
          endLine: 50,
        })),
    };
    const provider = vi.fn(async () => {
      throw new Error('Reuse must not call provider');
    });
    try {
      const result = await runEmbeddingJob({
        directory,
        manifest,
        source: shiftedSource,
        journal,
        store,
        reuse: previous,
        provider,
        config: { maxInputChars: 1024 },
        queueBytes: 32 * 1024 * 1024,
      });
      expect(result.state).toMatchObject({
        reusedNodes: 3,
        completedNodes: 0,
        chunks: first.state.chunks,
      });
      expect(provider).not.toHaveBeenCalled();
      const copied = await store.completedNodes(['Const:source.ts:n00000']);
      const receipt = copied.get('Const:source.ts:n00000');
      expect(receipt).toMatchObject({ sourceStartLine: 50, sourceEndLine: 50 });
      expect((await store.readChunks(receipt, 0, 1))[0]).toMatchObject({
        startLine: 50,
        endLine: 50,
      });
    } finally {
      await previous.close();
    }
  });

  it('re-embeds moved nodes when whitespace shifts text across raw chunk boundaries', async () => {
    const { contentHashForNode } = await import('../../src/core/embeddings/embedding-pipeline.js');
    const config = resolveEmbeddingConfig({ chunkSize: 80, chunkStrategy: 'fixed', overlap: 0 });
    const node = (line: number, space: string): EmbeddableNode => ({
      id: `Function:source.ts:cb@${line}:4`,
      name: 'cb',
      label: 'Function',
      filePath: 'source.ts',
      content: `function cb() {${space}\n  return "${'abcdef1234'.repeat(10)}";\n}`,
      startLine: line,
      endLine: line + 2,
      isExported: false,
    });
    const original = node(10, ' ');
    const moved = node(40, '');
    expect(contentHashForNode(original, config)).toBe(contentHashForNode(moved, config));
    const provider = vi.fn(async (texts: string[]) =>
      texts.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4])),
    );
    const run = async (input: EmbeddableNode, reuse?: VectorStore) => {
      const { directory, identity } = store.options;
      const source = {
        async *scan(label: string) {
          if (label === input.label)
            yield { id: input.id, contentBytes: input.content.length, metadataBytes: 1024 };
        },
        fetch: async () => [input],
      };
      const manifest = await createEmbeddingWorkManifest(directory, 'source', source);
      const journal = await EmbeddingJobJournal.create(directory, identity, manifest);
      return runEmbeddingJob({
        directory,
        manifest,
        source,
        journal,
        store,
        reuse,
        provider,
        config,
        queueBytes: 32 * 1024 * 1024,
      });
    };
    const options = await setup();
    expect((await run(original)).state.chunks).toBe(2);
    const before = provider.mock.calls.flatMap(([texts]) => texts);
    provider.mockClear();
    const previous = store;
    const directory = path.join(options.directory, 'next-generation');
    await fs.mkdir(directory);
    store = await VectorStore.open({ ...options, directory, identity: 'b'.repeat(64) });
    try {
      const result = await run(moved, previous);
      expect(result.state).toMatchObject({ reusedNodes: 0, completedNodes: 1, chunks: 2 });
      const after = provider.mock.calls.flatMap(([texts]) => texts);
      expect(after).toHaveLength(2);
      expect(after[0]).not.toEqual(before[0]);
      expect(after[1]).not.toEqual(before[1]);
    } finally {
      await previous.close();
    }
  });

  it.each([
    { scenario: 'different text within identical ranges', before: [10], after: [60], reused: 0 },
    { scenario: 'two layouts under one node hash', before: [10, 20], after: [40, 50], reused: 2 },
  ])(
    'checks the ordered provider inputs on moves with $scenario',
    async ({ before, after, reused }) => {
      // Isolate the split from the whole-node hash. All nodes have the same
      // body and span. Only the provider inputs or their relative ranges vary.
      const inputs = await import('../../src/core/embeddings/embedding-inputs.js');
      vi.spyOn(inputs, 'iterateEmbeddingInputs').mockImplementation(async function* (node) {
        const line = node.startLine;
        if (line === undefined) throw new Error('Missing fixture start line');
        const secondLine = line === 20 || line === 50 ? line + 1 : line;
        yield { text: line === 60 ? 'ab' : 'a', startLine: line, endLine: line };
        yield { text: line === 60 ? 'c' : 'bc', startLine: secondLine, endLine: line + 1 };
      });
      const provider = vi.fn(async (texts: string[]) =>
        texts.map((text) => new Float32Array([text.length, 0.2, 0.3, 0.4])),
      );
      const run = async (lines: number[], reuse?: VectorStore) => {
        const nodes = lines.map((line) => ({
          id: `Function:source.ts:cb@${line}:4`,
          label: 'Function' as const,
          name: 'cb',
          filePath: 'source.ts',
          content: 'abc',
          startLine: line,
          endLine: line + 1,
        }));
        const source = {
          async *scan(label: string) {
            if (label === 'Function')
              for (const { id } of nodes) yield { id, contentBytes: 3, metadataBytes: 1024 };
          },
          fetch: async () => nodes,
        };
        const { directory, identity } = store.options;
        const manifest = await createEmbeddingWorkManifest(directory, 'source', source);
        const journal = await EmbeddingJobJournal.create(directory, identity, manifest);
        return runEmbeddingJob({
          directory,
          manifest,
          journal,
          source,
          store,
          reuse,
          provider,
          queueBytes: 32 * 1024 * 1024,
        });
      };
      const options = await setup();
      await run(before);
      provider.mockClear();
      const previous = store;
      try {
        const directory = path.join(options.directory, 'next-generation');
        await fs.mkdir(directory);
        store = await VectorStore.open({ ...options, directory, identity: 'b'.repeat(64) });
        const result = await run(after, previous);
        expect(result.state).toMatchObject({
          reusedNodes: reused,
          completedNodes: after.length - reused,
        });
        expect(provider.mock.calls.flatMap(([texts]) => texts)).toEqual(reused ? [] : ['ab', 'c']);
        for (const line of after) {
          const id = `Function:source.ts:cb@${line}:4`;
          const receipt = (await store.completedNodes([id])).get(id);
          if (!receipt) throw new Error(`Missing completed receipt for ${id}`);
          const chunks = await store.readChunks(receipt, 0, 2);
          expect(chunks.map((row) => row.embedding[0])).toEqual(reused ? [1, 2] : [2, 1]);
          expect(chunks[1].startLine).toBe(line === 50 ? 51 : line);
        }
      } finally {
        await previous.close();
      }
    },
  );

  it('reuses moved positional-id vectors by content hash and chunk layout', async () => {
    const body = 'const x = 1;\n'.repeat(12);
    const oldId = 'Function:source.ts:cb@10:4';
    const id = 'Function:source.ts:cb@40:4';
    const base = {
      id: oldId,
      name: 'cb',
      label: 'Function' as const,
      filePath: 'source.ts',
      content: body,
      startLine: 10,
      endLine: 10,
      isExported: false,
    };
    const f1 = await runnerFixture(1, body, 'Function');
    const makeSource = (node: typeof base) => ({
      async *scan(label: string) {
        if (label === node.label)
          yield { id: node.id, contentBytes: node.content.length, metadataBytes: 1024 };
      },
      fetch: async () => [node],
    });
    const extras: Array<{ store: VectorStore; temp?: TestDBHandle }> = [];
    const nextSetup = async () => {
      extras.push({ store, temp: temporary });
      return setup();
    };
    try {
      const initDir = await nextSetup();
      const initSource = makeSource(base);
      const initManifest = await createEmbeddingWorkManifest(initDir.directory, 'init', initSource);
      const initJournal = await EmbeddingJobJournal.create(
        initDir.directory,
        initDir.identity,
        initManifest,
      );
      const first = await f1.run({
        directory: initDir.directory,
        manifest: initManifest,
        journal: initJournal,
        source: initSource,
        store,
        config: { maxInputChars: 120 },
      });
      expect(first.state.chunks).toBe(2);
      const reuse = store;
      const runMoved = async (
        reuseSelf: boolean,
        node: typeof base = { ...base, id, startLine: 40, endLine: 40 },
      ) => {
        const { directory, identity } = await nextSetup();
        const source = makeSource(node);
        const manifest = await createEmbeddingWorkManifest(directory, 'moved', source);
        const journal = await EmbeddingJobJournal.create(directory, identity, manifest);
        f1.provider.mockClear();
        return f1.run({
          directory,
          manifest,
          journal,
          source,
          store,
          reuse: reuseSelf ? store : reuse,
          config: { maxInputChars: 120 },
        });
      };
      const exact = await runMoved(false, base);
      expect(exact.state).toMatchObject({ reusedNodes: 1, completedNodes: 0 });
      expect(f1.provider).not.toHaveBeenCalled();
      // An extra blank line changes the terminal range, not the provider text.
      const longer = await runMoved(false, { ...base, content: body + '\n', endLine: 11 });
      expect(longer.state).toMatchObject({ reusedNodes: 1, completedNodes: 0 });
      const adjusted = (await store.completedNodes([oldId])).get(oldId);
      if (!adjusted) throw new Error('Missing relocated receipt');
      expect((await store.readChunks(adjusted, 0, 2)).map((row) => row.endLine)).toEqual([11, 11]);
      expect(f1.provider).not.toHaveBeenCalled();
      const hit = await runMoved(false);
      expect(hit.state).toMatchObject({ reusedNodes: 1, completedNodes: 0 });
      expect(f1.provider).not.toHaveBeenCalled();
      const copied = (await store.completedNodes([id])).get(id) as VectorNodeReceipt;
      expect(copied).toMatchObject({ sourceStartLine: 40, chunks: 2 });
      expect(copied.contentHash).toMatch(/^[a-f0-9]{40}:[a-f0-9]{64}$/);
      expect(copied.contentHash).toBe(
        (await reuse.completedNodes([oldId])).get(oldId)?.contentHash,
      );
      expect((await store.readChunks(copied, 0, 1))[0].startLine).toBe(40);
      await expect(
        (store as unknown as { query: (sql: string) => Promise<unknown> }).query(
          'MATCH (g:ReuseHashGroup) RETURN count(g) AS n',
        ),
      ).rejects.toThrow();

      await nextSetup();
      const badLayout = await store.reusableByHash(reuse, [
        {
          nodeId: id,
          contentHash: copied.contentHash,
          sourceStartLine: 40,
          sourceEndLine: 40,
          inputs: async function* () {
            yield { startLine: 40, endLine: 40 };
            yield { startLine: 40, endLine: 41 };
          },
        },
      ]);
      expect(badLayout.size).toBe(0);

      const sourceQuerySpy = vi.spyOn(
        reuse as unknown as {
          query: (sql: string, params?: Record<string, unknown>) => Promise<unknown[]>;
        },
        'query',
      );
      const batchRequests = Array.from({ length: 64 }, (_, i) => ({
        nodeId: `Function:source.ts:cb@${40 + i}:4`,
        contentHash: copied.contentHash,
        sourceStartLine: 40 + i,
        sourceEndLine: 40 + i,
        inputs: async function* () {
          yield { startLine: 40 + i, endLine: 40 + i };
          yield { startLine: 40 + i, endLine: 40 + i };
        },
      }));
      const batchHits = await store.reusableByHash(reuse, batchRequests);
      expect(batchHits.size).toBe(64);
      const chunkQueries = sourceQuerySpy.mock.calls.filter(([sql]) =>
        String(sql).includes('MATCH (e:CodeEmbedding'),
      );
      expect(chunkQueries).toHaveLength(1);
      sourceQuerySpy.mockRestore();

      const sameStore = await runMoved(true, {
        ...base,
        id: 'Function:source.ts:cb@44:4',
        startLine: 44,
        endLine: 44,
      });
      expect(sameStore.state).toMatchObject({ reusedNodes: 0, completedNodes: 1 });
      expect(f1.provider).toHaveBeenCalledTimes(1);

      // Structural symbols stay on the exact-ID path even when their position is part of the ID.
      const { contentHashForNode } =
        await import('../../src/core/embeddings/embedding-pipeline.js');
      const makeMovedInterface = (line: number, method16: string) => ({
        id: `Interface:pkg/service.ts:Service@${line}:0`,
        name: 'Service',
        label: 'Interface' as const,
        filePath: 'pkg/service.ts',
        content:
          'declare interface Service {\n' +
          Array.from({ length: 15 }, (_, i) => `  m${i + 1}(): void;`).join('\n') +
          `\n  ${method16}(): void;\n}`,
        startLine: line,
        endLine: line + 17,
        isExported: true,
      });
      const embedInterface = async (
        node: ReturnType<typeof makeMovedInterface>,
        reuse?: VectorStore,
      ) => {
        const { directory, identity } = await nextSetup();
        const source = makeSource(node as unknown as typeof base);
        const manifest = await createEmbeddingWorkManifest(directory, 'iface', source);
        const journal = await EmbeddingJobJournal.create(directory, identity, manifest);
        f1.provider.mockClear();
        const result = await f1.run({ directory, manifest, journal, source, store, reuse });
        expect(result.state).toMatchObject({ reusedNodes: 0, completedNodes: 1 });
        expect(f1.provider).toHaveBeenCalledTimes(1);
        return f1.provider.mock.calls[0]?.[0];
      };
      const ifaceOldNode = makeMovedInterface(10, 'oldSixteenthMethod');
      const originalInputs = await embedInterface(ifaceOldNode);
      const ifaceReuse = store;

      // Identical text and layout leave only the structural-label guard blocking reuse.
      const moved = makeMovedInterface(24, 'oldSixteenthMethod');
      expect(contentHashForNode(moved)).toBe(contentHashForNode(ifaceOldNode));
      expect(await embedInterface(moved, ifaceReuse)).toEqual(originalInputs);

      // A change beyond the first 15 methods can leave the pre-AST hash unchanged.
      const renamed = makeMovedInterface(24, 'renamedSixteenthMethod');
      expect(contentHashForNode(renamed)).toBe(contentHashForNode(ifaceOldNode));
      const renamedInputs = await embedInterface(renamed, ifaceReuse);
      expect(renamedInputs?.[0]).toContain('renamedSixteenthMethod');

      // Multi-block (>256 chunks) hash reuse evicts prior blocks while supporting
      // multiple candidates against the same receipt and rejecting block-2 mismatches.
      const multiChunks = 260;
      const multiHash = `${'a'.repeat(40)}:${'b'.repeat(64)}`;
      const multiSrcSetup = await nextSetup();
      await store.beginNodes([
        {
          nodeId: 'Function:src/big.ts:run@10:0',
          contentHash: multiHash,
          sourceStartLine: 10,
          sourceEndLine: 10 + multiChunks * 2 - 1,
        },
      ]);
      for (let start = 0; start < multiChunks; start += 64) {
        const len = Math.min(64, multiChunks - start);
        await store.append(
          'Function:src/big.ts:run@10:0',
          multiHash,
          Array.from({ length: len }, (_, j) => {
            const i = start + j;
            return {
              chunkIndex: i,
              startLine: 10 + i * 2,
              endLine: 11 + i * 2,
              embedding: [0.1, 0.2, 0.3, 0.4],
            };
          }),
        );
      }
      await store.finishNode('Function:src/big.ts:run@10:0', multiHash, multiChunks);
      expect(await store.seal(1, multiChunks)).toBe('exact');
      await store.close();
      const multiSrc = await VectorStore.open({ ...multiSrcSetup, mode: 'read' });
      extras.push({ store: multiSrc });
      await nextSetup();
      const makeSpans = (baseLine: number, badIdx?: number) =>
        async function* () {
          for (let i = 0; i < multiChunks; i++)
            yield {
              startLine: baseLine + i * 2,
              endLine: baseLine + i * 2 + (i === badIdx ? 2 : 1),
            };
        };
      const multiHits = await store.reusableByHash(multiSrc, [
        {
          nodeId: 'Function:src/big.ts:run@20:0',
          contentHash: multiHash,
          sourceStartLine: 20,
          sourceEndLine: 20 + multiChunks * 2 - 1,
          inputs: makeSpans(20),
        },
        {
          nodeId: 'Function:src/big.ts:run@30:0',
          contentHash: multiHash,
          sourceStartLine: 30,
          sourceEndLine: 30 + multiChunks * 2 - 1,
          inputs: makeSpans(30),
        },
        {
          nodeId: 'Function:src/big.ts:run@40:0',
          contentHash: multiHash,
          sourceStartLine: 40,
          sourceEndLine: 40 + multiChunks * 2 - 1,
          inputs: makeSpans(40, 258),
        },
      ]);
      expect([...multiHits.keys()].sort()).toEqual([
        'Function:src/big.ts:run@20:0',
        'Function:src/big.ts:run@30:0',
      ]);
    } finally {
      for (const extra of [...extras].reverse()) {
        await extra.store.close();
      }
      for (const extra of [...extras].reverse()) {
        await extra.temp?.cleanup();
      }
    }
  });

  it.each(['before', 'after'] as const)(
    'replaces an interrupted chunk group after a %s-write failure',
    async (when) => {
      const fixture = await runnerFixture(65);
      const append = store.appendBatch.bind(store);
      vi.spyOn(store, 'appendBatch').mockImplementation(async (rows) => {
        if (rows.some((row) => row.nodeId === 'Const:source.ts:n00064')) {
          if (when === 'after') await append(rows);
          throw new Error('simulated write failure');
        }
        await append(rows);
      });
      await expect(fixture.run()).rejects.toThrow('write failure');
      expect(fixture.journal.snapshot()).toMatchObject({
        completedNodes: 64,
        active: { start: { unit: 1 } },
      });
      await fixture.reopen();
      fixture.provider.mockClear();
      expect((await fixture.run()).state).toMatchObject({
        completedNodes: 65,
        chunks: 65,
        failedUnits: 0,
      });
      const paid = fixture.provider.mock.calls.flatMap(([texts]) => texts);
      expect(paid).toHaveLength(1);
      expect(paid[0]).toContain('n00064');
    },
  );

  it('preserves a corrupt journal and reconstructs complete native coverage without provider calls', async () => {
    const fixture = await runnerFixture(65);
    await fixture.run();
    const recordPath = path.join(fixture.options.directory, 'job.json');
    const damaged = '{"checksum":"bad","payload":{}}';
    await fs.writeFile(recordPath, damaged);
    await fixture.reopen(true);
    fixture.provider.mockClear();
    fixture.source.fetch.mockClear();
    const result = await fixture.run();
    expect(result.state).toMatchObject({
      reusedNodes: 65,
      chunks: 65,
      failedUnits: 0,
      phase: 'indexing',
    });
    expect(fixture.provider).not.toHaveBeenCalled();
    expect(fixture.source.fetch).not.toHaveBeenCalled();
    const saved = (await fs.readdir(fixture.options.directory)).filter((name) =>
      name.startsWith('job.json.preserved-'),
    );
    expect(saved).toHaveLength(1);
    expect(await fs.readFile(path.join(fixture.options.directory, saved[0]), 'utf8')).toBe(damaged);
  });

  it('scans only keys and byte bounds, then fetches a bounded PK unit from an immutable graph', async () => {
    const options = await setup();
    const graphPath = path.join(options.directory, 'source-graph');
    const handle = await openLbugConnection(lbug, graphPath, {
      bufferPoolBytes: 64 * 1024 * 1024,
      threads: 1,
    });
    const query = async (sql: string) => {
      const result = await handle.conn.query(sql);
      for (const part of Array.isArray(result) ? result : [result]) part.close();
    };
    try {
      await query(
        'CREATE NODE TABLE File(id STRING, name STRING, filePath STRING, content STRING, PRIMARY KEY(id))',
      );
      await query(
        'CREATE NODE TABLE Function(id STRING, name STRING, filePath STRING, content STRING, description STRING, startLine INT64, endLine INT64, isExported BOOL, PRIMARY KEY(id))',
      );
      await query(
        "CREATE (:Function {id:'Function:a:漢', name:'漢', filePath:'a.ts', content:'漢😀\ntext', startLine:2, endLine:3, isExported:true})",
      );
      await query("CREATE (:File {id:'File:a', name:'a', filePath:'a.md', content:'漢😀\ntext'})");
      await query(
        "CREATE (:File {id:'File:blank', name:'blank', filePath:'blank.md', content:'\u00a0\u3000\ufeff'})",
      );
      await query(
        "CREATE (:File {id:'File:binary', name:'binary', filePath:'binary.dat', content:'[Binary file - content not stored]'})",
      );
      await query('CHECKPOINT');
    } finally {
      await closeLbugConnection(handle);
    }
    const source = await EmbeddingGraphSource.open(graphPath, 64 * 1024 * 1024, 1);
    try {
      const keys = [];
      for await (const key of source.scan('Function')) keys.push(key);
      expect(keys).toEqual([
        { id: 'Function:a:漢', contentBytes: 12, metadataBytes: expect.any(Number) },
      ]);
      const nodes = await source.fetch('Function', [keys[0].id]);
      expect(nodes[0]).toMatchObject({
        id: 'Function:a:漢',
        content: '漢😀\ntext',
        startLine: 2,
        endLine: 3,
        isExported: true,
      });
      expect(keys[0].metadataBytes).toBeGreaterThanOrEqual(
        Buffer.byteLength(JSON.stringify({ ...nodes[0], content: undefined })),
      );
      const files = [];
      for await (const key of source.scan('File')) files.push(key.id);
      expect(files).toEqual(['File:a']);
      expect((await source.fetch('File', files))[0]).toMatchObject({ startLine: 1, endLine: 2 });
      await expect(source.fetch('Function', Array(65).fill('id'))).rejects.toThrow('unit');
      await expect(source.scan('Unknown').next()).rejects.toThrow('label');
    } finally {
      await source.close();
    }
  });

  it('recovers native durability before cursor acknowledgement without repeating paid inputs', async () => {
    const fixture = await runnerFixture(130);
    const acknowledge = fixture.journal.acknowledge.bind(fixture.journal);
    let acks = 0;
    vi.spyOn(fixture.journal, 'acknowledge').mockImplementation(async (result) => {
      if (++acks === 2) throw new Error('simulated cursor write failure');
      await acknowledge(result);
    });
    await expect(fixture.run()).rejects.toThrow('cursor write');
    expect(fixture.journal.snapshot()).toMatchObject({
      completedNodes: 64,
      active: { start: { unit: 1 } },
    });
    await fixture.reopen();
    fixture.provider.mockClear();
    fixture.source.fetch.mockClear();
    const result = await fixture.run({
      queueBytes: 8 * 1024 * 1024,
      config: { subBatchSize: 2, maxInputChars: 1024 },
    });
    expect(fixture.provider.mock.calls.flatMap(([texts]) => texts)).toHaveLength(2);
    expect(fixture.source.fetch.mock.calls.flatMap(([, ids]) => ids)).toHaveLength(2);
    expect(result.state).toMatchObject({
      phase: 'indexing',
      completedNodes: 66,
      reusedNodes: 64,
      failedUnits: 0,
      chunks: 130,
    });
    // A crash after seal but before publication requires no model/source work.
    await fixture.reopen();
    fixture.provider.mockClear();
    fixture.source.fetch.mockClear();
    expect((await fixture.run()).indexKind).toBe('exact');
    expect(fixture.provider).not.toHaveBeenCalled();
    expect(fixture.source.fetch).not.toHaveBeenCalled();
  });

  it('keeps one rejected input retryable while preserving every healthy sibling', async () => {
    const fixture = await runnerFixture(12);
    fixture.provider.mockImplementation(async (texts) => {
      if (texts.some((text) => text.includes('n00003')))
        throw new HttpEmbeddingError('bad input', { status: 400 });
      return texts.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4]));
    });
    const first = await fixture.run();
    expect(first.indexKind).toBeUndefined();
    expect(first.state).toMatchObject({ failedUnits: 1, phase: 'embedding', active: null });
    expect(
      (
        await store.completedNodes(
          Array.from({ length: 12 }, (_, i) => `Const:source.ts:n${String(i).padStart(5, '0')}`),
        )
      ).size,
    ).toBe(11);
    await fixture.reopen();
    fixture.provider.mockClear();
    fixture.provider.mockImplementation(async (texts) =>
      texts.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4])),
    );
    fixture.source.fetch.mockClear();
    const result = await fixture.run();
    expect(fixture.provider.mock.calls.flatMap(([texts]) => texts)).toHaveLength(1);
    expect(fixture.source.fetch.mock.calls[0][1]).toEqual(['Const:source.ts:n00003']);
    expect(result.state).toMatchObject({
      failedUnits: 0,
      completedNodes: 1,
      reusedNodes: 11,
      chunks: 12,
    });
  });

  it('excludes a permanently rejected node after three invocations and seals its healthy siblings', async () => {
    const fixture = await runnerFixture(12);
    fixture.provider.mockImplementation(async (texts) => {
      if (texts.some((text) => text.includes('n00003')))
        throw new HttpEmbeddingError('bad input', { status: 422 });
      return texts.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4]));
    });
    await fixture.run();
    await fixture.reopen();
    fixture.provider.mockClear();
    expect((await fixture.run()).indexKind).toBeUndefined();
    expect(fixture.provider.mock.calls.flatMap(([texts]) => texts)).toHaveLength(1);
    await fixture.reopen();
    fixture.provider.mockClear();
    const final = await fixture.run();
    expect(fixture.provider.mock.calls.flatMap(([texts]) => texts)).toHaveLength(1);
    expect(final.state).toMatchObject({
      failedUnits: 0,
      excludedNodes: 1,
      reusedNodes: 11,
      completedNodes: 0,
      chunks: 11,
      phase: 'indexing',
    });
    expect(final.indexKind).toBe('exact');
    expect(store.isSealed).toBe(true);
    fixture.provider.mockClear();
    await fixture.run();
    expect(fixture.provider).not.toHaveBeenCalled();
  });

  it('drops the optional source cache when an admitted unit needs its remaining bytes', async () => {
    const options = await setup();
    const text = 'class Sample { value = 1; }';
    await fs.writeFile(path.join(options.directory, 'source.ts'), text);
    const content = text.padEnd(20_000, ' ');
    const nodes: EmbeddableNode[] = Array.from({ length: 16 }, (_, i) => ({
      id: `Class:source.ts:n${String(i).padStart(2, '0')}`,
      label: 'Class',
      name: 'Sample',
      filePath: 'source.ts',
      content,
      startLine: 0,
      endLine: 0,
    }));
    const source = {
      async *scan(label: string) {
        if (label !== 'Class') return;
        for (const node of nodes)
          yield { id: node.id, contentBytes: Buffer.byteLength(content), metadataBytes: 1024 };
      },
      async fetch(_label: string, ids: readonly string[]) {
        return nodes.filter((node) => ids.includes(node.id));
      },
    };
    const manifest = await createEmbeddingWorkManifest(options.directory, 'source', source);
    expect(manifest.totalUnits).toBe(1);
    const journal = await EmbeddingJobJournal.create(options.directory, options.identity, manifest);
    const provider = vi.fn(async (texts: string[]) =>
      texts.map(() => new Float32Array([1, 0, 0, 0])),
    );
    const queueBytes = 1121 * 1024;
    const result = await runEmbeddingJob({
      directory: options.directory,
      manifest,
      source,
      journal,
      store,
      provider,
      queueBytes,
      config: { subBatchSize: 8, maxInputChars: 256 },
      sourceContext: {
        repoPath: options.directory,
        fileHashes: { 'source.ts': createHash('sha256').update(text).digest('hex') },
        contentRetention: 'full',
      },
    });
    expect(result.state).toMatchObject({ completedNodes: 16, failedNodes: 0, phase: 'indexing' });
    expect(result.peakQueueBytes).toBeLessThanOrEqual(queueBytes);
    expect((await store.completedNodes(nodes.map((node) => node.id))).size).toBe(16);
    expect(provider).toHaveBeenCalled();
  });

  it.each(['input rejection', 'storage failure'])(
    'preserves source-admission abort recovery and errors (%s)',
    async (failure) => {
      const options = await setup();
      const content = 'function tail() { return 7; }\n//' + ' '.repeat(100_000);
      await fs.writeFile(path.join(options.directory, 'source.ts'), content);
      const nodes: EmbeddableNode[] = Array.from({ length: 7 }, (_, i) => ({
        id: `Function:source.ts:n${i}`,
        label: 'Function',
        name: `n${i}`,
        filePath: 'source.ts',
        content: i === 6 ? 'function tail() ... [truncated]' : `function n${i}() { return ${i}; }`,
        startLine: 0,
        endLine: 0,
      }));
      const source = {
        async *scan(label: string) {
          if (label !== 'Function') return;
          for (const node of nodes)
            yield {
              id: node.id,
              contentBytes: Buffer.byteLength(node.content),
              metadataBytes: 1024,
            };
        },
        async fetch(_label: string, ids: readonly string[]) {
          return nodes.filter((node) => ids.includes(node.id));
        },
      };
      const manifest = await createEmbeddingWorkManifest(options.directory, 'source', source);
      const paid: string[] = [];
      const provider = vi.fn(async (texts: string[]) => {
        if (texts.some((text) => /function n[1-5]\(/.test(text)))
          throw new HttpEmbeddingError('bad input', { status: 422 });
        paid.push(...texts);
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      });
      let journal = await EmbeddingJobJournal.create(options.directory, options.identity, manifest);
      const run = () =>
        runEmbeddingJob({
          directory: options.directory,
          manifest,
          source,
          journal,
          store,
          provider,
          queueBytes: 2 * 1024 ** 2,
          config: { subBatchSize: 8, maxInputChars: 1024 },
          sourceContext: {
            repoPath: options.directory,
            fileHashes: { 'source.ts': createHash('sha256').update(content).digest('hex') },
            contentRetention: 'full',
          },
        });
      if (failure === 'storage failure') {
        vi.spyOn(store, 'appendBatch').mockRejectedValueOnce(
          new Error('injected vector write failure'),
        );
        await expect(run()).rejects.toThrow('injected vector write failure');
        expect(journal.snapshot().active).not.toBeNull();
        expect((await store.completedNodes([nodes[0].id])).size).toBe(0);
        return;
      }
      for (let attempt = 1; attempt <= 3; attempt++) {
        await expect(run()).rejects.toThrow('five nodes without a success');
        expect((await store.completedNodes([nodes[0].id])).size).toBe(1);
        await store.close();
        store = await VectorStore.open({ ...options, mode: 'resume' });
        journal = await EmbeddingJobJournal.open(options.directory, options.identity, manifest);
        const failed = [];
        for await (const unit of journal.failed()) failed.push(unit);
        expect(failed).toHaveLength(1);
        expect(Object.values(failed[0].inputFailures ?? {})).toEqual(Array(5).fill(attempt));
      }
      expect(paid).toHaveLength(1);
      const result = await run();
      expect(result.state).toMatchObject({ excludedNodes: 5, reusedNodes: 1, completedNodes: 1 });
      expect(paid).toHaveLength(2);
      expect(paid[1]).toContain('function tail');
    },
  );

  it('bounds one oversized node by bytes and preserves all generated Unicode input', async () => {
    const content = '漢😀abcdef'.repeat(60000);
    const fixture = await runnerFixture(1, content);
    let chars = 0;
    let requests = 0;
    // Do not retain the fixture's requests: test the actual production queue.
    const provider = async (texts: string[]) => {
      requests++;
      expect(texts.length).toBeLessThanOrEqual(8);
      expect(texts.every((text) => text.length <= 1024)).toBe(true);
      expect(texts.every((text) => !/[\uD800-\uDBFF]$/.test(text))).toBe(true);
      chars += texts.reduce((n, text) => n + text.length, 0);
      return texts.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4]));
    };
    const result = await fixture.run({ provider });
    expect(chars).toBeGreaterThan(content.length);
    expect(chars).toBeLessThan(content.length + 100);
    expect(requests).toBeGreaterThan(50);
    expect(result.peakQueueBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(result.state.completedNodes).toBe(1);
  });

  it('rejects impossible admission before intent, provider initialization, or vector mutation', async () => {
    const fixture = await runnerFixture(1, 'x'.repeat(100000));
    const begin = vi.spyOn(store, 'beginNodes');
    await expect(fixture.run({ queueBytes: 1024 * 1024 })).rejects.toThrow(
      'larger resource budget',
    );
    expect(fixture.initializeProvider).not.toHaveBeenCalled();
    expect(fixture.provider).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(fixture.journal.snapshot().active).toBeNull();
  });

  it('does not bisect endpoint outages and stops at the existing consecutive-failure ceiling', async () => {
    const fixture = await runnerFixture(100);
    fixture.provider.mockRejectedValue(new HttpEmbeddingError('unavailable', { status: 503 }));
    await expect(fixture.run()).rejects.toThrow('unavailable');
    expect(fixture.provider).toHaveBeenCalledTimes(5);
    expect(fixture.journal.snapshot()).toMatchObject({
      failedUnits: 1,
      completedNodes: 0,
      active: null,
    });
  });

  it('counts scattered failures per original request at concurrency four', async () => {
    const fixture = await runnerFixture(640);
    let requests = 0;
    fixture.provider.mockImplementation(async (texts) => {
      if (++requests % 10 === 0) throw new HttpEmbeddingError('unavailable', { status: 503 });
      return texts.map(() => Float32Array.of(1, 0, 0, 0));
    });
    const result = await fixture.run({ providerConcurrency: 4 });
    expect(requests).toBe(80);
    const ids = Array.from(
      { length: 640 },
      (_, i) => `Const:source.ts:n${String(i).padStart(5, '0')}`,
    );
    let complete = 0;
    for (let start = 0; start < ids.length; start += 64)
      complete += (await store.completedNodes(ids.slice(start, start + 64))).size;
    expect(complete).toBe(576);
    expect(result.state.failedUnits).toBeGreaterThan(0);
    expect(result.indexKind).toBeUndefined();
    await fixture.reopen();
    fixture.provider.mockImplementation(async (texts) =>
      texts.map(() => Float32Array.of(1, 0, 0, 0)),
    );
    const resumed = await fixture.run({ providerConcurrency: 4 });
    expect(resumed.state.completedNodes + resumed.state.reusedNodes).toBe(640);
    expect(resumed.state.failedUnits).toBe(0);
  });

  it('stops a concurrent burst outage with only the admitted window outstanding', async () => {
    const fixture = await runnerFixture(100);
    fixture.provider.mockRejectedValue(new HttpEmbeddingError('unavailable', { status: 503 }));
    await expect(fixture.run({ providerConcurrency: 4 })).rejects.toThrow('unavailable');
    expect(fixture.provider).toHaveBeenCalledTimes(8);
    expect(fixture.journal.snapshot()).toMatchObject({
      failedUnits: 1,
      completedNodes: 0,
      active: null,
    });
  });

  it('counts failed bisection halves only once per original sub-batch', async () => {
    const fixture = await runnerFixture(640);
    fixture.provider.mockImplementation(async (texts) => {
      const node = Number(texts[0].match(/n(\d{5})/u)![1]);
      if (Math.floor(node / 8) % 8 === 7)
        throw new HttpEmbeddingError('unavailable', { status: texts.length === 8 ? 413 : 503 });
      return texts.map(() => Float32Array.of(1, 0, 0, 0));
    });
    const result = await fixture.run({ providerConcurrency: 4 });
    expect(fixture.provider).toHaveBeenCalledTimes(100);
    expect(result.state.failedUnits).toBe(10);
    expect(result.indexKind).toBeUndefined();
  });

  it('keeps the provider cause when a circuit refusal ends the unit', async () => {
    const fixture = await runnerFixture(64);
    const outage = new HttpEmbeddingError('provider unavailable', { status: 503 });
    fixture.provider.mockRejectedValue(
      new HttpEmbeddingError('gate closed', { cause: new CircuitOpenError(30_000) }),
    );
    fixture.provider.mockRejectedValueOnce(outage);
    await expect(fixture.run({ providerConcurrency: 4 })).rejects.toMatchObject({
      message: 'Embedding endpoint unavailable; unfinished units remain resumable',
      cause: outage,
    });
    expect(fixture.provider).toHaveBeenCalledTimes(4);
    expect(fixture.journal.snapshot()).toMatchObject({ failedUnits: 1, active: null });
  });

  it('stops an input-rejection flood without exhausting concurrent bisections', async () => {
    const fixture = await runnerFixture(64);
    fixture.provider.mockRejectedValue(new HttpEmbeddingError('input rejected', { status: 413 }));
    await expect(fixture.run({ providerConcurrency: 4 })).rejects.toThrow('five nodes');
    // Four complete eight-input bisections would make 60 requests.
    expect(fixture.provider.mock.calls.length).toBeLessThan(30);
    expect(fixture.journal.snapshot()).toMatchObject({
      failedUnits: 1,
      completedNodes: 0,
      active: null,
    });
  });

  it('rejects invalid provider concurrency before starting work', async () => {
    const fixture = await runnerFixture(1);
    await expect(fixture.run({ providerConcurrency: 0 })).rejects.toThrow('provider concurrency');
    expect(fixture.provider).not.toHaveBeenCalled();
    expect(fixture.journal.snapshot().active).toBeNull();
  });

  it('leaves a durable active unit on cancellation and never writes a late provider response', async () => {
    const fixture = await runnerFixture(20);
    const controller = new AbortController();
    const append = vi.spyOn(store, 'appendBatch');
    fixture.provider.mockImplementation(async (texts) => {
      controller.abort();
      return texts.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4]));
    });
    await expect(fixture.run({ signal: controller.signal })).rejects.toThrow();
    expect(fixture.provider).toHaveBeenCalledTimes(1);
    expect(append).not.toHaveBeenCalled();
    expect(fixture.journal.snapshot().active).not.toBeNull();
  });
});

describe('separate durable vector artifacts', () => {
  it('publishes exact-input digests with rows and updates a verified source hash without replacing vectors', async () => {
    const options = await setup();
    const nodeId = 'Function:source.ts:sample',
      hash = 'a'.repeat(40),
      digest = 'b'.repeat(40);
    await store.beginNodes([{ nodeId, contentHash: hash, sourceStartLine: 1, sourceEndLine: 2 }]);
    await store.appendBatch([{ nodeId, contentHash: hash, ...chunk(0) }]);
    const [receipt] = await store.finishNodes([
      { nodeId, contentHash: hash, chunks: 1, inputsDigest: digest },
    ]);
    expect(receipt.contentHash).toBe(`${hash}:${digest}`);
    const original = await store.readChunks(receipt, 0, 1);
    const next = {
      nodeId,
      contentHash: `${'c'.repeat(40)}:${digest}`,
      sourceStartLine: 1,
      sourceEndLine: 2,
    };
    expect(await store.reuseNode(next, async () => undefined)).toBeNull();
    const reused = await store.reuseNode(next, async (previous) =>
      previous === receipt.contentHash ? next.contentHash : undefined,
    );
    expect(reused?.contentHash).toBe(next.contentHash);
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'resume' });
    const recovered = (await store.completedNodes([nodeId])).get(nodeId);
    if (!recovered) throw new Error('Missing completed input receipt');
    expect(recovered.contentHash).toBe(next.contentHash);
    expect(await store.readChunks(recovered, 0, 1)).toEqual(original);
  });
  it('preserves each node, chunk ordinal, line range and vector in a mixed batch', async () => {
    const options = await setup();
    const nodes = [0, 1].map((i) => ({
      nodeId: `Function:a:mixed${i}`,
      contentHash: `hash${i}`,
      sourceStartLine: i * 10,
      sourceEndLine: i * 10 + 5,
    }));
    const rows = [
      { ...nodes[0], chunkIndex: 0, startLine: 0, endLine: 2, embedding: [1, 2, 3, 4] },
      { ...nodes[1], chunkIndex: 0, startLine: 10, endLine: 15, embedding: [5, 6, 7, 8] },
      { ...nodes[0], chunkIndex: 1, startLine: 3, endLine: 5, embedding: [9, 10, 11, 12] },
    ];
    await store.beginNodes(nodes);
    await store.appendBatch(rows);
    const receipts = await store.finishNodes(
      nodes.map((node, i) => ({ ...node, chunks: i === 0 ? 2 : 1 })),
    );
    await store.checkpointUnit(receipts);
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'resume' });
    for (const receipt of receipts) {
      expect(await store.readChunks(receipt, 0, receipt.chunks)).toEqual(
        rows
          .filter((row) => row.nodeId === receipt.nodeId)
          .map(({ chunkIndex, startLine, endLine, embedding }) => ({
            chunkIndex,
            startLine,
            endLine,
            embedding,
          })),
      );
    }
  });

  it('stores float32 extremes, denormals and exponent forms exactly', async () => {
    const options = await setup();
    const values = [
      1e-7,
      -1.5e-10,
      1e-38,
      1.401298464324817e-45,
      1.1754943508222875e-38,
      3.4028234663852886e38,
      -3.4028234663852886e38,
      1e21,
      16777217,
      0.30000000000000004,
      5e-324,
      1 / 3,
    ];
    const node = { nodeId: 'Function:a:extremes', contentHash: 'hash' };
    await store.beginNodes([node]);
    const rows = [0, 1, 2].map((chunkIndex) => ({
      ...node,
      ...chunk(chunkIndex),
      embedding: values.slice(chunkIndex * 4, chunkIndex * 4 + 4),
    }));
    const execute = vi.spyOn(lbug.Connection.prototype, 'execute');
    await store.appendBatch(rows);
    const vectorBindings = execute.mock.calls
      .map(([, parameters]) => parameters?.vectors)
      .filter(Boolean);
    expect(vectorBindings).toEqual([
      rows.map((row) => `[${Array.from(new Float32Array(row.embedding)).join(',')}]`),
    ]);
    execute.mockRestore();
    const [receipt] = await store.finishNodes([{ ...node, chunks: 3 }]);
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'resume' });
    expect((await store.readChunks(receipt, 0, 3)).flatMap((stored) => stored.embedding)).toEqual(
      values.map(Math.fround),
    );
  });

  it('verifies a complete unit with bounded native queries instead of one query per node', async () => {
    await setup();
    const nodes = Array.from({ length: 64 }, (_, i) => ({
      nodeId: `Function:a:batch${i}`,
      contentHash: `hash${i}`,
    }));
    await store.beginNodes(nodes);
    await store.appendBatch(nodes.map((node) => ({ ...node, ...chunk(0) })));
    const execute = vi.spyOn(lbug.Connection.prototype, 'execute');
    const receipts = await store.finishNodes(nodes.map((node) => ({ ...node, chunks: 1 })));
    expect(receipts).toHaveLength(64);
    expect(receipts.every((receipt) => receipt.complete)).toBe(true);
    expect(execute.mock.calls.length).toBeLessThanOrEqual(3);
    execute.mockRestore();
    await store.checkpointUnit(receipts);
  });

  it('verifies complete receipts on resume with bounded native queries, and still catches a missing chunk', async () => {
    const options = await setup();
    const nodes = Array.from({ length: 64 }, (_, i) => ({
      nodeId: `Function:a:resume${i}`,
      contentHash: `hash${i}`,
    }));
    const ids = nodes.map((node) => node.nodeId);
    await store.beginNodes(nodes);
    await store.appendBatch(nodes.map((node) => ({ ...node, ...chunk(0) })));
    await store.checkpointUnit(
      await store.finishNodes(nodes.map((node) => ({ ...node, chunks: 1 }))),
    );
    const execute = vi.spyOn(lbug.Connection.prototype, 'execute');
    expect((await store.completedNodes(ids)).size).toBe(64);
    // One receipts read and one chunk read, not one chunk read per node.
    expect(execute.mock.calls.length).toBeLessThanOrEqual(2);
    execute.mockRestore();
    await store.close();
    store = undefined;
    const handle = await openLbugConnection(lbug, path.join(options.directory, 'vectors'), {
      bufferPoolBytes: options.bufferPoolBytes,
      threads: 1,
    });
    try {
      const result = await handle.conn.query(
        "MATCH (e:CodeEmbedding {id:'Function:a:resume40:0'}) DELETE e",
      );
      for (const part of Array.isArray(result) ? result : [result]) part.close();
    } finally {
      await closeLbugConnection(handle);
    }
    store = await VectorStore.open({ ...options, mode: 'resume' });
    await expect(store.completedNodes(ids)).rejects.toThrow('missing chunks');
  });

  it('relocates a rebased unit with bounded native statements and one commit (#3870)', async () => {
    await setup();
    const nodes = Array.from({ length: 64 }, (_, i) => ({
      nodeId: `Function:a:moved${i}`,
      contentHash: `hash${i}`,
      sourceStartLine: 10 + i,
      sourceEndLine: 11 + i,
    }));
    await store.beginNodes(nodes);
    await store.appendBatch(
      nodes.flatMap((node) =>
        [0, 1].map((chunkIndex) => ({
          ...node,
          ...chunk(chunkIndex),
          startLine: node.sourceStartLine + chunkIndex,
          // An interior chunk moves by the delta; the last follows the new end.
          endLine: chunkIndex ? node.sourceEndLine : node.sourceStartLine,
        })),
      ),
    );
    await store.checkpointUnit(
      await store.finishNodes(nodes.map((node) => ({ ...node, chunks: 2 }))),
    );
    const moved = nodes.map((node, i) => ({
      ...node,
      // Every other group keeps its lines, so only half the unit relocates.
      sourceStartLine: node.sourceStartLine + (i % 2 ? 0 : 5),
      sourceEndLine: node.sourceEndLine + (i % 2 ? 0 : 7),
    }));
    const queries = vi.spyOn(lbug.Connection.prototype, 'query');
    const execute = vi.spyOn(lbug.Connection.prototype, 'execute');
    const retained = await store.reuseNodes(moved);
    const commits = queries.mock.calls.filter(([sql]) => sql === 'COMMIT').length;
    // Receipts, verify, relocate, line check, receipt update — not 5 per node.
    expect(execute.mock.calls.length).toBeLessThanOrEqual(5);
    expect(commits).toBe(1);
    queries.mockRestore();
    execute.mockRestore();
    expect(retained.size).toBe(64);
    for (const [i, node] of moved.entries()) {
      const receipt = retained.get(node.nodeId);
      expect(receipt).toMatchObject({
        sourceStartLine: node.sourceStartLine,
        sourceEndLine: node.sourceEndLine,
      });
      if (!receipt) throw new Error('Group was not retained');
      const shift = i % 2 ? 0 : 5;
      expect(await store.readChunks(receipt, 0, 2)).toMatchObject([
        {
          startLine: nodes[i].sourceStartLine + shift,
          endLine: nodes[i].sourceStartLine + shift,
        },
        { startLine: nodes[i].sourceStartLine + 1 + shift, endLine: node.sourceEndLine },
      ]);
    }
    expect(await store.reusable(moved[0].nodeId, moved[0].contentHash)).toMatchObject({
      sourceStartLine: moved[0].sourceStartLine,
      sourceEndLine: moved[0].sourceEndLine,
    });
  });

  it('checks a unit of reusable groups with bounded native statements (#3870)', async () => {
    await setup();
    const nodes = Array.from({ length: 64 }, (_, i) => ({
      nodeId: `Function:a:prior${i}`,
      contentHash: `hash${i}`,
    }));
    await store.beginNodes(nodes);
    await store.appendBatch(nodes.map((node) => ({ ...node, ...chunk(0) })));
    await store.checkpointUnit(
      await store.finishNodes(nodes.map((node) => ({ ...node, chunks: 1 }))),
    );
    const execute = vi.spyOn(lbug.Connection.prototype, 'execute');
    const found = await store.reusableNodes(
      nodes.map((node, i) => ({
        nodeId: node.nodeId,
        contentHash: i === 3 ? 'changed' : node.contentHash,
      })),
    );
    expect(execute.mock.calls.length).toBeLessThanOrEqual(2);
    execute.mockRestore();
    expect(found.size).toBe(63);
    expect(found.has(nodes[3].nodeId)).toBe(false);
  });

  it('wraps only a unit that both updates and creates receipts in a transaction', async () => {
    await setup();
    const node = (i: number) => ({ nodeId: `Function:a:mixed${i}`, contentHash: `hash${i}` });
    const queries = vi.spyOn(lbug.Connection.prototype, 'query');
    const transactions = () =>
      queries.mock.calls.filter(([sql]) => sql === 'BEGIN TRANSACTION').length;
    await store.beginNodes([node(0)]);
    expect(transactions()).toBe(0);
    // A replayed unit only updates; a lone statement is already atomic.
    await store.beginNodes([node(0)]);
    expect(transactions()).toBe(0);
    await store.beginNodes([node(0), node(1)]);
    expect(transactions()).toBe(1);
    queries.mockRestore();
    const nodes = [node(0), node(1)];
    await store.appendBatch(nodes.map((entry) => ({ ...entry, ...chunk(0) })));
    const receipts = await store.finishNodes(nodes.map((entry) => ({ ...entry, chunks: 1 })));
    expect(receipts.map((receipt) => [receipt.nodeId, receipt.chunks, receipt.complete])).toEqual([
      ['Function:a:mixed0', 1, true],
      ['Function:a:mixed1', 1, true],
    ]);
  });

  it('plans every per-unit write statement as a primary-key lookup, never a table scan (#3870)', async () => {
    const options = await setup();
    const nodes = [0, 1, 2].map((i) => ({
      nodeId: `Function:a:plan${i}`,
      contentHash: `${i}`.repeat(40),
    }));
    const prepare = vi.spyOn(lbug.Connection.prototype, 'prepare');
    const execute = vi.spyOn(lbug.Connection.prototype, 'execute');
    await store.beginNodes(nodes);
    // A replayed unit updates its existing receipts instead of creating them.
    await store.beginNodes(nodes);
    await store.appendBatch(nodes.map((node) => ({ ...node, ...chunk(0) })));
    const receipts = await store.finishNodes(
      nodes.map((node) => ({ ...node, chunks: 1, inputsDigest: 'b'.repeat(40) })),
    );
    await store.checkpointUnit(receipts);
    const selection = nodes.map((node) => node.nodeId);
    await store.markSelected('c'.repeat(64), selection.slice(0, 1));
    // The second selection both updates an existing row and creates new rows.
    const query = vi.spyOn(lbug.Connection.prototype, 'query');
    await store.markSelected('d'.repeat(64), selection);
    expect(query.mock.calls.filter(([sql]) => sql === 'BEGIN TRANSACTION')).toHaveLength(1);
    expect(query.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(1);
    query.mockRestore();
    // Cross a hash-index batch boundary with both a repeated key and a fresh one.
    const directory = path.join(options.directory, 'source');
    await fs.mkdir(directory);
    const source = await VectorStore.open({ ...options, directory, identity: 'e'.repeat(64) });
    try {
      const entry = (i: number, column: number) => ({
        nodeId: `Function:a:plan${i}@1:${column}`,
        contentHash: `${'a'.repeat(40)}:${'b'.repeat(64)}`,
        sourceStartLine: 1,
        sourceEndLine: 2,
      });
      const first = Array.from({ length: 64 }, (_, i) => entry(i, 0));
      for (const batch of [first, [entry(0, 1), entry(64, 0)]]) {
        await source.beginNodes(batch);
        await source.appendBatch(batch.map((node) => ({ ...node, ...chunk(0) })));
        await source.finishNodes(batch.map((node) => ({ ...node, chunks: 1 })));
      }
      const requests = [0, 64].map((i) => ({
        ...entry(i, 2),
        async *inputs() {
          yield chunk(0);
        },
      }));
      // A bare hash or an absolute source digest still works for the exact ID only.
      const legacy = [
        { ...entry(65, 0), contentHash: 'a'.repeat(40) },
        { ...entry(66, 0), contentHash: `${'a'.repeat(40)}:${'b'.repeat(40)}` },
      ];
      await source.beginNodes(legacy);
      await source.appendBatch(legacy.map((node) => ({ ...node, ...chunk(0) })));
      await source.finishNodes(legacy.map((node) => ({ ...node, chunks: 1 })));
      expect((await source.reusableNodes(legacy)).size).toBe(2);
      const moved = legacy.map((node, i) => ({
        ...requests[0],
        ...node,
        nodeId: entry(65 + i, 1).nodeId,
      }));
      const hits = await store.reusableByHash(source, [...requests, ...moved]);
      expect(new Set(hits.keys())).toEqual(new Set(requests.map((node) => node.nodeId)));
    } finally {
      await source.close();
    }
    const statements = await Promise.all(prepare.mock.results.map((result) => result.value));
    const captured = prepare.mock.calls.map(([sql], i) => ({
      sql,
      parameters: execute.mock.calls.find(([statement]) => statement === statements[i])?.[1],
    }));
    prepare.mockRestore();
    execute.mockRestore();
    await store.pruneUnselected('d'.repeat(64), 3);
    await store.close();
    store = undefined;
    const handle = await openLbugConnection(lbug, path.join(options.directory, 'vectors'), {
      bufferPoolBytes: options.bufferPoolBytes,
      threads: 1,
    });
    const plans: Array<{ sql: string; plan: string }> = [];
    try {
      for (const { sql, parameters } of captured) {
        const statement = await handle.conn.prepare(`EXPLAIN ${sql}`);
        const result = await handle.conn.execute(statement, parameters ?? {});
        const parts = Array.isArray(result) ? result : [result];
        const rows = (await Promise.all(parts.map((part) => part.getAll()))).flat();
        for (const part of parts) part.close();
        plans.push({ sql, plan: rows.flatMap((row) => Object.values(row)).join('\n') });
      }
    } finally {
      await closeLbugConnection(handle);
    }
    const matching = plans.filter(({ sql }) => sql.includes('MATCH'));
    expect(matching.length).toBeGreaterThanOrEqual(8);
    expect(matching.some(({ sql }) => sql.includes('ReuseHashGroup'))).toBe(true);
    expect(
      matching
        .filter(({ plan }) => !plan.includes('QUERY_PRIMARY_KEY_LOOKUP'))
        .map(({ sql }) => sql),
    ).toEqual([]);
    expect(
      plans.filter(({ plan }) => plan.includes('SCAN_NODE_TABLE')).map(({ sql }) => sql),
    ).toEqual([]);
  });

  it('rejects a cross-node chunk mismatch before completing any group in a unit', async () => {
    const options = await setup();
    const nodes = [0, 1].map((i) => ({ nodeId: `Function:a:group${i}`, contentHash: `hash${i}` }));
    await store.beginNodes(nodes);
    await store.appendBatch(nodes.map((node) => ({ ...node, ...chunk(0) })));
    await store.close();
    store = undefined;
    const handle = await openLbugConnection(lbug, path.join(options.directory, 'vectors'), {
      bufferPoolBytes: options.bufferPoolBytes,
      threads: 1,
    });
    try {
      const result = await handle.conn.query(
        "MATCH (e:CodeEmbedding {id:'Function:a:group1:0'}) SET e.nodeId='Function:a:group0'",
      );
      for (const part of Array.isArray(result) ? result : [result]) part.close();
    } finally {
      await closeLbugConnection(handle);
    }
    store = await VectorStore.open({ ...options, mode: 'resume' });
    await expect(store.finishNodes(nodes.map((node) => ({ ...node, chunks: 1 })))).rejects.toThrow(
      'invalid chunk set',
    );
    for (const node of nodes)
      expect(await store.reusable(node.nodeId, node.contentHash)).toBeNull();
  });

  it('finalizes distinct input hashes across chunk batches and preserves unhashed groups on reopen', async () => {
    const options = await setup();
    const nodes = [0, 1, 2].map((i) => ({
      nodeId: `Function:a:node${i}`,
      contentHash: String(i).repeat(40),
    }));
    await store.beginNodes(nodes);
    for (let start = 0; start < 601; start += 128) {
      const rows = Array.from({ length: Math.min(128, 601 - start) }, (_, i) => ({
        ...nodes[Math.floor((start + i) / 300)],
        ...chunk((start + i) % 300),
      }));
      await store.appendBatch(rows);
    }
    const digests = ['3'.repeat(40), '4'.repeat(64), undefined];
    await expect(
      store.finishNodes([{ ...nodes[1], chunks: 300, inputsDigest: '4'.repeat(63) }]),
    ).rejects.toThrow('Vector node coverage');
    const receipts = await store.finishNodes(
      nodes.map((node, i) => ({
        ...node,
        chunks: i < 2 ? 300 : 1,
        inputsDigest: digests[i],
      })),
    );
    expect(receipts.map((receipt) => receipt.contentHash)).toEqual([
      `${nodes[0].contentHash}:${'3'.repeat(40)}`,
      `${nodes[1].contentHash}:${'4'.repeat(64)}`,
      nodes[2].contentHash,
    ]);
    await store.checkpointUnit(receipts);
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'resume' });
    for (const receipt of receipts)
      expect(await store.reusable(receipt.nodeId, receipt.contentHash)).toEqual(receipt);
    expect(await store.seal(3, 601)).toBe('exact');
  });

  it('publishes an empty artifact without loading a model or ANN extension', async () => {
    const options = await setup();
    expect(await store.seal(0, 0)).toBe('exact');
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'read' });
  });

  it('replays incomplete groups and removes surplus old chunks without damaging completed groups', async () => {
    const options = await setup();
    await store.beginNode('Function:a:complete', 'hash');
    await store.append('Function:a:complete', 'hash', [chunk(0)]);
    const complete = await store.finishNode('Function:a:complete', 'hash', 1);
    await store.checkpointUnit([complete]);
    await store.beginNode('Function:a:active', 'old');
    await store.append('Function:a:active', 'old', [chunk(0), chunk(1), chunk(2)]);
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'resume' });
    expect(await store.reusable('Function:a:active', 'old')).toBeNull();
    expect(await store.reusable('Function:a:complete', 'hash')).toEqual(complete);
    await store.beginNode('Function:a:active', 'new');
    await store.append('Function:a:active', 'new', [chunk(0)]);
    const active = await store.finishNode('Function:a:active', 'new', 1);
    await store.checkpointUnit([active]);
    expect(await store.seal(2, 2)).toBe('exact');
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'read' });
    expect(await store.reusable('Function:a:active', 'new')).toEqual(active);
    await expect(store.beginNode('Function:a:active', 'other')).rejects.toThrow('immutable');
  });

  it('rejects invalid batches before mutation and never acknowledges a partial node', async () => {
    await setup();
    await store.beginNode('Function:a:node', 'hash');
    for (const invalid of [
      chunk(1),
      { ...chunk(0), embedding: [NaN, 0, 0, 0] },
      { ...chunk(0), embedding: [0, 0] },
      { ...chunk(0), endLine: 0 },
    ]) {
      await expect(store.append('Function:a:node', 'hash', [invalid])).rejects.toThrow();
    }
    await store.append('Function:a:node', 'hash', [chunk(0)]);
    await expect(
      store.checkpointUnit([
        { nodeId: 'Function:a:node', contentHash: 'hash', chunks: 1, complete: true },
      ]),
    ).rejects.toThrow('incomplete');
    await expect(store.finishNode('Function:a:node', 'hash', 2)).rejects.toThrow('coverage');
    await expect(store.seal(1, 1)).rejects.toThrow('incomplete');
    const receipt = await store.finishNode('Function:a:node', 'hash', 1);
    await store.checkpointUnit([receipt]);
  });

  it('refuses identity mismatch, missing chunks, and unpublished readers', async () => {
    const options = await setup();
    await store.beginNode('Function:a:node', 'hash');
    await store.append('Function:a:node', 'hash', [chunk(0), chunk(1)]);
    const receipt = await store.finishNode('Function:a:node', 'hash', 2);
    await store.checkpointUnit([receipt]);
    await store.close();
    store = undefined;
    await expect(VectorStore.open({ ...options, mode: 'read' })).rejects.toThrow('not complete');
    await expect(
      VectorStore.open({ ...options, mode: 'resume', identity: 'b'.repeat(64) }),
    ).rejects.toThrow('identity');
    const handle = await openLbugConnection(lbug, path.join(options.directory, 'vectors'), {
      bufferPoolBytes: options.bufferPoolBytes,
      threads: 1,
    });
    try {
      const result = await handle.conn.query(
        "MATCH (e:CodeEmbedding {id:'Function:a:node:1'}) DELETE e",
      );
      for (const part of Array.isArray(result) ? result : [result]) part.close();
    } finally {
      await closeLbugConnection(handle);
    }
    store = await VectorStore.open({ ...options, mode: 'resume' });
    await expect(store.reusable('Function:a:node', 'hash')).rejects.toThrow('missing chunks');
  });

  it('keeps a separately published graph readable while the vector writer is open', async () => {
    const options = await setup();
    const graphPath = path.join(options.directory, 'graph');
    let graph = await openLbugConnection(lbug, graphPath, {
      bufferPoolBytes: 64 * 1024 * 1024,
      threads: 1,
    });
    const run = async (sql: string) => {
      const result = await graph.conn.query(sql);
      const parts = Array.isArray(result) ? result : [result];
      try {
        return await parts[0].getAll();
      } finally {
        parts.forEach((part) => part.close());
      }
    };
    await run('CREATE NODE TABLE Function(id STRING, PRIMARY KEY(id))');
    await run("CREATE (:Function {id:'Function:a:node'})");
    await run('CHECKPOINT');
    await closeLbugConnection(graph);
    graph = await openLbugConnection(lbug, graphPath, {
      readOnly: true,
      bufferPoolBytes: 64 * 1024 * 1024,
      threads: 1,
    });
    try {
      await store.beginNode('Function:a:node', 'hash');
      await store.append('Function:a:node', 'hash', [chunk(0)]);
      expect(await run('MATCH (n:Function) RETURN n.id AS id')).toEqual([
        { id: 'Function:a:node' },
      ]);
    } finally {
      await closeLbugConnection(graph);
    }
  });

  it('does not replace an existing artifact or accept an unbounded reservation', async () => {
    const options = await setup();
    await expect(VectorStore.open(options)).rejects.toThrow('exists');
    await expect(VectorStore.open({ ...options, bufferPoolBytes: 0 })).rejects.toThrow(
      'reservation',
    );
    expect((await fs.stat(path.join(options.directory, 'vectors'))).isFile()).toBe(true);
  });
});

async function loadVectorFixture(directory: string): Promise<boolean> {
  const probe = await openLbugConnection(lbug, path.join(directory, 'extension-probe'), {
    bufferPoolBytes: 64 * 1024 * 1024,
    threads: 1,
  });
  try {
    return await new ExtensionManager().ensure(
      async (sql) => {
        const result = await probe.conn.query(sql);
        for (const cursor of Array.isArray(result) ? result : [result]) {
          try {
            await cursor.getAll();
          } finally {
            cursor.close();
          }
        }
      },
      'vector',
      'vector fixture',
      { policy: 'load-only' },
    );
  } finally {
    await closeLbugConnection(probe);
  }
}

describe('published vector readers', () => {
  it('seals a 20001-row 384-dimensional artifact within the admitted writer pool', async (context) => {
    const initial = await setup();
    await store.close();
    await fs.rm(path.join(initial.directory, 'vectors'), { force: true });
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
    const loaded = await loadVectorFixture(initial.directory);
    if (!loaded && process.env.GITNEXUS_REQUIRE_VECTOR !== '1') {
      context.skip('Optional native VECTOR extension is unavailable');
      return;
    }
    expect(loaded).toBe(true);
    const resources = resolveAnalysisResourceBudget({
      effectiveMemoryBytes: 8 * 1024 ** 3,
      availableCpus: 4,
      modelMemoryMb: 0,
    });
    store = await VectorStore.open({
      ...initial,
      dimensions: 384,
      batchBytes: 2 * 1024 ** 2,
      // The controller reserves the other half for a compatible reuse reader.
      bufferPoolBytes: Math.floor(resources.embedding.vectorPoolBytes / 2),
      // Index construction may use the whole CPU allowance (#3870).
      indexThreads: resources.embedding.indexThreads,
    });
    const indexThreads = vi.spyOn(lbug.Connection.prototype, 'setMaxNumThreadForExec');
    const nodeId = 'Function:source.ts:large';
    await store.beginNode(nodeId, 'hash');
    const total = 20001;
    for (let start = 0; start < total; start += 256) {
      await store.append(
        nodeId,
        'hash',
        Array.from({ length: Math.min(256, total - start) }, (_, offset) => ({
          chunkIndex: start + offset,
          startLine: start + offset + 1,
          endLine: start + offset + 1,
          embedding: Array.from({ length: 384 }, (_, dimension) =>
            dimension === 0 ? 1 : ((start + offset + dimension) % 997) / 997,
          ),
        })),
      );
    }
    await store.finishNode(nodeId, 'hash', total);
    const sealed = await store.seal(1, total);
    expect(sealed).toBe('hnsw');
    expect(initial.threads).toBe(1);
    expect(indexThreads.mock.calls).toEqual([[4]]);
    expect(store.isSealed).toBe(true);
    const options = store.options;
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'read' });
    expect(await store.seal(1, total)).toBe('hnsw');
  }, 120_000);

  it('seals a 14434-row 1536-dimensional artifact with a 256 MiB writer pool', async (context) => {
    const initial = await setup();
    await store.close();
    await fs.rm(path.join(initial.directory, 'vectors'), { force: true });
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
    const loaded = await loadVectorFixture(initial.directory);
    if (!loaded && process.env.GITNEXUS_REQUIRE_VECTOR !== '1') {
      context.skip('Optional native VECTOR extension is unavailable');
      return;
    }
    expect(loaded).toBe(true);
    const resources = resolveAnalysisResourceBudget({
      effectiveMemoryBytes: 8 * 1024 ** 3,
      availableCpus: 4,
      modelMemoryMb: 0,
    });
    store = await VectorStore.open({
      ...initial,
      dimensions: 1536,
      batchBytes: 2 * 1024 ** 2,
      // Exercise high-dimensional vectors under constrained writer memory.
      bufferPoolBytes: 256 * 1024 ** 2,
      // Index construction may use the whole CPU allowance (#3870).
      indexThreads: resources.embedding.indexThreads,
    });
    const indexThreads = vi.spyOn(lbug.Connection.prototype, 'setMaxNumThreadForExec');
    const nodeId = 'Function:source.ts:large';
    await store.beginNode(nodeId, 'hash');
    const total = 14434;
    for (let start = 0; start < total; start += 64) {
      await store.append(
        nodeId,
        'hash',
        Array.from({ length: Math.min(64, total - start) }, (_, offset) => ({
          chunkIndex: start + offset,
          startLine: start + offset + 1,
          endLine: start + offset + 1,
          embedding: Array.from({ length: 1536 }, (_, dimension) =>
            dimension === 0 ? 1 : ((start + offset + dimension) % 997) / 997,
          ),
        })),
      );
    }
    await store.finishNode(nodeId, 'hash', total);
    const sealed = await store.seal(1, total);
    expect(sealed).toBe('hnsw');
    expect(initial.threads).toBe(1);
    expect(indexThreads.mock.calls).toEqual([[4]]);
    expect(store.isSealed).toBe(true);
    const options = store.options;
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'read' });
    expect(await store.seal(1, total)).toBe('hnsw');
  }, 120_000);

  it('resumes writes after a crash between HNSW creation and publication', async (context) => {
    const options = await setup();
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
    const nodeId = 'Function:source.ts:alpha';
    await store.beginNode(nodeId, 'old');
    await store.append(nodeId, 'old', [chunk(0)]);
    await store.finishNode(nodeId, 'old', 1);
    await store.checkpointUnit(
      [...(await store.completedNodes([nodeId]))].map(([, receipt]) => receipt),
    );
    await store.close();
    const handle = await openLbugConnection(lbug, path.join(options.directory, 'vectors'), {
      bufferPoolBytes: options.bufferPoolBytes,
      threads: 1,
    });
    try {
      const query = async (sql: string) => {
        const result = await handle.conn.query(sql);
        for (const cursor of Array.isArray(result) ? result : [result]) {
          try {
            await cursor.getAll();
          } finally {
            cursor.close();
          }
        }
      };
      const loaded = await new ExtensionManager().ensure(
        query,
        'vector',
        'interrupted vector fixture',
        { policy: 'load-only' },
      );
      if (!loaded && process.env.GITNEXUS_REQUIRE_VECTOR !== '1') {
        context.skip('Optional native VECTOR extension is unavailable');
        return;
      }
      expect(loaded).toBe(true);
      await query(
        "CALL CREATE_VECTOR_INDEX('CodeEmbedding', 'code_embedding_idx', 'embedding', metric := 'cosine')",
      );
      await query('CHECKPOINT');
    } finally {
      await closeLbugConnection(handle, {
        strict: true,
        databasePath: path.join(options.directory, 'vectors'),
      });
    }
    store = await VectorStore.open({ ...options, mode: 'resume' });
    const addedNodeId = 'Function:source.ts:beta';
    await store.beginNode(addedNodeId, 'added');
    await store.append(addedNodeId, 'added', [chunk(0)]);
    await store.finishNode(addedNodeId, 'added', 1);
    await store.beginNode(nodeId, 'new');
    await store.append(nodeId, 'new', [chunk(0), chunk(1)]);
    await store.finishNode(nodeId, 'new', 2);
    expect(await store.seal(2, 3)).toBe('hnsw');
  });

  it('shares one native database across independently pinned vector files', async () => {
    const options = await setup();
    const id = 'Function:source.ts:alpha';
    await store.beginNode(id, 'hash');
    await store.append(id, 'hash', [chunk(0)]);
    await store.finishNode(id, 'hash', 1);
    await store.seal(1, 1);
    await store.close();
    const first = path.join(options.directory, 'vectors');
    const second = path.join(options.directory, 'sibling-vectors');
    await fs.link(first, second);
    const close = vi.spyOn(lbug.Database.prototype, 'close');
    const reservation = { kind: 'vector' as const, bufferPoolBytes: 64 * 1024 * 1024, threads: 1 };
    try {
      await readerPool.initLbug('vector-first', first, reservation);
      await readerPool.initLbug('vector-second', second, reservation);
      await readerPool.closeLbug('vector-first');
      expect(close).not.toHaveBeenCalled();
      // POSIX can unlink the retired path while its immutable inode is open.
      // Windows may retain that path until the last reader releases it.
      if (process.platform !== 'win32') await fs.unlink(first);
      expect(
        await readerPool.executeQuery(
          'vector-second',
          'MATCH (e:CodeEmbedding) RETURN e.nodeId AS id',
        ),
      ).toEqual([{ id }]);
      await readerPool.closeLbug('vector-second');
      expect(close).toHaveBeenCalledOnce();
      await readerPool.initLbug('vector-second', second, reservation);
      expect(
        await readerPool.executeQuery(
          'vector-second',
          'MATCH (e:CodeEmbedding) RETURN e.nodeId AS id',
        ),
      ).toEqual([{ id }]);
    } finally {
      await readerPool.closeLbug();
      close.mockRestore();
    }
  });

  it('publishes a native FTS graph before opening the independent vector writer', async (context) => {
    temporary = await createTempDir();
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
    vi.stubEnv('GITNEXUS_LBUG_BUFFER_POOL_SIZE', String(64 * 1024 * 1024));
    const root = await fs.realpath(temporary.dbPath);
    const stage = path.join(root, `lbug.staging.${randomUUID()}`);
    const graph = await openLbugConnection(lbug, stage, {
      bufferPoolBytes: 64 * 1024 * 1024,
      threads: 1,
    });
    const query = async (sql: string) => {
      const result = await graph.conn.query(sql);
      const rows = [];
      for (const part of Array.isArray(result) ? result : [result]) {
        try {
          rows.push(...(await part.getAll()));
        } finally {
          await part.close();
        }
      }
      return rows;
    };
    let prepared;
    try {
      const ready = await new ExtensionManager().ensure(query, 'fts', 'publication fixture', {
        policy: 'load-only',
      });
      if (!ready) {
        if (process.env.GITNEXUS_REQUIRE_FTS === '1') throw new Error('Native FTS is required');
        context.skip('Optional native FTS extension is unavailable');
        return;
      }
      await query('CREATE NODE TABLE Function (id STRING, name STRING, PRIMARY KEY(id))');
      await query("CREATE (:Function {id:'Function:source.ts:alpha', name:'alpha'})");
      await query("CALL CREATE_FTS_INDEX('Function', 'function_fts', ['name'])");
      await query('CHECKPOINT');
      prepared = await prepareAnalysisPublication(
        root,
        stage,
        {
          repoPath: '/repo',
          lastCommit: 'abc',
          indexedAt: 'now',
          stats: { nodes: 1 },
          runnerIdentity: { schemaVersion: 4 } as RepoMeta['runnerIdentity'],
        },
        'c'.repeat(64),
      );
    } finally {
      await closeLbugConnection(graph);
    }
    const metadata = await publishPreparedAnalysis(root, {
      verify: async (file) => {
        await readerPool.initLbug('verify-publication', file);
        try {
          expect(
            await readerPool.executeQuery(
              'verify-publication',
              "CALL QUERY_FTS_INDEX('Function', 'function_fts', 'alpha') YIELD node, score RETURN node.name AS name",
            ),
          ).toEqual([{ name: 'alpha' }]);
        } finally {
          await readerPool.closeLbug('verify-publication');
        }
      },
      saveMetadata: (meta) => saveMeta(root, meta),
    });
    expect(metadata?.graphPath).toBe(prepared.graphFile);
    const publishedPath = path.join(root, prepared.graphFile);
    const directory = path.join(root, 'embeddings', 'd'.repeat(64));
    await fs.mkdir(directory, { recursive: true });
    try {
      await readerPool.initLbug('warm-fts', publishedPath);
      store = await VectorStore.open({
        directory,
        identity: 'd'.repeat(64),
        dimensions: 4,
        mode: 'create',
        bufferPoolBytes: 64 * 1024 * 1024,
        threads: 1,
        batchBytes: 64 * 1024,
      });
      await store.beginNode('Function:source.ts:alpha', 'hash');
      await store.append('Function:source.ts:alpha', 'hash', [chunk(0)]);
      await readerPool.initLbug('cold-fts', publishedPath);
      for (const key of ['warm-fts', 'cold-fts']) {
        expect(
          await readerPool.executeQuery(
            key,
            "CALL QUERY_FTS_INDEX('Function', 'function_fts', 'alpha') YIELD node, score RETURN node.name AS name",
          ),
        ).toEqual([{ name: 'alpha' }]);
      }
    } finally {
      await readerPool.closeLbug();
    }
  });

  it('uses the native ANN lane when exact scan cannot cover the artifact', async (context) => {
    temporary = await createTempDir();
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
    vi.stubEnv('GITNEXUS_SEMANTIC_EXACT_SCAN_LIMIT', '1');
    const root = temporary.dbPath;
    const loaded = await loadVectorFixture(root);
    if (!loaded && process.env.GITNEXUS_REQUIRE_VECTOR !== '1') {
      context.skip('Optional native VECTOR extension is unavailable');
      return;
    }
    expect(loaded).toBe(true);
    const generation = 'a'.repeat(32);
    const identity = 'b'.repeat(64);
    const directory = path.join(root, 'embeddings', identity);
    await fs.mkdir(directory, { recursive: true });
    const options: VectorStoreOptions = {
      directory,
      identity,
      dimensions: 4,
      mode: 'create',
      bufferPoolBytes: 64 * 1024 * 1024,
      threads: 1,
      batchBytes: 64 * 1024,
    };
    store = await VectorStore.open(options);
    await store.beginNode('Function:source.ts:alpha', 'hash');
    await store.append('Function:source.ts:alpha', 'hash', [chunk(0), chunk(1)]);
    await store.finishNode('Function:source.ts:alpha', 'hash', 2);
    const kind = await store.seal(1, 2);
    expect(kind).toBe('hnsw');
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'read' });
    expect(await store.seal(1, 2)).toBe('hnsw');
    await store.close();
    const metadata: RepoMeta = {
      repoPath: '/repo',
      lastCommit: 'abc',
      indexedAt: 'now',
      graphPath: `lbug.generation.${generation}`,
      graphGeneration: { version: 1, id: generation, coveredContent: 'c'.repeat(64) },
      vectorGeneration: {
        version: 1,
        identity,
        graphGeneration: generation,
        vectorIdentity: createHash('sha256')
          .update(JSON.stringify(['local', 'fixture', 4]))
          .digest('hex'),
        inputIdentity: 'd'.repeat(64),
        dimensions: 4,
        nodes: 1,
        chunks: 2,
        indexKind: kind,
      },
    };
    try {
      const found = await searchVectorGeneration(
        { metadataDirectory: root, metadata, graphPath: path.join(root, metadata.graphPath!) },
        async () => [0.1, 0.2, 0.3, 0.4],
        5,
        1,
        async () => ({ provider: 'local', model: 'fixture', dimensions: 4 }),
      );
      expect(found).toEqual([
        expect.objectContaining({ nodeId: 'Function:source.ts:alpha', startLine: 1, endLine: 2 }),
      ]);
      const execute = readerPool.executeParameterized;
      vi.spyOn(readerPool, 'executeParameterized').mockImplementation((db, sql, params) =>
        sql.includes('QUERY_VECTOR_INDEX') ? Promise.resolve([]) : execute(db, sql, params),
      );
      vi.stubEnv('GITNEXUS_SEMANTIC_EXACT_SCAN_LIMIT', '10');
      expect(
        await searchVectorGeneration(
          { metadataDirectory: root, metadata, graphPath: path.join(root, metadata.graphPath!) },
          async () => [0.1, 0.2, 0.3, 0.4],
          5,
          1,
          async () => ({ provider: 'local', model: 'fixture', dimensions: 4 }),
        ),
      ).toEqual([
        expect.objectContaining({
          nodeId: 'Function:source.ts:alpha',
          chunkIndex: 0,
          startLine: 1,
          endLine: 2,
          distance: expect.any(Number),
        }),
      ]);
    } finally {
      await readerPool.closeLbug();
    }
  });

  it('serves warm and cold graph readers while vectors are unpublished, then searches the closed artifact concurrently', async () => {
    temporary = await createTempDir();
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'never');
    vi.stubEnv('GITNEXUS_LBUG_BUFFER_POOL_SIZE', String(64 * 1024 * 1024));
    const root = temporary.dbPath;
    const generation = 'a'.repeat(32);
    const identity = 'b'.repeat(64);
    const graphPath = path.join(root, `lbug.generation.${generation}`);
    const graph = await openLbugConnection(lbug, graphPath, {
      bufferPoolBytes: 64 * 1024 * 1024,
      threads: 1,
    });
    try {
      for (const query of [
        'CREATE NODE TABLE Function (id STRING, name STRING, PRIMARY KEY(id))',
        "CREATE (:Function {id:'Function:source.ts:alpha', name:'alpha'})",
        'CHECKPOINT',
      ]) {
        const result = await graph.conn.query(query);
        for (const part of Array.isArray(result) ? result : [result]) {
          await part.getAll();
          await part.close();
        }
      }
    } finally {
      await closeLbugConnection(graph);
    }
    const directory = path.join(root, 'embeddings', identity);
    await fs.mkdir(directory, { recursive: true });
    store = await VectorStore.open({
      directory,
      identity,
      dimensions: 4,
      mode: 'create',
      bufferPoolBytes: 64 * 1024 * 1024,
      threads: 1,
      batchBytes: 64 * 1024,
    });
    const metadata: RepoMeta = {
      repoPath: '/repo',
      lastCommit: 'abc',
      indexedAt: 'now',
      graphPath: path.basename(graphPath),
      graphGeneration: { version: 1, id: generation, coveredContent: 'c'.repeat(64) },
      embeddingJob: { version: 1, identity, graphGeneration: generation },
    };
    const snapshot = { metadataDirectory: root, metadata, graphPath };
    await saveMeta(root, metadata);
    const embed = vi.fn(async () => [0.1, 0.2, 0.3, 0.4]);
    const vectorIdentity = { provider: 'local', model: 'fixture', dimensions: 4 };
    const resolveIdentity = async () => vectorIdentity;
    try {
      await readerPool.initLbug(graphPath, graphPath);
      await store.beginNode('Function:source.ts:alpha', 'hash');
      await store.append('Function:source.ts:alpha', 'hash', [chunk(0), chunk(1)]);
      expect(await searchVectorGeneration(snapshot, embed, 5, 1, resolveIdentity)).toEqual([]);
      expect(embed).not.toHaveBeenCalled();
      await readerPool.initLbug('cold-reader', graphPath);
      for (const key of [graphPath, 'cold-reader']) {
        expect(
          await readerPool.executeQuery(key, 'MATCH (n:Function) RETURN n.name AS name'),
        ).toEqual([{ name: 'alpha' }]);
      }
      const receipt = await store.finishNode('Function:source.ts:alpha', 'hash', 2);
      await store.checkpointUnit([receipt]);
      const indexKind = await store.seal(1, 2);
      await store.close();
      const publishedGeneration: NonNullable<RepoMeta['vectorGeneration']> = {
        version: 1,
        identity,
        graphGeneration: generation,
        vectorIdentity: createHash('sha256')
          .update(JSON.stringify(['local', 'fixture', 4]))
          .digest('hex'),
        inputIdentity: 'd'.repeat(64),
        dimensions: 4,
        nodes: 1,
        chunks: 2,
        indexKind,
      };
      const resources = { bufferPoolBytes: 64 * 1024 * 1024, threads: 1, batchBytes: 64 * 1024 };
      const actions = {
        loadMetadata: () => loadMeta(root),
        saveMetadata: (meta: RepoMeta) => saveMeta(root, meta),
      };
      await expect(
        publishVectorGeneration(root, { ...publishedGeneration, nodes: 2 }, resources, actions),
      ).rejects.toThrow('incomplete');
      expect((await loadMeta(root))?.vectorGeneration).toBeUndefined();
      const published = await publishVectorGeneration(
        root,
        publishedGeneration,
        resources,
        actions,
      );
      expect(published?.embeddingJob).toBeUndefined();
      expect(published?.stats?.embeddings).toBe(2);
      snapshot.metadata = published!;
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          searchVectorGeneration(snapshot, embed, 5, 1, resolveIdentity),
        ),
      );
      for (const result of results)
        expect(result).toEqual([
          expect.objectContaining({
            nodeId: 'Function:source.ts:alpha',
            chunkIndex: 0,
            startLine: 1,
            endLine: 2,
          }),
        ]);
      expect(embed).toHaveBeenCalledTimes(8);
      embed.mockClear();
      expect(
        await searchVectorGeneration(snapshot, embed, 5, 1, async () => ({
          ...vectorIdentity,
          model: 'different',
        })),
      ).toEqual([]);
      expect(embed).not.toHaveBeenCalled();
    } finally {
      await readerPool.closeLbug();
    }
  });

  it('keeps complete vectors retryable when exact coverage exceeds the reader limit', async () => {
    const options = await setup();
    vi.stubEnv('GITNEXUS_SEMANTIC_EXACT_SCAN_LIMIT', '1');
    await store.beginNode('Function:source.ts:alpha', 'hash');
    await store.append('Function:source.ts:alpha', 'hash', [chunk(0), chunk(1)]);
    await store.finishNode('Function:source.ts:alpha', 'hash', 2);
    expect(await store.seal(1, 2)).toBe('exact');
    await store.close();
    await expect(VectorStore.open({ ...options, mode: 'read' })).rejects.toThrow('not complete');
    store = await VectorStore.open({ ...options, mode: 'resume' });
    expect((await store.completedNodes(['Function:source.ts:alpha'])).size).toBe(1);
    // Restoring a viable exact policy exercises index-only completion; no
    // replacement or provider call is needed to publish the existing rows.
    vi.stubEnv('GITNEXUS_SEMANTIC_EXACT_SCAN_LIMIT', '2');
    expect(await store.seal(1, 2)).toBe('exact');
    await store.close();
    store = await VectorStore.open({ ...options, mode: 'read' });
    expect((await store.completedNodes(['Function:source.ts:alpha'])).size).toBe(1);
  });
});
