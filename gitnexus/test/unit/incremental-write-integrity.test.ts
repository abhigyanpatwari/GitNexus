import { execFile, type ExecFileException } from 'node:child_process';
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import lbug from '@ladybugdb/core';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { tsxLoaderUrl } from '../helpers/cli-entry.js';
import { setupMiniRepo } from '../helpers/mini-repo.js';
import { readEmbeddingNodeIds, seedEmbeddingsForFiles } from '../helpers/embedding-seed.js';
import {
  getStoragePaths,
  loadMeta,
  readRegistry,
  saveMeta,
} from '../../src/storage/repo-manager.js';
import * as adapter from '../../src/core/lbug/lbug-adapter.js';
import * as fts from '../../src/core/search/fts-indexes.js';
import * as analyzerIdentity from '../../src/core/analyzer-identity.js';
import * as checkpoints from '../../src/core/lbug/wal-checkpoint-driver.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import { reconcileGraphNodeIdentities } from '../../src/core/incremental/write-reconciliation.js';
import { persistedMutationRows } from '../../src/core/incremental/persisted-mutation-rows.js';
import {
  MAX_INCREMENTAL_WRITES,
  MAX_INCREMENTAL_MUTATION_ROWS,
} from '../../src/core/incremental/compaction-policy.js';

// Vitest can finish a timed-out test before its async body reaches finally.
// Keep the connection and mocks owned until even the body's cleanup has returned.
let nativeOwner: string | undefined;
function useNativeConnection(): Disposable {
  if (nativeOwner) throw new Error(`LadybugDB is still in use by ${nativeOwner}`);
  nativeOwner = expect.getState().currentTestName ?? 'the previous test';
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  onTestFinished(() => done);
  return {
    [Symbol.dispose]() {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      nativeOwner = undefined;
      release();
    },
  };
}

const options = { skipAgentsMd: true, skipSkills: true };
const callbacks = { onProgress: () => {} };
const analysisTimeout = 120_000;

describe('hybrid graph writes (real LadybugDB)', () => {
  it.each([MAX_INCREMENTAL_MUTATION_ROWS - 1, MAX_INCREMENTAL_MUTATION_ROWS])(
    'selects the write plan at the persisted footprint boundary (%s rows)',
    async (rows) => {
      using _connection = useNativeConnection();
      const repo = await setupMiniRepo('gitnexus-hybrid-boundary-');
      const { lbugPath } = getStoragePaths(repo.dbPath);
      const relative = 'src/isolated.ts';
      // The write set also refreshes the containing Folder and its edges.
      const writePaths = [relative, 'src'];
      try {
        initGitRepo(repo.dbPath);
        await writeFile(path.join(repo.dbPath, relative), 'export {};\n');
        commitAll(repo.dbPath, 'isolated file');
        await runFullAnalysis(repo.dbPath, options, callbacks);
        await adapter.initLbug(lbugPath);
        const existing = await persistedMutationRows(writePaths, MAX_INCREMENTAL_MUTATION_ROWS);
        await adapter.executePrepared(
          'UNWIND $names AS name CREATE (:Function {id: $prefix + name, name: name, filePath: $filePath})',
          {
            names: Array.from({ length: rows - existing }, (_, i) => `old${i}`),
            prefix: `Function:${relative}:`,
            filePath: relative,
          },
        );
        expect(await persistedMutationRows(writePaths, MAX_INCREMENTAL_MUTATION_ROWS)).toBe(rows);
        await adapter.closeLbug();
        await appendFile(path.join(repo.dbPath, relative), '// changed\n');
        commitAll(repo.dbPath, 'small fresh footprint');
        const logs: string[] = [];
        const result = await runFullAnalysis(repo.dbPath, options, {
          ...callbacks,
          onLog: (message) => logs.push(message),
        });
        expect(result.incrementalStats?.writeMode, logs.join('\n')).toBe(
          rows < MAX_INCREMENTAL_MUTATION_ROWS ? 'incremental' : 'full',
        );
      } finally {
        await adapter.closeLbug();
        await repo.cleanup();
      }
    },
    120_000,
  );

  it.each(['delete', 'rename'] as const)(
    'keeps a small file %s selective',
    async (mode) => {
      using _connection = useNativeConnection();
      const repo = await setupMiniRepo('gitnexus-hybrid-removed-');
      try {
        initGitRepo(repo.dbPath);
        await runFullAnalysis(repo.dbPath, options, callbacks);
        const oldPath = path.join(repo.dbPath, 'src/formatter.ts');
        if (mode === 'delete') await rm(oldPath);
        else await rename(oldPath, path.join(repo.dbPath, 'src/renamed.ts'));
        commitAll(repo.dbPath, mode);
        const result = await runFullAnalysis(repo.dbPath, options, callbacks);
        expect(result.incrementalStats).toMatchObject({
          deletedFiles: 1,
          writeMode: 'incremental',
        });
        const forced = await runFullAnalysis(repo.dbPath, { ...options, force: true }, callbacks);
        expect(result.stats).toEqual(forced.stats);
      } finally {
        await adapter.closeLbug();
        await repo.cleanup();
      }
    },
    120_000,
  );

  it('adds and removes the folders above added and deleted files', async () => {
    using _connection = useNativeConnection();
    const repo = await setupMiniRepo('gitnexus-hybrid-folders-');
    const { lbugPath } = getStoragePaths(repo.dbPath);
    const readFolders = async () => {
      await adapter.initLbug(lbugPath);
      const folders = await adapter.executeQuery(
        'MATCH (n:Folder) RETURN n.filePath AS path ORDER BY path',
      );
      const contained = await adapter.executeQuery(
        "MATCH (f:Folder)-[r:CodeRelation]->(n) WHERE r.type = 'CONTAINS' RETURN f.id AS parent, n.id AS child ORDER BY parent, child",
      );
      await adapter.closeLbug();
      return {
        folders: folders.map((row) => row.path),
        contained: contained.map(({ parent, child }) => [parent, child]),
      };
    };
    try {
      initGitRepo(repo.dbPath);
      await mkdir(path.join(repo.dbPath, 'docs/guide/old'), { recursive: true });
      await writeFile(path.join(repo.dbPath, 'docs/keep.ts'), 'export {};\n');
      await writeFile(path.join(repo.dbPath, 'docs/guide/old/note.ts'), 'export {};\n');
      commitAll(repo.dbPath, 'nested folders');
      await runFullAnalysis(repo.dbPath, options, callbacks);
      const before = await readFolders();
      expect(before.folders).toEqual(['docs', 'docs/guide', 'docs/guide/old', 'src']);

      // `manual` and `manual/new` hold no file themselves, only folders.
      await rm(path.join(repo.dbPath, 'docs/guide'), { recursive: true });
      await mkdir(path.join(repo.dbPath, 'manual/new/deep'), { recursive: true });
      await writeFile(path.join(repo.dbPath, 'manual/new/deep/note.ts'), 'export {};\n');
      commitAll(repo.dbPath, 'move nested folders');
      const result = await runFullAnalysis(repo.dbPath, options, callbacks);

      expect(result.incrementalStats).toMatchObject({ deletedFiles: 1, writeMode: 'incremental' });
      const after = await readFolders();
      expect(after.folders).toEqual(['docs', 'manual', 'manual/new', 'manual/new/deep', 'src']);
      expect(after.contained).toContainEqual(['Folder:manual/new', 'Folder:manual/new/deep']);
      const forced = await runFullAnalysis(repo.dbPath, { ...options, force: true }, callbacks);
      expect(result.stats).toEqual(forced.stats);
      expect(after).toEqual(await readFolders());
    } finally {
      await adapter.closeLbug();
      await repo.cleanup();
    }
  }, 120_000);

  it('stays incremental when a file is added below a large folder', async () => {
    using _connection = useNativeConnection();
    const repo = await setupMiniRepo('gitnexus-hybrid-large-folder-');
    const skipFts = { ...options, skipFts: true };
    try {
      initGitRepo(repo.dbPath);
      await mkdir(path.join(repo.dbPath, 'src/lib'));
      await writeFile(path.join(repo.dbPath, 'src/lib/keep.ts'), 'export {};\n');
      // Rewriting `src` would count the link to each of these files.
      await Promise.all(
        Array.from({ length: MAX_INCREMENTAL_MUTATION_ROWS }, (_, i) =>
          writeFile(path.join(repo.dbPath, `src/note${i}.txt`), ''),
        ),
      );
      commitAll(repo.dbPath, 'large folder');
      await runFullAnalysis(repo.dbPath, skipFts, callbacks);

      await writeFile(path.join(repo.dbPath, 'src/lib/new.ts'), 'export {};\n');
      await mkdir(path.join(repo.dbPath, 'src/other/deep'), { recursive: true });
      await writeFile(path.join(repo.dbPath, 'src/other/deep/new.ts'), 'export {};\n');
      commitAll(repo.dbPath, 'add files below it');
      const result = await runFullAnalysis(repo.dbPath, skipFts, callbacks);

      expect(result.incrementalStats?.writeMode).toBe('incremental');
      await adapter.initLbug(getStoragePaths(repo.dbPath).lbugPath);
      const parents = await adapter.executeQuery(
        "MATCH (f:Folder)-[r:CodeRelation]->(n:Folder) WHERE r.type = 'CONTAINS' RETURN f.id AS parent, n.id AS child ORDER BY child",
      );
      expect(parents.map(({ parent, child }) => [parent, child])).toEqual([
        ['Folder:src', 'Folder:src/lib'],
        ['Folder:src', 'Folder:src/other'],
        ['Folder:src/other', 'Folder:src/other/deep'],
      ]);
    } finally {
      await adapter.closeLbug();
      await repo.cleanup();
    }
  }, 120_000);

  it.each(['corrupt', 'version', 'missing', 'periodic', 'dirty'] as const)(
    'recovers an unreadable old graph without discarding its bytes (%s)',
    async (mode) => {
      using _connection = useNativeConnection();
      const repo = await setupMiniRepo('gitnexus-hybrid-unreadable-');
      const { storagePath, lbugPath } = getStoragePaths(repo.dbPath);
      try {
        await runFullAnalysis(repo.dbPath, options, callbacks);
        const before = await loadMeta(storagePath);
        assert(before?.graphCompaction);
        let damaged: Buffer | undefined;
        if (mode === 'missing') {
          await rm(lbugPath);
          await saveMeta(storagePath, { ...before, stats: { ...before.stats, embeddings: 3 } });
        } else {
          damaged = mode === 'version' ? await readFile(lbugPath) : Buffer.from('invalid graph');
          if (mode === 'version') {
            expect(damaged.subarray(0, 4).toString()).toBe('LBUG');
            damaged.writeBigUInt64LE(damaged.readBigUInt64LE(4) + 1n, 4);
          }
          await writeFile(lbugPath, damaged);
          await saveMeta(storagePath, {
            ...before,
            graphCompaction: {
              ...before.graphCompaction,
              incrementalWrites: MAX_INCREMENTAL_WRITES,
            },
            ...(mode === 'dirty'
              ? {
                  incrementalInProgress: {
                    startedAt: Date.now(),
                    toWriteCount: 1,
                    phase: 'load-graph',
                  },
                }
              : {}),
          });
        }
        const logs: string[] = [];
        await runFullAnalysis(
          repo.dbPath,
          {
            ...options,
            force: !['periodic', 'dirty'].includes(mode),
            // Force plus recorded vectors normally regenerates embeddings.
            // Exercise graph recovery without requiring a local model runtime.
            embeddingsNodeLimit: 1,
          },
          { ...callbacks, onLog: (message) => logs.push(message) },
        );
        const after = await loadMeta(storagePath);
        expect(after?.graphCompaction?.incrementalWrites).toBe(0);
        expect(after?.incrementalInProgress).toBeUndefined();
        expect(after?.stats?.nodes).toBe(before.stats?.nodes);
        if (mode === 'missing') {
          expect(logs.some((line) => line.includes('1-node safety cap'))).toBe(true);
          expect(after?.stats?.embeddings).toBe(0);
        }
        if (damaged) {
          const backups = (await readdir(path.dirname(lbugPath))).filter((name) =>
            name.startsWith('lbug.unreadable.'),
          );
          expect(backups).toHaveLength(1);
          expect(
            (await readFile(path.join(path.dirname(lbugPath), backups[0]))).equals(damaged),
          ).toBe(true);
          expect(
            logs.some((line) => line.includes('unreadable') && line.includes('retained')),
          ).toBe(true);
        }
      } finally {
        await adapter.closeLbug();
        await repo.cleanup();
      }
    },
    120_000,
  );

  it.each(['periodic', 'mutation'] as const)(
    'stops before compaction when the real cache schema probe fails (%s)',
    async (mode) => {
      using _connection = useNativeConnection();
      const repo = await setupMiniRepo('gitnexus-hybrid-probe-failure-');
      const { storagePath } = getStoragePaths(repo.dbPath);
      try {
        await runFullAnalysis(repo.dbPath, options, callbacks);
        const seeded = [
          ...(await seedEmbeddingsForFiles(repo.dbPath, ['src/handler.ts'], 2)).values(),
        ]
          .flat()
          .sort();
        const before = await loadMeta(storagePath);
        assert(before?.graphCompaction);
        const receipt =
          mode === 'periodic'
            ? { ...before.graphCompaction, incrementalWrites: MAX_INCREMENTAL_WRITES }
            : before.graphCompaction;
        await saveMeta(storagePath, { ...before, graphCompaction: receipt });
        if (mode === 'mutation') {
          initGitRepo(repo.dbPath);
          await writeFile(
            path.join(repo.dbPath, 'src/generated.ts'),
            Array.from(
              { length: MAX_INCREMENTAL_MUTATION_ROWS + 1 },
              (_, i) => `export function generated${i}() { return ${i}; }`,
            ).join('\n'),
          );
          commitAll(repo.dbPath, 'large source mutation');
        }
        const originalQuery = lbug.Connection.prototype.query;
        const query = vi
          .spyOn(lbug.Connection.prototype, 'query')
          .mockImplementation(function (sql) {
            if (sql.includes('MATCH (e:CodeEmbedding)') && sql.includes('LIMIT 1')) {
              return Promise.reject(new Error('IO exception: injected cache schema probe failure'));
            }
            return originalQuery.call(this, sql);
          });
        const copy = vi.spyOn(adapter, 'loadGraphToLbug');
        await expect(runFullAnalysis(repo.dbPath, options, callbacks)).rejects.toThrow(
          'injected cache schema probe failure',
        );
        expect(copy).not.toHaveBeenCalled();
        expect((await loadMeta(storagePath))?.graphCompaction).toEqual(receipt);
        query.mockRestore();
        expect((await readEmbeddingNodeIds(repo.dbPath)).sort()).toEqual(seeded);
      } finally {
        vi.restoreAllMocks();
        await adapter.closeLbug();
        await repo.cleanup();
      }
    },
    120_000,
  );

  it('keeps small edits incremental and compacts at the update deadline even without a source edit', async () => {
    using _connection = useNativeConnection();
    const repo = await setupMiniRepo('gitnexus-hybrid-periodic-');
    const { storagePath, lbugPath } = getStoragePaths(repo.dbPath);
    try {
      await runFullAnalysis(repo.dbPath, options, callbacks);
      const seed = await loadMeta(storagePath);
      assert(seed?.graphCompaction);
      expect(seed.graphCompaction).toEqual({
        version: 1,
        compactBytes: (await stat(lbugPath)).size,
        incrementalWrites: 0,
      });
      expect((await runFullAnalysis(repo.dbPath, options, callbacks)).alreadyUpToDate).toBe(true);

      await touchHandler(repo.dbPath);
      const edit = await runFullAnalysis(repo.dbPath, options, callbacks);
      expect(edit.incrementalStats?.writeMode).toBe('incremental');
      const afterEdit = await loadMeta(storagePath);
      assert(afterEdit?.graphCompaction);
      expect(afterEdit.graphCompaction).toEqual({ ...seed.graphCompaction, incrementalWrites: 1 });

      await saveMeta(storagePath, {
        ...afterEdit,
        graphCompaction: {
          ...afterEdit.graphCompaction,
          incrementalWrites: MAX_INCREMENTAL_WRITES,
        },
      });
      const compacted = await runFullAnalysis(repo.dbPath, options, callbacks);
      expect(compacted.alreadyUpToDate).not.toBe(true);
      expect(compacted.incrementalStats).toMatchObject({ changedFiles: 0, writeMode: 'full' });
      const final = await loadMeta(storagePath);
      expect(final?.graphCompaction).toEqual({
        version: 1,
        compactBytes: (await stat(lbugPath)).size,
        incrementalWrites: 0,
      });
      expect(final?.incrementalInProgress).toBeUndefined();
      expect((await runFullAnalysis(repo.dbPath, options, callbacks)).alreadyUpToDate).toBe(true);
    } finally {
      await adapter.closeLbug();
      await repo.cleanup();
    }
  }, 120_000);

  it.each(['missing', 'grown'] as const)(
    'rebuilds a %s compact baseline before an unchanged-snapshot no-op',
    async (mode) => {
      using _connection = useNativeConnection();
      const repo = await setupMiniRepo(`gitnexus-hybrid-${mode}-`);
      const { storagePath, lbugPath } = getStoragePaths(repo.dbPath);
      try {
        await runFullAnalysis(repo.dbPath, options, callbacks);
        const before = await loadMeta(storagePath);
        assert(before?.graphCompaction);
        if (mode === 'grown') {
          // Native allocation growth without a source change must still defeat
          // the clean-HEAD fast path. Compaction restores actual source content.
          await adapter.initLbug(lbugPath);
          await adapter.executePrepared(
            "MATCH (n:File) WHERE n.filePath = 'src/handler.ts' SET n.content = $content",
            { content: 'x'.repeat(20 * 1024 * 1024) },
          );
          await adapter.closeLbug();
          expect((await stat(lbugPath)).size - before.graphCompaction.compactBytes).toBeGreaterThan(
            16 * 1024 * 1024,
          );
        } else {
          await saveMeta(storagePath, { ...before, graphCompaction: undefined });
        }
        const result = await runFullAnalysis(repo.dbPath, options, callbacks);
        expect(result.incrementalStats?.writeMode).toBe('full');
        const after = await loadMeta(storagePath);
        expect(after?.graphCompaction?.incrementalWrites).toBe(0);
        expect(after?.graphCompaction?.compactBytes).toBe(before.graphCompaction.compactBytes);
      } finally {
        await adapter.closeLbug();
        await repo.cleanup();
      }
    },
    120_000,
  );

  it(
    'selects COPY for a large mutation contained in one file',
    async ({ signal }) => {
      const repo = await setupMiniRepo('gitnexus-hybrid-large-file-');
      const source = path.join(repo.dbPath, 'src/generated.ts');
      const runner = fileURLToPath(new URL('../helpers/large-mutation-copy.ts', import.meta.url));
      // Vitest can start the next case while a timed-out native query is still running (#4047).
      // Each analysis owns its connection. execFile waits for exit before we reuse the database.
      async function analyze(phase: 'baseline' | 'growth' | 'shrink', expectedFunctions?: number) {
        signal.throwIfAborted();
        const args = ['--import', tsxLoaderUrl(), runner, repo.dbPath];
        if (expectedFunctions !== undefined) args.push(String(expectedFunctions));
        await promisify(execFile)(process.execPath, args, {
          env: {
            ...process.env,
            GITNEXUS_HOME: path.join(repo.dbPath, '.git', 'gitnexus-home'),
            GITNEXUS_STORAGE_PATH: undefined,
            GITNEXUS_STORAGE_ROOT: undefined,
          },
          timeout: analysisTimeout,
          killSignal: 'SIGKILL',
        }).catch((error: ExecFileException) => {
          throw new Error(`LadybugDB ${phase} analysis failed (${error.signal ?? error.code}).`, {
            cause: error,
          });
        });
      }
      try {
        initGitRepo(repo.dbPath);
        await analyze('baseline');
        // Each function contributes a node and a DEFINES edge to the mutation budget.
        const functions = Math.ceil(MAX_INCREMENTAL_MUTATION_ROWS / 2);
        await writeFile(
          source,
          Array.from({ length: functions }, (_, i) => `export function f${i}() {}`).join('\n'),
        );
        commitAll(repo.dbPath, 'add one large source file');
        await expect(analyze('growth', functions)).resolves.toBeUndefined();

        // Only the persisted rows can put the now-empty file over the threshold.
        await writeFile(source, 'export {};\n');
        commitAll(repo.dbPath, 'empty the large source file');
        await expect(analyze('shrink', 0)).resolves.toBeUndefined();
      } finally {
        await repo.cleanup();
      }
    },
    3 * analysisTimeout + 30_000,
  );

  it('keeps compaction counters independent across small repositories', async () => {
    using _connection = useNativeConnection();
    const first = await setupMiniRepo('gitnexus-hybrid-first-');
    const second = await setupMiniRepo('gitnexus-hybrid-second-');
    try {
      await runFullAnalysis(first.dbPath, options, callbacks);
      await runFullAnalysis(second.dbPath, options, callbacks);
      const secondStorage = getStoragePaths(second.dbPath).storagePath;
      const before = await loadMeta(secondStorage);
      await touchHandler(first.dbPath);
      expect(
        (await runFullAnalysis(first.dbPath, options, callbacks)).incrementalStats?.writeMode,
      ).toBe('incremental');
      expect((await runFullAnalysis(second.dbPath, options, callbacks)).alreadyUpToDate).toBe(true);
      expect((await loadMeta(secondStorage))?.graphCompaction).toEqual(before?.graphCompaction);
      expect(
        (await loadMeta(getStoragePaths(first.dbPath).storagePath))?.graphCompaction
          ?.incrementalWrites,
      ).toBe(1);
    } finally {
      await adapter.closeLbug();
      await first.cleanup();
      await second.cleanup();
    }
  }, 120_000);

  it.each([false, true])(
    'preserves underreported vectors during periodic compaction unless explicitly dropped (drop=%s)',
    async (dropEmbeddings) => {
      using _connection = useNativeConnection();
      const repo = await setupMiniRepo('gitnexus-hybrid-vectors-');
      const { storagePath } = getStoragePaths(repo.dbPath);
      try {
        await runFullAnalysis(repo.dbPath, options, callbacks);
        const seeded = [
          ...(
            await seedEmbeddingsForFiles(repo.dbPath, ['src/handler.ts', 'src/db.ts'], 2)
          ).values(),
        ]
          .flat()
          .sort();
        expect(seeded.length).toBeGreaterThan(0);
        const before = await loadMeta(storagePath);
        assert(before?.graphCompaction);
        expect(before.stats?.embeddings ?? 0).toBe(0);
        await saveMeta(storagePath, {
          ...before,
          graphCompaction: { ...before.graphCompaction, incrementalWrites: MAX_INCREMENTAL_WRITES },
        });
        const result = await runFullAnalysis(
          repo.dbPath,
          { ...options, dropEmbeddings },
          callbacks,
        );
        expect(result.alreadyUpToDate).not.toBe(true);
        if (dropEmbeddings) expect(result.incrementalStats).toBeUndefined();
        else expect(result.incrementalStats?.writeMode).toBe('full');
        expect((await readEmbeddingNodeIds(repo.dbPath)).sort()).toEqual(
          dropEmbeddings ? [] : seeded,
        );
        expect((await loadMeta(storagePath))?.graphCompaction?.incrementalWrites).toBe(0);
      } finally {
        await adapter.closeLbug();
        await repo.cleanup();
      }
    },
    120_000,
  );

  it('does not advance the compact baseline when preserving old vectors fails', async () => {
    using _connection = useNativeConnection();
    const repo = await setupMiniRepo('gitnexus-hybrid-cache-failure-');
    const { storagePath } = getStoragePaths(repo.dbPath);
    try {
      await runFullAnalysis(repo.dbPath, options, callbacks);
      const before = await loadMeta(storagePath);
      assert(before?.graphCompaction);
      const due = {
        ...before,
        graphCompaction: { ...before.graphCompaction, incrementalWrites: MAX_INCREMENTAL_WRITES },
      };
      await saveMeta(storagePath, due);
      vi.spyOn(adapter, 'loadCachedEmbeddings').mockRejectedValueOnce(
        new Error('injected cache read failure'),
      );
      const deleteNodes = vi.spyOn(adapter, 'deleteNodesForFiles');
      const copy = vi.spyOn(adapter, 'loadGraphToLbug');
      await expect(runFullAnalysis(repo.dbPath, options, callbacks)).rejects.toThrow(
        'injected cache read failure',
      );
      expect(deleteNodes).not.toHaveBeenCalled();
      expect(copy).not.toHaveBeenCalled();
      expect(await loadMeta(storagePath)).toEqual(due);
    } finally {
      await adapter.closeLbug();
      await repo.cleanup();
    }
  }, 120_000);
});

async function touchHandler(repoPath: string): Promise<void> {
  initGitRepo(repoPath);
  await appendFile(path.join(repoPath, 'src/handler.ts'), '\n// integrity probe\n');
  commitAll(repoPath, 'touch handler');
}

describe('incremental graph identity before publication', () => {
  it.each([false, true])(
    'does not advance the compaction receipt after a final checkpoint failure (force=%s)',
    async (force) => {
      using _connection = useNativeConnection();
      const repo = await setupMiniRepo('gitnexus-hybrid-final-checkpoint-');
      const { storagePath } = getStoragePaths(repo.dbPath);
      try {
        await runFullAnalysis(repo.dbPath, options, callbacks);
        const before = await loadMeta(storagePath);
        assert(before?.graphCompaction);
        const receipt = { ...before.graphCompaction, incrementalWrites: MAX_INCREMENTAL_WRITES };
        await saveMeta(storagePath, { ...before, graphCompaction: receipt });
        vi.spyOn(checkpoints, 'startWalCheckpointDriver').mockReturnValue({ stop: async () => {} });
        const build = fts.buildSearchIndexesOrDegrade;
        vi.spyOn(fts, 'buildSearchIndexesOrDegrade').mockImplementation(async (...args) => {
          const result = await build(...args);
          vi.spyOn(adapter, 'tryFlushWAL').mockResolvedValue(false);
          return result;
        });
        await expect(
          runFullAnalysis(repo.dbPath, { ...options, force }, callbacks),
        ).rejects.toThrow('final checkpoint could not be verified');
        expect((await loadMeta(storagePath))?.graphCompaction).toEqual(receipt);
        expect((await loadMeta(storagePath))?.indexedAt).toBe(before.indexedAt);
      } finally {
        vi.restoreAllMocks();
        await adapter.closeLbug();
        await repo.cleanup();
      }
    },
    120_000,
  );

  it('chooses a full write before selective mutation when manual checkpoints are disabled', async () => {
    using _connection = useNativeConnection();
    vi.stubEnv('GITNEXUS_ATOMIC_WINDOWS_SWAP', '0');
    const repo = await setupMiniRepo('gitnexus-test-checkpoint-opt-out-');
    const { storagePath } = getStoragePaths(repo.dbPath);
    try {
      await runFullAnalysis(repo.dbPath, options, callbacks);
      await touchHandler(repo.dbPath);
      vi.stubEnv('GITNEXUS_WAL_MANUAL_CHECKPOINT', '0');
      const deleteNodes = vi.spyOn(adapter, 'deleteNodesForFiles');
      const flush = vi.spyOn(adapter, 'tryFlushWAL');
      const logs: string[] = [];
      const result = await runFullAnalysis(repo.dbPath, options, {
        ...callbacks,
        onLog: (line) => logs.push(line),
      });
      expect(deleteNodes).not.toHaveBeenCalled();
      // The opt-out disables periodic/incremental checkpoints. Every full
      // build still certifies durability before recording its compact size.
      expect(flush).toHaveBeenCalledTimes(1);
      await expect(flush.mock.results[0].value).resolves.toBe(true);
      expect(result.incrementalStats).toBeUndefined();
      expect(logs).toContain(
        'Manual WAL checkpoints are disabled; switching to a full DB write before mutation.',
      );
      expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
    } finally {
      await adapter.closeLbug();
      await repo.cleanup();
    }
  }, 120_000);

  it('retries a transient checkpoint I/O failure at the final publication gate', async () => {
    using _connection = useNativeConnection();
    const repo = await setupMiniRepo('gitnexus-test-final-checkpoint-retry-');
    const { storagePath } = getStoragePaths(repo.dbPath);
    try {
      await runFullAnalysis(repo.dbPath, options, callbacks);
      await touchHandler(repo.dbPath);
      // Isolate the final gate from the periodic driver's independent cadence.
      vi.spyOn(checkpoints, 'startWalCheckpointDriver').mockReturnValue({ stop: async () => {} });
      const flush = adapter.tryFlushWAL;
      const build = fts.buildSearchIndexesOrDegrade;
      let attempts = 0;
      vi.spyOn(fts, 'buildSearchIndexesOrDegrade').mockImplementation(async (...args) => {
        const result = await build(...args);
        vi.spyOn(adapter, 'tryFlushWAL').mockImplementation(async () => {
          if (++attempts === 1) {
            throw new Error(
              'Runtime exception: IO exception: Error renaming file db.wal to db.wal.checkpoint',
            );
          }
          return flush();
        });
        return result;
      });
      const result = await runFullAnalysis(repo.dbPath, options, callbacks);
      expect(attempts).toBe(2);
      expect(result.incrementalStats?.writeMode).toBe('incremental');
      expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
    } finally {
      await adapter.closeLbug();
      await repo.cleanup();
    }
  }, 120_000);
  it('matches native CSV normalization for nullable, absent-range and Unicode identity fields', async () => {
    using _connection = useNativeConnection();
    const repo = await setupMiniRepo('gitnexus-test-identity-parity-');
    const { storagePath, lbugPath } = getStoragePaths(repo.dbPath);
    const graph = createKnowledgeGraph();
    graph.addNode({
      id: 'File:src/Å.ts',
      label: 'File',
      properties: { name: 'Å.ts', filePath: 'src/Å.ts' },
    });
    graph.addNode({
      id: 'Route:/王',
      label: 'Route',
      properties: { name: '/王', filePath: 'src/Å.ts' },
    });
    graph.addNode({
      id: 'Tool:王',
      label: 'Tool',
      properties: { name: '王', filePath: 'src/Å.ts' },
    });
    graph.addNode({
      id: 'Destination:topic',
      label: 'Destination',
      properties: { name: 'topic', filePath: '' },
    });
    graph.addNode({
      // IDs must be valid before CSV encoding; malformed-ID rejection has its
      // own real persistence coverage in embedding-identity-integrity.test.ts.
      id: 'Function:src/Å.ts:王',
      label: 'Function',
      properties: { name: `王\r\n${String.fromCharCode(0xd800)}`, filePath: 'src/Å.ts' },
    });
    try {
      await adapter.initLbug(lbugPath, { skipFts: true });
      await adapter.loadGraphToLbug(
        graph,
        repo.dbPath,
        storagePath,
        undefined,
        undefined,
        undefined,
        'none',
      );
      await adapter.tryFlushWAL();
      await expect(
        reconcileGraphNodeIdentities(graph, adapter.forEachQueryRow, 'native CSV parity'),
      ).resolves.toMatchObject({ nodes: 5 });
    } finally {
      await adapter.closeLbug();
      await repo.cleanup();
    }
  });

  it.each([
    { phase: 'after-copy', atomicIncremental: false },
    { phase: 'after-fts', atomicIncremental: false },
    { phase: 'after-fts', atomicIncremental: true },
    { phase: 'after-fts-finalization', atomicIncremental: false },
    { phase: 'checkpoint-false', atomicIncremental: false },
    { phase: 'checkpoint-throw', atomicIncremental: true },
  ])(
    'refuses freshness after $phase failure (atomic=$atomicIncremental)',
    async ({ phase, atomicIncremental }) => {
      using _connection = useNativeConnection();
      // Windows uses in-place writes even when a caller requests staging.
      const expectsStaging = atomicIncremental && process.platform !== 'win32';
      const repo = await setupMiniRepo('gitnexus-test-write-integrity-');
      const { storagePath, lbugPath } = getStoragePaths(repo.dbPath);
      try {
        const healthy = await runFullAnalysis(repo.dbPath, options, callbacks);
        const before = await loadMeta(storagePath);
        const registeredBefore = (await readRegistry()).find((entry) => entry.path === repo.dbPath);
        const logs: string[] = [];
        const victim = [...healthy.pipelineResult.graph.iterNodes()].find(
          (node) => node.label === 'Function' && node.properties.filePath === 'src/validator.ts',
        );
        expect(victim?.id).toBeTruthy();

        await touchHandler(repo.dbPath);
        const damage = async () => {
          await adapter.executePrepared('MATCH (n:Function {id: $id}) DETACH DELETE n', {
            id: victim.id,
          });
        };
        if (phase === 'after-copy') {
          const load = adapter.loadGraphToLbug;
          vi.spyOn(adapter, 'loadGraphToLbug').mockImplementation(async (...args) => {
            const result = await load(...args);
            await damage();
            return result;
          });
        } else {
          const build = fts.buildSearchIndexesOrDegrade;
          vi.spyOn(fts, 'buildSearchIndexesOrDegrade').mockImplementation(async (...args) => {
            const result = await build(...args);
            if (phase === 'checkpoint-false') {
              vi.spyOn(adapter, 'tryFlushWAL').mockResolvedValue(false);
            } else if (phase === 'checkpoint-throw') {
              vi.spyOn(adapter, 'tryFlushWAL').mockRejectedValue(
                new Error('injected final checkpoint failure'),
              );
            } else {
              await damage();
              if (phase === 'after-fts-finalization') {
                vi.spyOn(analyzerIdentity, 'finalizeAnalyzerRunnerIdentity').mockImplementation(
                  () => {
                    throw new Error('injected analyzer finalization failure');
                  },
                );
              }
            }
            return result;
          });
        }

        await expect(
          runFullAnalysis(
            repo.dbPath,
            { ...options, atomicIncremental },
            {
              ...callbacks,
              onLog: (line) => logs.push(line),
            },
          ),
        ).rejects.toThrow(
          phase.startsWith('checkpoint')
            ? /checkpoint/i
            : phase === 'after-fts-finalization'
              ? /injected analyzer finalization failure/
              : /graph.*reconciliation/i,
        );
        const after = await loadMeta(storagePath);
        expect(after?.lastCommit).toBe(before?.lastCommit);
        expect(after?.indexedAt).toBe(before?.indexedAt);
        expect(after?.graphCompaction).toEqual(before?.graphCompaction);
        expect(logs.filter((line) => line.includes('atomic-incremental'))).toEqual(
          expectsStaging ? [expect.stringContaining('staged')] : [],
        );
        expect(Boolean(after?.incrementalInProgress)).toBe(!expectsStaging);
        const registeredAfter = (await readRegistry()).find((entry) => entry.path === repo.dbPath);
        expect(registeredAfter?.indexedAt).toBe(registeredBefore?.indexedAt);
        expect(registeredAfter?.lastCommit).toBe(registeredBefore?.lastCommit);
        vi.restoreAllMocks();
        if (expectsStaging) {
          await adapter.initLbug(lbugPath);
          const retained = await adapter.executePrepared(
            'MATCH (n:Function {id: $id}) RETURN n.id AS id',
            {
              id: victim.id,
            },
          );
          expect(retained).toEqual([{ id: victim.id }]);
          await adapter.closeLbug();
        } else {
          expect(after?.incrementalInProgress).toMatchObject({
            phase: 'graph-reconciliation',
            checkpointSucceeded: false,
          });
          await expect(
            runFullAnalysis(repo.dbPath, { ...options, repairFts: true }, callbacks),
          ).rejects.toThrow(/mid-incremental-recovery/);
          expect((await loadMeta(storagePath))?.incrementalInProgress?.phase).toBe(
            'graph-reconciliation',
          );
          // The dirty marker drives recovery without a manual --force, and a
          // no-op rerun after recovery must stop rebuilding.
          const recovered = await runFullAnalysis(repo.dbPath, options, callbacks);
          expect(recovered.incrementalStats).toBeUndefined();
          expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
          await adapter.initLbug(lbugPath);
          await expect(
            reconcileGraphNodeIdentities(
              recovered.pipelineResult.graph,
              adapter.forEachQueryRow,
              'recovered/reopened',
            ),
          ).resolves.toMatchObject({ nodes: expect.any(Number) });
          await adapter.closeLbug();
          expect((await runFullAnalysis(repo.dbPath, options, callbacks)).alreadyUpToDate).toBe(
            true,
          );
        }
      } finally {
        await adapter.closeLbug();
        await repo.cleanup();
      }
    },
    // Windows takes the in-place recovery path for every row: five analysis
    // calls including repair refusal, full recovery, and the final no-op.
    // Allow slow native checkpoints to finish before the test runner times out.
    process.platform === 'win32' ? 240_000 : 120_000,
  );
});
