/**
 * Integration test for the #2 atomic full-rebuild swap.
 *
 * A full rebuild builds the fresh index at a per-run `<lbugPath>.staging.<uuid>`
 * (#2658) and swaps it over the live index in one atomic rename (POSIX). Two
 * invariants:
 *  - success publishes a single valid `lbug` with no staging temp left behind,
 *    and a repeat rebuild replaces the inode (proving the swap, not an in-place
 *    edit); and
 *  - a failure BEFORE the swap leaves the previous index byte-for-byte intact
 *    (the crash-safety win — the live index is never wiped mid-rebuild).
 *
 * POSIX only: on Windows the build stays in place (buildPath === lbugPath), so
 * these swap invariants do not apply — see run-analyze's platform guard.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, execSync, spawnSync } from 'child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type LbugAdapter = typeof import('../../src/core/lbug/lbug-adapter.js');
type RepoManager = typeof import('../../src/storage/repo-manager.js');
type FsAtomic = typeof import('../../src/storage/fs-atomic.js');
type EscalationGate = typeof import('../../src/core/incremental/escalation-gate.js');
type CheckpointDriver = typeof import('../../src/core/lbug/wal-checkpoint-driver.js');
const ctx = vi.hoisted(() => ({
  loadMock: vi.fn(),
  realLoad: null as LbugAdapter['loadGraphToLbug'] | null,
  deleteMock: vi.fn(),
  realDelete: null as LbugAdapter['deleteNodesForFiles'] | null,
  closeMock: vi.fn(),
  realClose: null as LbugAdapter['closeLbug'] | null,
  closeBeforeExitMock: vi.fn(),
  realCloseBeforeExit: null as LbugAdapter['closeLbugBeforeExit'] | null,
  saveMetaMock: vi.fn(),
  realSaveMeta: null as RepoManager['saveMeta'] | null,
  renameMock: vi.fn(),
  realRename: null as FsAtomic['retryRename'] | null,
  escalateMock: vi.fn(),
  realEscalate: null as EscalationGate['shouldEscalateIncrementalWrite'] | null,
  finalCheckpointMock: vi.fn(),
  realFinalCheckpoint: null as CheckpointDriver['runCheckpointWithRetry'] | null,
}));
vi.mock('../../src/core/lbug/wal-checkpoint-driver.js', async (importOriginal) => {
  const actual = await importOriginal<CheckpointDriver>();
  ctx.realFinalCheckpoint = actual.runCheckpointWithRetry;
  ctx.finalCheckpointMock.mockImplementation(actual.runCheckpointWithRetry);
  return { ...actual, runCheckpointWithRetry: ctx.finalCheckpointMock };
});
// Delegating mocks keep real graph, metadata, and registry writes while
// allowing failures at the write and publication boundaries.
vi.mock('../../src/core/lbug/lbug-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<LbugAdapter>();
  ctx.realLoad = actual.loadGraphToLbug;
  ctx.realDelete = actual.deleteNodesForFiles;
  ctx.realClose = actual.closeLbug;
  ctx.realCloseBeforeExit = actual.closeLbugBeforeExit;
  ctx.loadMock.mockImplementation(actual.loadGraphToLbug);
  ctx.deleteMock.mockImplementation(actual.deleteNodesForFiles);
  ctx.closeMock.mockImplementation(actual.closeLbug);
  ctx.closeBeforeExitMock.mockImplementation(actual.closeLbugBeforeExit);
  return {
    ...actual,
    loadGraphToLbug: ctx.loadMock,
    deleteNodesForFiles: ctx.deleteMock,
    closeLbug: ctx.closeMock,
    closeLbugBeforeExit: ctx.closeBeforeExitMock,
  };
});
vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => {
  const actual = await importOriginal<RepoManager>();
  ctx.realSaveMeta = actual.saveMeta;
  ctx.saveMetaMock.mockImplementation(actual.saveMeta);
  return { ...actual, saveMeta: ctx.saveMetaMock };
});
vi.mock('../../src/storage/fs-atomic.js', async (importOriginal) => {
  const actual = await importOriginal<FsAtomic>();
  ctx.realRename = actual.retryRename;
  ctx.renameMock.mockImplementation(actual.retryRename);
  return { ...actual, retryRename: ctx.renameMock };
});
// Delegating, so a test can force the #2409 escalation valve on a two-file repo
// (the real predicate needs at least 50 files).
vi.mock('../../src/core/incremental/escalation-gate.js', async (importOriginal) => {
  const actual = await importOriginal<EscalationGate>();
  ctx.realEscalate = actual.shouldEscalateIncrementalWrite;
  ctx.escalateMock.mockImplementation(actual.shouldEscalateIncrementalWrite);
  return { ...actual, shouldEscalateIncrementalWrite: ctx.escalateMock };
});

import {
  analyzeFailureMayHaveMutatedLiveIndex,
  runFullAnalysis,
} from '../../src/core/run-analyze.js';
import { getStoragePaths, loadMeta, readRegistry } from '../../src/storage/repo-manager.js';
import { executeQuery, withLbugDb } from '../../src/core/lbug/lbug-adapter.js';
import {
  initLbug as poolInit,
  executeQuery as poolQuery,
  closeLbug as poolClose,
} from '../../src/core/lbug/pool-adapter.js';
import { runWorkerAnalysis } from '../../src/server/analyze-worker-core.js';
import { MAX_INCREMENTAL_WRITES } from '../../src/core/incremental/compaction-policy.js';
import type { WorkerMessage } from '../../src/core/analyze-worker-protocol.js';
import { createTempDir, supportsHardLinks } from '../helpers/test-db.js';
import {
  readEmbeddingNodeIds,
  seedEmbeddingsForFiles,
  stampEmbeddingCount,
} from '../helpers/embedding-seed.js';

const isWin = process.platform === 'win32';

const identity = async (p: string): Promise<string> => {
  const s = await fs.stat(p);
  return `${s.ino}:${s.mtimeMs}:${s.size}`;
};
const lingeringTemp = async (lbugPath: string): Promise<string[]> => {
  const base = path.basename(lbugPath);
  const entries = await fs.readdir(path.dirname(lbugPath));
  // Staging temps are the legacy fixed `${base}.new*` and the current per-run
  // `${base}.staging.<uuid>*` (#2658). Match both so this leftover-temp guard
  // still catches a failed swap under the new naming.
  return entries.filter((e) => e.startsWith(`${base}.new`) || e.startsWith(`${base}.staging.`));
};

describe.skipIf(isWin)('atomic full-rebuild swap (#2)', () => {
  let tmpHome: Awaited<ReturnType<typeof createTempDir>>;
  let savedHome: string | undefined;

  beforeEach(async () => {
    tmpHome = await createTempDir('gn-atomic-swap-home-');
    savedHome = process.env.GITNEXUS_HOME;
    process.env.GITNEXUS_HOME = tmpHome.dbPath;
    ctx.loadMock.mockReset();
    ctx.loadMock.mockImplementation((...a: Parameters<LbugAdapter['loadGraphToLbug']>) =>
      ctx.realLoad!(...a),
    );
    ctx.deleteMock.mockReset();
    ctx.deleteMock.mockImplementation((...a: Parameters<LbugAdapter['deleteNodesForFiles']>) =>
      ctx.realDelete!(...a),
    );
    ctx.closeMock.mockReset();
    ctx.closeMock.mockImplementation(() => ctx.realClose!());
    ctx.closeBeforeExitMock.mockReset();
    ctx.closeBeforeExitMock.mockImplementation(() => ctx.realCloseBeforeExit!());
    ctx.saveMetaMock.mockReset();
    ctx.saveMetaMock.mockImplementation((...a: Parameters<RepoManager['saveMeta']>) =>
      ctx.realSaveMeta!(...a),
    );
    ctx.renameMock.mockReset();
    ctx.renameMock.mockImplementation((...a: Parameters<FsAtomic['retryRename']>) =>
      ctx.realRename!(...a),
    );
    ctx.escalateMock.mockReset();
    ctx.escalateMock.mockImplementation(
      (...a: Parameters<EscalationGate['shouldEscalateIncrementalWrite']>) =>
        ctx.realEscalate!(...a),
    );
    ctx.finalCheckpointMock.mockReset();
    ctx.finalCheckpointMock.mockImplementation(
      (...args: Parameters<CheckpointDriver['runCheckpointWithRetry']>) =>
        ctx.realFinalCheckpoint!(...args),
    );
  });

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.GITNEXUS_HOME;
    else process.env.GITNEXUS_HOME = savedHome;
    await tmpHome.cleanup();
  });

  const makeRepo = async () => {
    const tmp = await createTempDir('gn-atomic-swap-repo-');
    const repo = tmp.dbPath;
    execSync('git init', { cwd: repo, stdio: 'pipe' });
    await fs.writeFile(
      path.join(repo, 'a.ts'),
      'export function greet(n: string) { return `hi ${n}`; }\nexport function caller() { return greet("x"); }\n',
    );
    execSync('git add -A && git -c user.name=t -c user.email=t@t commit -m init', {
      cwd: repo,
      stdio: 'pipe',
    });
    return { repo, cleanup: tmp.cleanup };
  };

  it.each([
    'pdg',
    'forced pdg',
    'embeddings',
    'compaction',
    'large edit',
    'parser invalidation rebuild',
    'manual checkpoints disabled',
    'dropping legacy embeddings',
    'bypassing the parse cache',
  ])(
    'keeps the published graph readable when %s stops at staged COPY',
    async (mode) => {
      const { repo, cleanup } = await makeRepo();
      try {
        const options = { skipAgentsMd: true, skipSkills: true };
        const callbacks = { onProgress: () => {} };
        await runFullAnalysis(repo, options, callbacks);
        const { lbugPath, storagePath } = getStoragePaths(repo);
        if (mode === 'dropping legacy embeddings') {
          const seeded = await seedEmbeddingsForFiles(repo, ['a.ts'], 2);
          expect(seeded.get('a.ts')).toHaveLength(2);
          await stampEmbeddingCount(storagePath, 2);
        }
        const meta = await loadMeta(storagePath);
        if (!meta?.graphCompaction) throw new Error('Missing published graph baseline');
        if (mode === 'compaction') {
          if (!ctx.realSaveMeta) throw new Error('Missing metadata writer');
          meta.graphCompaction.incrementalWrites = MAX_INCREMENTAL_WRITES;
          await ctx.realSaveMeta(storagePath, meta);
        }
        if (mode === 'parser invalidation rebuild') {
          if (!ctx.realSaveMeta) throw new Error('Missing metadata writer');
          delete meta.parseCacheIdentity;
          await ctx.realSaveMeta(storagePath, meta);
        }
        const prior = await fs.readFile(lbugPath);
        const extra =
          mode === 'large edit'
            ? Array.from(
                { length: 1050 },
                (_, i) => `export function added${i}() { return replacement(); }\n`,
              ).join('')
            : '';
        await fs.writeFile(
          path.join(repo, 'a.ts'),
          'export function replacement() { return 3; }\n' + extra,
        );
        execSync('git -c user.name=t -c user.email=t@t commit -am replacement', {
          cwd: repo,
          stdio: 'pipe',
        });
        const injected = new Error('interrupted staged COPY');
        ctx.deleteMock.mockClear();
        ctx.loadMock.mockImplementationOnce(async () => {
          expect(await lingeringTemp(lbugPath)).not.toHaveLength(0);
          expect(await loadMeta(storagePath)).toEqual(meta);
          expect((await fs.readFile(lbugPath)).equals(prior)).toBe(true);
          throw injected;
        });
        const flags = {
          ...(mode === 'pdg' || mode === 'forced pdg'
            ? { force: mode === 'forced pdg', pdg: true }
            : {}),
          ...(mode === 'embeddings' && { force: true, embeddings: true }),
          ...(mode === 'dropping legacy embeddings' && { dropEmbeddings: true }),
          ...(mode === 'bypassing the parse cache' && { useParseCache: false }),
        };
        if (mode === 'manual checkpoints disabled')
          vi.stubEnv('GITNEXUS_WAL_MANUAL_CHECKPOINT', '0');
        await expect(runFullAnalysis(repo, { ...options, ...flags }, callbacks)).rejects.toBe(
          injected,
        );
        expect(ctx.deleteMock).not.toHaveBeenCalled();
        expect(await lingeringTemp(lbugPath)).toEqual([]);
        expect(await loadMeta(storagePath)).toEqual(meta);
        const rows = await withLbugDb(
          lbugPath,
          () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
          { readOnly: true, skipFts: true },
          (await readRegistry())[0],
        );
        expect(rows.map((row) => row.n).sort()).toEqual(['caller', 'greet']);
        if (mode === 'dropping legacy embeddings') {
          await ctx.realClose?.();
          expect(await readEmbeddingNodeIds(repo)).toHaveLength(2);
          await runFullAnalysis(repo, { ...options, ...flags }, callbacks);
          expect(await readEmbeddingNodeIds(repo)).toEqual([]);
        }
        if (mode === 'parser invalidation rebuild') {
          await ctx.realClose?.();
          const retry = await runFullAnalysis(repo, options, callbacks);
          expect(retry.rebuildReasons).toContain('parser-identity');
          expect((await loadMeta(storagePath))?.parseCacheIdentity).toBeDefined();
        }
        if (mode === 'manual checkpoints disabled') {
          await ctx.realClose?.();
          await runFullAnalysis(repo, options, callbacks);
          expect(ctx.deleteMock).not.toHaveBeenCalled();
          const next = await withLbugDb(
            lbugPath,
            () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
            { readOnly: true, skipFts: true },
            (await readRegistry())[0],
          );
          expect(next.map((row) => row.n)).toEqual(['replacement']);
          expect(await lingeringTemp(lbugPath)).toEqual([]);
        }
      } finally {
        if (mode === 'manual checkpoints disabled') vi.unstubAllEnvs();
        await ctx.realClose?.();
        await cleanup();
      }
    },
    180_000,
  );

  it('publishes one lbug with no temp leak; a repeat rebuild swaps the inode', async () => {
    const { repo, cleanup } = await makeRepo();
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} });
      const { lbugPath } = getStoragePaths(repo);
      await expect(fs.stat(lbugPath)).resolves.toBeTruthy();
      expect(await lingeringTemp(lbugPath)).toEqual([]);
      const first = await identity(lbugPath);

      await runFullAnalysis(repo, { force: true }, { onProgress: () => {} });
      expect(await lingeringTemp(lbugPath)).toEqual([]);
      // The atomic rename replaced the file — a new inode, not an in-place edit.
      expect(await identity(lbugPath)).not.toBe(first);
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('leaves the previous index intact when a rebuild fails before the swap', async () => {
    const { repo, cleanup } = await makeRepo();
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} }); // v1
      const { lbugPath, storagePath } = getStoragePaths(repo);
      const before = await identity(lbugPath);
      const receipt = await loadMeta(storagePath);
      expect(receipt?.incrementalInProgress).toBeUndefined();

      ctx.saveMetaMock.mockClear();
      ctx.loadMock.mockRejectedValueOnce(new Error('injected mid-rebuild failure'));
      await expect(
        runFullAnalysis(repo, { force: true }, { onProgress: () => {} }),
      ).rejects.toThrow('injected mid-rebuild failure');

      // The build failed in the temp; the swap (skipped on failure) never
      // published it, so the live index is byte-for-byte untouched.
      expect(await identity(lbugPath)).toBe(before);
      expect(ctx.saveMetaMock).not.toHaveBeenCalled();
      expect(await loadMeta(storagePath)).toEqual(receipt);
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('preserves a pre-existing quarantine before opening the embedding cache (#3591)', async () => {
    const { repo, cleanup } = await makeRepo();
    try {
      await runFullAnalysis(repo, { skipFts: true }, { onProgress: () => {} });
      const { lbugPath, storagePath } = getStoragePaths(repo);
      const seeded = await seedEmbeddingsForFiles(repo, ['a.ts'], 2);
      const nodeIds = seeded.get('a.ts')!;
      expect(nodeIds).toHaveLength(2);
      await stampEmbeddingCount(storagePath, nodeIds.length);
      const oldGraph = await fs.readFile(lbugPath);
      const oldMeta = await loadMeta(storagePath);
      const quarantine = `${lbugPath}.wal.missing-shadow.1234-abcd`;
      const evidence = Buffer.from('controlled quarantine: retain for recovery');
      await fs.writeFile(quarantine, evidence);
      // Stop the unfixed implementation before it reaches embedding generation.
      // The preservation guard must reject earlier, before any graph write.
      ctx.loadMock.mockRejectedValueOnce(new Error('injected later rebuild failure'));
      await expect(
        runFullAnalysis(repo, { force: true, skipFts: true }, { onProgress: () => {} }),
      ).rejects.toThrow(/consolidat|recovery files/i);
      expect(await fs.readFile(quarantine)).toEqual(evidence);
      expect(await fs.readFile(lbugPath)).toEqual(oldGraph);
      expect(await loadMeta(storagePath)).toEqual(oldMeta);
      const coldIds = execFileSync(
        process.execPath,
        [
          '-e',
          `
          const { Database, Connection } = require('@ladybugdb/core');
          (async () => {
            const db = new Database(process.argv[1], 256 * 1024 * 1024, false, true, 1024 ** 3);
            const conn = new Connection(db);
            const result = await conn.query('MATCH (e:CodeEmbedding) RETURN e.nodeId AS id');
            console.log(JSON.stringify((await result.getAll()).map(row => row.id).sort()));
            await conn.close(); await db.close();
          })().catch(error => { console.error(error); process.exitCode = 1; });
        `,
          lbugPath,
        ],
        { encoding: 'utf8', timeout: 30_000 },
      );
      expect(JSON.parse(coldIds)).toEqual(nodeIds.sort());
    } finally {
      await cleanup();
    }
  }, 180_000);

  it.each([
    { mode: 'wal', failure: 'publication' },
    { mode: 'checkpoint', failure: 'publication' },
    { mode: 'wal', failure: 'checkpoint' },
    { mode: 'checkpoint', failure: 'checkpoint' },
  ])(
    'preserves live $mode recovery data across a failed $failure and retry (#3591)',
    async ({ mode, failure }) => {
      const { repo, cleanup } = await makeRepo();
      const readerId = `live-recovery-${mode}`;
      try {
        await runFullAnalysis(repo, { skipFts: true }, { onProgress: () => {} });
        const { lbugPath, storagePath } = getStoragePaths(repo);
        const metadata = await loadMeta(storagePath);
        execFileSync(
          process.execPath,
          [
            fileURLToPath(new URL('../helpers/publication-live-wal.mjs', import.meta.url)),
            lbugPath,
            mode,
          ],
          { timeout: 30_000 },
        );
        await fs.writeFile(
          path.join(repo, 'a.ts'),
          'export function replacement() { return 2; }\n',
        );
        if (failure === 'publication') {
          ctx.renameMock.mockRejectedValueOnce(
            new Error('injected live recovery boundary failure'),
          );
        } else {
          let injected = false;
          ctx.finalCheckpointMock.mockImplementation(
            (options: Parameters<CheckpointDriver['runCheckpointWithRetry']>[0]) => {
              if (!options?.checkpointFn && !injected) {
                injected = true;
                return Promise.reject(new Error('injected live recovery boundary failure'));
              }
              return ctx.realFinalCheckpoint!(options);
            },
          );
        }
        await expect(
          runFullAnalysis(repo, { force: true, skipFts: true }, { onProgress: () => {} }),
        ).rejects.toThrow('injected live recovery boundary failure');
        expect((await loadMeta(storagePath))?.indexedAt).toBe(metadata?.indexedAt);
        // Observe the writer's receipt before a pool reader can repair anything.
        const residual = (await fs.readdir(path.dirname(lbugPath))).filter((name) =>
          /^lbug\.(wal|shadow|checkpoint)/.test(name),
        );
        expect(residual).toEqual([]);
        expect(await lingeringTemp(lbugPath)).toEqual([]);
        const coldNames = execFileSync(
          process.execPath,
          [
            '-e',
            `
          const { Database, Connection } = require('@ladybugdb/core');
          (async () => {
            const db = new Database(process.argv[1], 256 * 1024 * 1024, false, true, 1024 ** 3);
            const conn = new Connection(db);
            const result = await conn.query('MATCH (f:Function) RETURN f.name AS name');
            console.log(JSON.stringify((await result.getAll()).map(row => row.name).sort()));
            await conn.close(); await db.close();
          })().catch(error => { console.error(error); process.exitCode = 1; });
        `,
            lbugPath,
          ],
          { encoding: 'utf8', cwd: process.cwd(), timeout: 30_000 },
        );
        expect(JSON.parse(coldNames)).toEqual(['caller', 'greet', 'walOnly']);
        await poolInit(readerId, lbugPath);
        const rows = await poolQuery(
          readerId,
          'MATCH (f:Function) RETURN f.name AS name ORDER BY name',
        );
        expect(rows.map((row) => row.name)).toEqual(['caller', 'greet', 'walOnly']);
        await poolClose(readerId);
        await runFullAnalysis(repo, { force: true, skipFts: true }, { onProgress: () => {} });
        await poolInit(readerId, lbugPath);
        expect(await poolQuery(readerId, 'MATCH (f:Function) RETURN f.name AS name')).toEqual([
          { name: 'replacement' },
        ]);
      } finally {
        await poolClose(readerId);
        await cleanup();
      }
    },
    180_000,
  );

  it.each([
    { suffix: '.wal', skipNativeCloseOnExit: false },
    { suffix: '.shadow', skipNativeCloseOnExit: false },
    { suffix: '.wal.checkpoint', skipNativeCloseOnExit: false },
    { suffix: '.wal.checkpoint', skipNativeCloseOnExit: true },
    { suffix: '.wal.missing-shadow.1234-abcd', skipNativeCloseOnExit: false },
  ])(
    'refuses residual $suffix (skipNativeCloseOnExit=$skipNativeCloseOnExit) and preserves cold readers (#3591)',
    async ({ suffix, skipNativeCloseOnExit }) => {
      const { repo, cleanup } = await makeRepo();
      const readerId = `publication-residual-${suffix}`;
      try {
        await runFullAnalysis(repo, {}, { onProgress: () => {} });
        const { lbugPath, storagePath } = getStoragePaths(repo);
        const oldGraph = await fs.readFile(lbugPath);
        const oldMeta = await loadMeta(storagePath);
        await fs.writeFile(
          path.join(repo, 'a.ts'),
          'export function replacement() { return 42; }\n',
        );
        execSync('git -c user.name=t -c user.email=t@t commit -am replacement', {
          cwd: repo,
          stdio: 'pipe',
        });

        // Controlled publication-boundary fault: real indexing, checkpoint and
        // close run first. A residual recovery file must never accompany a
        // published main file, irrespective of the earlier checkpoint receipt.
        ctx.loadMock.mockClear();
        const closeMock = skipNativeCloseOnExit ? ctx.closeBeforeExitMock : ctx.closeMock;
        const realClose = skipNativeCloseOnExit ? ctx.realCloseBeforeExit! : ctx.realClose!;
        closeMock.mockImplementation(async () => {
          await realClose();
          if (ctx.loadMock.mock.calls.length === 0) return;
          const stage = (await fs.readdir(path.dirname(lbugPath))).find(
            (entry) =>
              entry.startsWith('lbug.staging.') &&
              !entry.includes('.wal') &&
              !entry.endsWith('.shadow'),
          );
          expect(stage).toBeDefined();
          await fs.writeFile(
            path.join(path.dirname(lbugPath), `${stage}${suffix}`),
            'injected residual',
          );
        });
        await expect(
          runFullAnalysis(repo, { force: true, skipNativeCloseOnExit }, { onProgress: () => {} }),
        ).rejects.toThrow(/publish|consolidat|sidecar/i);
        // This harness stays alive to inspect/retry. Reclaim the stage handle
        // that the CLI's process exit would release before opening any reader.
        if (skipNativeCloseOnExit) await ctx.realClose!();
        expect((await fs.readFile(lbugPath)).equals(oldGraph)).toBe(true);
        expect(await loadMeta(storagePath)).toMatchObject({
          lastCommit: oldMeta!.lastCommit,
          indexedAt: oldMeta!.indexedAt,
        });
        await poolInit(readerId, lbugPath);
        const rows = await poolQuery(readerId, 'MATCH (f:Function) RETURN f.name AS name');
        expect(rows.map((row) => (row as { name: string }).name).sort()).toEqual([
          'caller',
          'greet',
        ]);
        await poolClose(readerId);
        // A new native process has no pool cache or retained reader handle.
        const coldNames = execFileSync(
          process.execPath,
          [
            '-e',
            `
          const { Database, Connection } = require('@ladybugdb/core');
          (async () => {
            const db = new Database(process.argv[1], 256 * 1024 * 1024, false, true, 1024 ** 3);
            const conn = new Connection(db);
            const result = await conn.query('MATCH (f:Function) RETURN f.name AS name');
            console.log(JSON.stringify((await result.getAll()).map(row => row.name).sort()));
            await conn.close(); await db.close();
          })().catch(error => { console.error(error); process.exitCode = 1; });
        `,
            lbugPath,
          ],
          { encoding: 'utf8', timeout: 30_000 },
        );
        expect(JSON.parse(coldNames)).toEqual(['caller', 'greet']);

        // A failed stage must not make recovery a permanent failure loop.
        closeMock.mockImplementation(realClose);
        await runFullAnalysis(repo, { force: true }, { onProgress: () => {} });
        await poolInit(readerId, lbugPath);
        const recovered = await poolQuery(readerId, 'MATCH (f:Function) RETURN f.name AS name');
        expect(recovered.map((row) => (row as { name: string }).name).sort()).toEqual([
          'replacement',
        ]);
      } finally {
        if (skipNativeCloseOnExit) await ctx.realClose!();
        await poolClose(readerId);
        await cleanup();
      }
    },
    180_000,
  );

  it.each(['rejected', 'unverified', 'manual-disabled-unverified'])(
    'keeps the published graph when the final full-rebuild checkpoint is %s (#3591)',
    async (outcome) => {
      const { repo, cleanup } = await makeRepo();
      try {
        await runFullAnalysis(repo, {}, { onProgress: () => {} });
        const { lbugPath, storagePath } = getStoragePaths(repo);
        const oldGraph = await fs.readFile(lbugPath);
        const oldMeta = await loadMeta(storagePath);
        if (outcome === 'manual-disabled-unverified')
          vi.stubEnv('GITNEXUS_WAL_MANUAL_CHECKPOINT', '0');
        if (outcome === 'rejected') {
          ctx.finalCheckpointMock.mockRejectedValueOnce(
            new Error('injected final checkpoint failure'),
          );
        } else {
          ctx.finalCheckpointMock.mockResolvedValueOnce({ attempts: 1, flushed: false });
        }
        await expect(
          runFullAnalysis(repo, { force: true }, { onProgress: () => {} }),
        ).rejects.toThrow(/checkpoint/i);
        expect((await fs.readFile(lbugPath)).equals(oldGraph)).toBe(true);
        const receipt = await loadMeta(storagePath);
        expect(receipt).toEqual(oldMeta);
        expect(receipt).toMatchObject({
          lastCommit: oldMeta!.lastCommit,
          indexedAt: oldMeta!.indexedAt,
        });
      } finally {
        vi.unstubAllEnvs();
        await cleanup();
      }
    },
    180_000,
  );

  it('requires a real final checkpoint even when periodic manual checkpoints are disabled (#3591)', async () => {
    const { repo, cleanup } = await makeRepo();
    try {
      vi.stubEnv('GITNEXUS_WAL_MANUAL_CHECKPOINT', '0');
      await runFullAnalysis(repo, { force: true }, { onProgress: () => {} });
      const finalCall = ctx.finalCheckpointMock.mock.calls.findIndex((args) => args.length === 0);
      expect(finalCall).toBeGreaterThanOrEqual(0);
      await expect(ctx.finalCheckpointMock.mock.results[finalCall].value).resolves.toMatchObject({
        flushed: true,
      });
      const { lbugPath } = getStoragePaths(repo);
      expect(
        (await fs.readdir(path.dirname(lbugPath))).some((name) =>
          /^lbug\.(wal|shadow|checkpoint)(\.|$)/.test(name),
        ),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await cleanup();
    }
  }, 180_000);

  it('recovers after a CLI process exits immediately before publication (#3591)', async () => {
    const { repo, cleanup } = await makeRepo();
    const readerId = 'interrupted-publication';
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} });
      const { lbugPath, storagePath } = getStoragePaths(repo);
      const oldGraph = await fs.readFile(lbugPath);
      const oldMeta = await loadMeta(storagePath);
      await fs.writeFile(path.join(repo, 'a.ts'), 'export function replacement() { return 42; }\n');
      execSync('git -c user.name=t -c user.email=t@t commit -am replacement', {
        cwd: repo,
        stdio: 'pipe',
      });
      const child = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL('../helpers/interrupted-publication-runner.mjs', import.meta.url)),
          repo,
        ],
        { encoding: 'utf8', timeout: 120_000 },
      );
      expect(child.error, child.stderr).toBeUndefined();
      expect(child.status, child.stderr).toBe(73);
      expect((await fs.readFile(lbugPath)).equals(oldGraph)).toBe(true);
      expect(await loadMeta(storagePath)).toMatchObject({
        indexedAt: oldMeta!.indexedAt,
        lastCommit: oldMeta!.lastCommit,
      });
      await poolInit(readerId, lbugPath);
      expect(
        (await poolQuery(readerId, 'MATCH (f:Function) RETURN f.name AS name'))
          .map((row) => row.name)
          .sort(),
      ).toEqual(['caller', 'greet']);
      await poolClose(readerId);
      await runFullAnalysis(repo, { force: true }, { onProgress: () => {} });
      expect(await lingeringTemp(lbugPath)).toEqual([]);
      await poolInit(readerId, lbugPath);
      expect(
        (await poolQuery(readerId, 'MATCH (f:Function) RETURN f.name AS name')).map(
          (row) => row.name,
        ),
      ).toEqual(['replacement']);
    } finally {
      await poolClose(readerId);
      await cleanup();
    }
  }, 180_000);

  // Commit a replacement graph, then force a rebuild whose staged load loses
  // every relationship, and assert the collapse guard rejects it unpublished.
  const expectCollapsedRebuildRejected = async (repo: string) => {
    const { lbugPath } = getStoragePaths(repo);
    const oldRegistry = await readRegistry();
    await fs.writeFile(
      path.join(repo, 'a.ts'),
      'export function replacement() { return "new graph"; }\n',
    );
    execSync('git -c user.name=t -c user.email=t@t commit -am replacement', {
      cwd: repo,
      stdio: 'pipe',
    });
    ctx.loadMock.mockImplementationOnce(
      async (...args: Parameters<LbugAdapter['loadGraphToLbug']>) => {
        const result = await ctx.realLoad!(...args);
        // Keep real nodes and a measurable DB, but lose every relationship
        // after the load so the actual collapse guard must reject it.
        await executeQuery('MATCH ()-[r:CodeRelation]->() DELETE r');
        return result;
      },
    );

    const failure = await runFullAnalysis(repo, { force: true }, { onProgress: () => {} }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({
      message: expect.stringMatching(/produced [1-9]\d* relationships but only 0/),
    });
    expect(failure).toMatchObject({
      message: expect.stringContaining('GITNEXUS_LBUG_BUFFER_POOL_SIZE'),
    });
    expect(analyzeFailureMayHaveMutatedLiveIndex(failure)).toBe(false);
    expect(await lingeringTemp(lbugPath)).toEqual([]);
    expect(await readRegistry()).toEqual(oldRegistry);
  };

  it('rejects a collapsed first-time staged graph before publication', async () => {
    const { repo, cleanup } = await makeRepo();
    const { lbugPath, storagePath } = getStoragePaths(repo);
    try {
      await expectCollapsedRebuildRejected(repo);
      await expect(fs.stat(lbugPath)).rejects.toMatchObject({ code: 'ENOENT' });
      // Storage setup may leave its empty metadata shell, but no analysis
      // commit or completed graph statistics may be published.
      const failedMeta = await loadMeta(storagePath);
      expect(failedMeta?.lastCommit).toBe('');
      expect(failedMeta?.stats).toBeUndefined();
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('rejects a collapsed rebuild and keeps the previous index readable', async () => {
    const { repo, cleanup } = await makeRepo();
    const repoId = 'atomic-collapse-existing';
    const { lbugPath, storagePath } = getStoragePaths(repo);
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} });
      const oldGraph = await fs.readFile(lbugPath);
      const oldMeta = await loadMeta(storagePath);

      await expectCollapsedRebuildRejected(repo);

      expect((await fs.readFile(lbugPath)).equals(oldGraph)).toBe(true);
      expect(await loadMeta(storagePath)).toMatchObject({
        lastCommit: oldMeta!.lastCommit,
        indexedAt: oldMeta!.indexedAt,
      });
      await poolInit(repoId, lbugPath);
      const names = (await poolQuery(repoId, 'MATCH (f:Function) RETURN f.name AS n')).flatMap(
        (row) => Object.values(row as Record<string, unknown>).map(String),
      );
      expect(names.sort()).toEqual(['caller', 'greet']);
      const edges = await poolQuery(repoId, 'MATCH ()-[r:CodeRelation]->() RETURN count(r) AS n');
      expect(Number((edges[0] as Record<string, unknown>).n)).toBeGreaterThan(0);
    } finally {
      await poolClose(repoId);
      await cleanup();
    }
  }, 180_000);

  it.each(
    (['full', 'incremental', 'compaction'] as const).flatMap((writeMode) =>
      (['close', 'swap', 'uncertain', 'renamed', 'metadata'] as const).map((failurePoint) => ({
        writeMode,
        failurePoint,
      })),
    ),
  )(
    'keeps registry freshness unchanged when $writeMode publication fails at $failurePoint',
    async ({ writeMode, failurePoint }) => {
      const { repo, cleanup } = await makeRepo();
      const repoId = `atomic-publication-${writeMode}-${failurePoint}`;
      try {
        // Keep the next write set to a.ts alone. Generated instructions
        // would otherwise appear as two new files on the second scan.
        await runFullAnalysis(
          repo,
          { skipAgentsMd: true, skipSkills: true },
          { onProgress: () => {} },
        );
        const { lbugPath, storagePath } = getStoragePaths(repo);
        const oldGraph = await fs.readFile(lbugPath);
        const oldMeta = await loadMeta(storagePath);
        if (!oldMeta) throw new Error('Expected a published index before injecting a failure');
        if (writeMode === 'compaction') {
          if (!oldMeta.graphCompaction) throw new Error('Missing published graph baseline');
          if (!ctx.realSaveMeta) throw new Error('Missing metadata writer');
          oldMeta.graphCompaction.incrementalWrites = MAX_INCREMENTAL_WRITES;
          await ctx.realSaveMeta(storagePath, oldMeta);
        }
        const oldRegistry = await readRegistry();
        expect(oldRegistry).toHaveLength(1);
        expect(oldRegistry[0]).toMatchObject({
          lastCommit: oldMeta.lastCommit,
          indexedAt: oldMeta.indexedAt,
        });

        await fs.writeFile(
          path.join(repo, 'a.ts'),
          'export function replacement() { return "new graph"; }\n',
        );
        execSync('git -c user.name=t -c user.email=t@t commit -am replacement', {
          cwd: repo,
          stdio: 'pipe',
        });
        const nextCommit = execSync('git rev-parse HEAD', {
          cwd: repo,
          encoding: 'utf8',
        }).trim();
        expect(nextCommit).not.toBe(oldMeta.lastCommit);

        const injected = new Error(`injected final ${failurePoint} failure`);
        const query = 'MATCH (f:Function) RETURN f.name AS n';
        const swapMarker = {
          lastCommit: oldMeta.lastCommit,
          indexedAt: oldMeta.indexedAt,
          incrementalInProgress:
            writeMode === 'full'
              ? { phase: 'full-rebuild', toWriteCount: 0, reasons: [{ key: 'user-force' }] }
              : writeMode === 'compaction'
                ? { phase: 'escalated-full-write', toWriteCount: 0, directWriteCount: 1 }
                : { phase: 'pre-write', toWriteCount: 1, directWriteCount: 1 },
          processDetection: { uncertified: true },
        };
        ctx.loadMock.mockClear();
        ctx.deleteMock.mockClear();
        if (failurePoint === 'close') {
          ctx.closeMock.mockImplementation(async () => {
            // Actually release native handles, then inject the rejection only
            // after loading the new graph, not at the pre-rebuild close.
            await ctx.realClose!();
            if (ctx.loadMock.mock.calls.length > 0) throw injected;
          });
        } else if (failurePoint !== 'metadata') {
          const rename = ctx.realRename;
          if (!rename) throw new Error('Missing native rename');
          ctx.renameMock.mockImplementation(
            async (...args: Parameters<FsAtomic['retryRename']>) => {
              const [from, to] = args;
              if (from.startsWith(`${lbugPath}.staging.`) && to === lbugPath) {
                expect(await loadMeta(storagePath)).toMatchObject(swapMarker);
                if (failurePoint === 'swap') {
                  // The staged source still exists and both writer locks
                  // are held. Exercise a cold registered read before rename.
                  const rows = await withLbugDb(
                    lbugPath,
                    () => executeQuery(query),
                    { readOnly: true, skipFts: true },
                    oldRegistry[0],
                  );
                  expect(rows.map((row) => row.n).sort()).toEqual(['caller', 'greet']);
                  await ctx.realClose?.();
                }
                if (failurePoint === 'renamed') await rename(...args);
                if (failurePoint === 'uncertain') await fs.unlink(from);
                throw injected;
              }
              await rename(...args);
            },
          );
        } else {
          ctx.saveMetaMock.mockImplementation(
            async (...args: Parameters<RepoManager['saveMeta']>) => {
              const [, meta] = args;
              if (meta.lastCommit === nextCommit && !meta.incrementalInProgress) throw injected;
              await ctx.realSaveMeta!(...args);
            },
          );
        }

        const failure = await runFullAnalysis(
          repo,
          writeMode === 'full'
            ? { force: true }
            : writeMode === 'incremental'
              ? { atomicIncremental: true }
              : {},
          { onProgress: () => {} },
        ).catch((error: unknown) => error);
        expect(failure).toBe(injected);
        expect(ctx.loadMock).toHaveBeenCalled();
        expect(ctx.deleteMock.mock.calls.length > 0).toBe(writeMode === 'incremental');
        expect(await readRegistry()).toEqual(oldRegistry);
        const receipt = await loadMeta(storagePath);
        expect(receipt).toMatchObject({ lastCommit: oldMeta.lastCommit });
        const published = failurePoint === 'metadata' || failurePoint === 'renamed';
        const recovery = published || failurePoint === 'uncertain';
        expect(analyzeFailureMayHaveMutatedLiveIndex(failure)).toBe(recovery);
        expect((await fs.readFile(lbugPath)).equals(oldGraph)).toBe(!published);
        if (recovery) expect(receipt).toMatchObject(swapMarker);
        else expect(receipt).toEqual(oldMeta);

        const swap = receipt?.incrementalInProgress?.stagedSwap;
        const uncertainAlias =
          failurePoint === 'uncertain' && swap?.inputs.startsWith('linked:')
            ? `${lbugPath}.staging.${swap.id}.previous`
            : undefined;
        if (uncertainAlias) {
          // The source vanished. The dirty receipt pins this alias, but
          // sharing the live inode is not evidence of an isolated graph.
          const live = await fs.stat(lbugPath, { bigint: true });
          expect(await fs.stat(uncertainAlias, { bigint: true })).toMatchObject({
            dev: live.dev,
            ino: live.ino,
            nlink: 2n,
          });
          expect(await lingeringTemp(lbugPath)).toEqual([path.basename(uncertainAlias)]);
        }
        if (
          swap &&
          ((published && swap.inputs.startsWith('linked:')) ||
            (recovery && swap.inputs.startsWith('retained:')))
        ) {
          const previous = `${lbugPath}.staging.${swap.id}.previous`;
          expect(await lingeringTemp(lbugPath)).toEqual([path.basename(previous)]);
          expect((await fs.readFile(previous)).equals(oldGraph)).toBe(true);
          const rows = await withLbugDb(
            lbugPath,
            () => executeQuery(query),
            { readOnly: true, skipFts: true },
            oldRegistry[0],
          );
          expect(rows.map((row) => row.n).sort()).toEqual(['caller', 'greet']);
          await ctx.realClose?.();
          // A recovery writer may itself stop immediately after acquiring
          // the slot. Its sweep must leave the completed graph available.
          const { sweepStagingArtifacts } = await import('../../src/storage/index-lock.js');
          await fs.writeFile(`${lbugPath}.staging.orphan`, 'orphan');
          sweepStagingArtifacts(storagePath);
          expect(await lingeringTemp(lbugPath)).toEqual([path.basename(previous)]);
          const afterSweep = await withLbugDb(
            lbugPath,
            () => executeQuery(query),
            { readOnly: true, skipFts: true },
            oldRegistry[0],
          );
          expect(afterSweep.map((row) => row.n).sort()).toEqual(['caller', 'greet']);
          await ctx.realClose?.();
          // Simulate a missing predecessor for the refusal check below.
          await fs.unlink(previous);
        }
        if (!uncertainAlias) expect(await lingeringTemp(lbugPath)).toEqual([]);

        // The serve reader must not open an uncertified replacement. A
        // missing staging file is inconclusive even if this fixture knows
        // that the old graph is still there.
        const operation = vi.fn(() => executeQuery(query));
        const read = withLbugDb(
          lbugPath,
          operation,
          { readOnly: true, skipFts: true },
          oldRegistry[0],
        );
        if (recovery) {
          await expect(read).rejects.toThrow(/interrupted|incomplete/);
          expect(operation).not.toHaveBeenCalled();
        } else {
          const rows = await read;
          expect(rows.map((row) => row.n).sort()).toEqual(['caller', 'greet']);
          expect(operation).toHaveBeenCalledTimes(1);
        }
        await ctx.realClose?.();
        await poolInit(repoId, lbugPath);
        const names = (await poolQuery(repoId, query)).flatMap((row) =>
          Object.values(row as Record<string, unknown>).map(String),
        );
        expect(names.sort()).toEqual(published ? ['replacement'] : ['caller', 'greet']);
        if (uncertainAlias) {
          await poolClose(repoId);
          if (!ctx.realRename) throw new Error('Missing native rename');
          ctx.renameMock.mockImplementation(ctx.realRename);
          await runFullAnalysis(
            repo,
            { skipAgentsMd: true, skipSkills: true },
            { onProgress() {} },
          );
          expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
          expect(await lingeringTemp(lbugPath)).toEqual([]);
        }
      } finally {
        await ctx.realClose?.();
        await poolClose(repoId);
        await cleanup();
      }
    },
    180_000,
  );

  it('keeps both inputs of an unconsumed swap when another writer sweeps the slot', async (context) => {
    const { repo, cleanup } = await makeRepo();
    const options = { force: true, skipAgentsMd: true, skipSkills: true };
    const callbacks = { onProgress() {} };
    const { randomUUID } = await import('node:crypto');
    const { captureSwapInputs } = await import('../../src/core/lbug/db-identity.js');
    const { acquireAnalysisSlotLock } = await import('../../src/storage/analysis-slot-lock.js');
    try {
      // This receipt records two names for the same inode.
      if (!(await supportsHardLinks(repo)))
        context.skip('Fixture filesystem cannot create hard links');
      await runFullAnalysis(repo, options, callbacks);
      const { lbugPath, storagePath } = getStoragePaths(repo);
      const prior = await loadMeta(storagePath);
      const [owner] = await readRegistry();
      if (!prior || !owner || !ctx.realSaveMeta) throw new Error('Missing published graph');
      const id = randomUUID();
      const stage = lbugPath + '.staging.' + id;
      await fs.copyFile(lbugPath, stage);
      await fs.link(lbugPath, stage + '.previous');
      const inputs = await captureSwapInputs(stage, lbugPath, true);
      if (!inputs) throw new Error('Missing swap inputs');
      await ctx.realSaveMeta(storagePath, {
        ...prior,
        incrementalInProgress: {
          startedAt: Date.now(),
          phase: 'full-rebuild',
          toWriteCount: 0,
          writePlan: 'staging',
          stagedSwap: { version: 1, id, inputs },
        },
      });
      await fs.writeFile(lbugPath + '.staging.' + randomUUID(), 'orphan');
      (await acquireAnalysisSlotLock(storagePath)).release();
      expect((await lingeringTemp(lbugPath)).sort()).toEqual([
        path.basename(stage),
        path.basename(stage) + '.previous',
      ]);
      const rows = await withLbugDb(
        lbugPath,
        () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
        { readOnly: true, skipFts: true },
        owner,
      );
      expect(rows.map((row) => row.n).sort()).toEqual(['caller', 'greet']);
      await ctx.realClose?.();
      await runFullAnalysis(repo, options, callbacks);
      expect(await lingeringTemp(lbugPath)).toEqual([]);
    } finally {
      await ctx.realClose?.();
      await cleanup();
    }
  }, 180_000);

  it('keeps the last completed graph when a subsequent swap cannot publish metadata', async () => {
    const { repo, cleanup } = await makeRepo();
    const options = { force: true, skipAgentsMd: true, skipSkills: true };
    const callbacks = { onProgress() {} };
    try {
      await runFullAnalysis(repo, options, callbacks);
      const { lbugPath, storagePath } = getStoragePaths(repo);
      const source = path.join(repo, 'a.ts');
      await fs.writeFile(source, 'export function completed() {}\n');
      await runFullAnalysis(repo, options, callbacks);
      const [owner] = await readRegistry();
      const previous = await loadMeta(storagePath);
      const failure = new Error('failed final receipt');
      ctx.saveMetaMock.mockImplementation(async (...args: Parameters<RepoManager['saveMeta']>) => {
        if (!args[1].incrementalInProgress && args[1].indexedAt !== previous?.indexedAt)
          throw failure;
        if (!ctx.realSaveMeta) throw new Error('Missing metadata writer');
        await ctx.realSaveMeta(...args);
      });
      const query = () =>
        withLbugDb(
          lbugPath,
          () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
          { readOnly: true, skipFts: true },
          owner,
        );
      let retained: string | undefined;
      for (const name of ['unpublished', 'interruptedRecovery']) {
        await fs.writeFile(source, `export function ${name}() {}\n`);
        await expect(runFullAnalysis(repo, options, callbacks)).rejects.toBe(failure);
        expect(await loadMeta(storagePath)).toMatchObject({
          indexedAt: previous?.indexedAt,
          incrementalInProgress: { phase: 'full-rebuild' },
        });
        // Another writer can stop immediately after its initial sweep.
        // An unreadable primary cannot establish that the predecessor is orphaned.
        const { acquireAnalysisSlotLock } = await import('../../src/storage/analysis-slot-lock.js');
        const primary = path.join(storagePath, 'gitnexus.json');
        const saved = await fs.readFile(primary);
        try {
          await fs.writeFile(primary, '{');
          (await acquireAnalysisSlotLock(storagePath)).release();
        } finally {
          await fs.writeFile(primary, saved);
        }
        expect((await query()).map((row) => row.n)).toEqual(['completed']);
        const files = await lingeringTemp(lbugPath);
        retained ??= files[0];
        expect(files).toEqual([retained]);
        await ctx.realClose?.();
      }
      if (!ctx.realSaveMeta) throw new Error('Missing metadata writer');
      ctx.saveMetaMock.mockImplementation(ctx.realSaveMeta);
      await runFullAnalysis(repo, options, callbacks);
      expect((await query()).map((row) => row.n)).toEqual(['interruptedRecovery']);
      expect(await lingeringTemp(lbugPath)).toEqual([]);
    } finally {
      await ctx.realClose?.();
      await cleanup();
    }
  }, 180_000);

  it.each([
    'marker denied',
    'marker installed',
    'Windows marker installed',
    'Windows forced marker installed',
    'open denied',
    'recovery interrupted',
    'recovery rename failed',
  ])(
    'protects the pre-write boundary when an in-place update stops (%s)',
    async (mode) => {
      vi.stubEnv('GITNEXUS_ATOMIC_INCREMENTAL', undefined);
      const { repo, cleanup } = await makeRepo();
      const options = { skipAgentsMd: true, skipSkills: true };
      const callbacks = { onProgress() {} };
      const { lbugPath, storagePath } = getStoragePaths(repo);
      const { acquireAnalysisSlotLock } = await import('../../src/storage/analysis-slot-lock.js');
      const platform = process.platform;
      const windows = mode.startsWith('Windows ');
      const forced = mode === 'Windows forced marker installed';
      try {
        // Keep the runner and parser identities stable across both analyses.
        if (windows) {
          vi.stubEnv('GITNEXUS_ATOMIC_WINDOWS_SWAP', undefined);
          Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        }
        await runFullAnalysis(repo, options, callbacks);
        const [owner] = await readRegistry();
        const previous = await fs.readFile(lbugPath);
        await fs.writeFile(path.join(repo, 'a.ts'), 'export function replacement() {}\n');
        const save = ctx.realSaveMeta;
        if (!save) throw new Error('Missing metadata writer');
        const adapter = await import('../../src/core/lbug/lbug-adapter.js');
        const opening = vi.spyOn(adapter, 'initLbug');
        const denied = Object.assign(new Error('pre-write permission denied'), { code: 'EACCES' });
        ctx.saveMetaMock.mockImplementation(
          async (...args: Parameters<RepoManager['saveMeta']>) => {
            if (args[1].incrementalInProgress?.phase !== (forced ? 'full-rebuild' : 'pre-write'))
              return save(...args);
            if (mode === 'marker denied') throw denied;
            await save(...args);
            if (mode === 'marker installed' || windows) throw denied;
            opening.mockRejectedValueOnce(denied);
          },
        );
        try {
          await expect(
            runFullAnalysis(repo, forced ? { ...options, force: true } : options, callbacks),
          ).rejects.toThrow('pre-write permission denied');
        } finally {
          opening.mockRestore();
          ctx.saveMetaMock.mockImplementation(save);
        }
        expect((await fs.readFile(lbugPath)).equals(previous)).toBe(true);
        (await acquireAnalysisSlotLock(storagePath)).release();
        const pending = (await loadMeta(storagePath))?.incrementalInProgress?.stagedSwap;
        if (mode === 'marker denied') expect(pending).toBeUndefined();
        else expect(pending?.inputs).toMatch(/^retained:/);
        expect(await lingeringTemp(lbugPath)).toEqual(
          pending ? ['lbug.staging.' + pending.id + '.previous'] : [],
        );
        const read = () =>
          withLbugDb(
            lbugPath,
            () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
            { readOnly: true, skipFts: true },
            owner,
          );
        expect((await read()).map((row) => row.n).sort()).toEqual(['caller', 'greet']);
        if (mode.startsWith('recovery') || windows) {
          if (windows) expect(adapter.getDatabase()).toBeNull();
          await ctx.realClose?.();
          const install = fs.rename;
          const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
            if (mode === 'recovery rename failed' && to === lbugPath) throw denied;
            await install(from, to);
          });
          ctx.saveMetaMock.mockImplementation(
            async (...args: Parameters<RepoManager['saveMeta']>) => {
              if ((mode === 'recovery interrupted' || windows) && !args[1].incrementalInProgress)
                throw denied;
              await save(...args);
            },
          );
          try {
            await expect(runFullAnalysis(repo, options, callbacks)).rejects.toThrow(
              'pre-write permission denied',
            );
          } finally {
            rename.mockRestore();
            ctx.saveMetaMock.mockImplementation(save);
          }
          expect((await read()).map((row) => row.n).sort()).toEqual(['caller', 'greet']);
        }
        await ctx.realClose?.();
        await runFullAnalysis(repo, options, callbacks);
        expect((await read()).map((row) => row.n)).toEqual(['replacement']);
        expect(await lingeringTemp(lbugPath)).toEqual([]);
      } finally {
        if (windows)
          Object.defineProperty(process, 'platform', { value: platform, configurable: true });
        vi.unstubAllEnvs();
        await ctx.realClose?.();
        await cleanup();
      }
    },
    120_000,
  );

  it('reclaims a Windows predecessor released after the initial sweep', async () => {
    const { repo, cleanup } = await makeRepo();
    const { randomUUID } = await import('node:crypto');
    const locks = await import('../../src/storage/index-lock.js');
    const platform = process.platform;
    const options = { force: true, skipAgentsMd: true, skipSkills: true };
    const callbacks = { onProgress() {} };
    try {
      vi.stubEnv('GITNEXUS_ATOMIC_WINDOWS_SWAP', undefined);
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      await runFullAnalysis(repo, options, callbacks);
      const { lbugPath, storagePath } = getStoragePaths(repo);
      const prior = await loadMeta(storagePath);
      const previous = lbugPath + '.staging.' + randomUUID() + '.previous';
      await fs.copyFile(lbugPath, previous);
      await fs.writeFile(path.join(repo, 'a.ts'), 'export function replacement() {}\n');
      // The sweep swallows EBUSY. A stream held throughout both checks
      // must still block a second copy and leave the receipt unchanged.
      const busy = vi.spyOn(locks, 'sweepStagingArtifacts').mockImplementation(() => {});
      try {
        await expect(runFullAnalysis(repo, options, callbacks)).rejects.toThrow(
          /previous staging file is reclaimed/,
        );
        expect(await lingeringTemp(lbugPath)).toEqual([path.basename(previous)]);
        expect(await loadMeta(storagePath)).toEqual(prior);
      } finally {
        busy.mockRestore();
      }
      // This time the same file is free by the pre-write check.
      const released = vi.spyOn(locks, 'sweepStagingArtifacts').mockImplementationOnce(() => {});
      try {
        await runFullAnalysis(repo, options, callbacks);
      } finally {
        released.mockRestore();
      }
      expect(await lingeringTemp(lbugPath)).toEqual([]);
      const [owner] = await readRegistry();
      expect(
        await withLbugDb(
          lbugPath,
          () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
          { readOnly: true, skipFts: true },
          owner,
        ),
      ).toEqual([{ n: 'replacement' }]);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      vi.unstubAllEnvs();
      await ctx.realClose?.();
      await cleanup();
    }
  }, 120_000);

  it('preserves a rejected swap when the metadata rollback also fails', async (context) => {
    const { repo, cleanup } = await makeRepo();
    const options = { force: true, skipAgentsMd: true, skipSkills: true };
    const callbacks = { onProgress() {} };
    const { lbugPath, storagePath } = getStoragePaths(repo);
    const { acquireAnalysisSlotLock } = await import('../../src/storage/analysis-slot-lock.js');
    try {
      // This receipt records two names for the same inode.
      if (!(await supportsHardLinks(repo)))
        context.skip('Fixture filesystem cannot create hard links');
      await runFullAnalysis(repo, options, callbacks);
      const [owner] = await readRegistry();
      const before = await fs.readFile(lbugPath);
      await fs.writeFile(path.join(repo, 'a.ts'), 'export function replacement() {}\n');
      const failure = new Error('rejected swap');
      const rename = ctx.realRename;
      if (!rename) throw new Error('Missing native rename');
      ctx.renameMock.mockImplementation(async (...args: Parameters<FsAtomic['retryRename']>) => {
        if (args[1] === lbugPath && args[0].startsWith(lbugPath + '.staging.')) {
          ctx.saveMetaMock.mockRejectedValueOnce(new Error('metadata rollback failed'));
          throw failure;
        }
        await rename(...args);
      });
      await expect(runFullAnalysis(repo, options, callbacks)).rejects.toBe(failure);
      const pending = (await loadMeta(storagePath))?.incrementalInProgress?.stagedSwap;
      expect(pending?.inputs).toMatch(/^linked:/);
      expect((await fs.readFile(lbugPath)).equals(before)).toBe(true);
      (await acquireAnalysisSlotLock(storagePath)).release();
      const rows = await withLbugDb(
        lbugPath,
        () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
        { readOnly: true, skipFts: true },
        owner,
      );
      expect(rows.map((row) => row.n).sort()).toEqual(['caller', 'greet']);
      await ctx.realClose?.();
      ctx.renameMock.mockImplementation(rename);
      await runFullAnalysis(repo, options, callbacks);
      expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
      expect(await lingeringTemp(lbugPath)).toEqual([]);
    } finally {
      await ctx.realClose?.();
      await cleanup();
    }
  }, 180_000);

  it.each([false, true])(
    'keeps the previous graph when there is no space for its retained copy (force=%s)',
    async (force) => {
      vi.stubEnv('GITNEXUS_ATOMIC_INCREMENTAL', undefined);
      const { repo, cleanup } = await makeRepo();
      const options = { skipAgentsMd: true, skipSkills: true };
      const callbacks = { onProgress() {} };
      const { lbugPath, storagePath } = getStoragePaths(repo);
      try {
        await runFullAnalysis(repo, options, callbacks);
        const [owner] = await readRegistry();
        const before = await fs.readFile(lbugPath);
        const meta = await loadMeta(storagePath);
        await fs.writeFile(path.join(repo, 'a.ts'), 'export function replacement() {}\n');
        const link = fs.link;
        const links = vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
          if (from === lbugPath && String(to).endsWith('.previous'))
            throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
          await link(from, to);
        });
        const copy = fs.copyFile;
        const full = vi.spyOn(fs, 'copyFile').mockImplementation(async (from, to, flags) => {
          if (from === lbugPath && String(to).endsWith('.previous'))
            throw Object.assign(new Error('no space for predecessor'), { code: 'ENOSPC' });
          await copy(from, to, flags);
        });
        try {
          await expect(runFullAnalysis(repo, { ...options, force }, callbacks)).rejects.toThrow(
            /space.*previous.*graph/i,
          );
          expect((await fs.readFile(lbugPath)).equals(before)).toBe(true);
          expect(await loadMeta(storagePath)).toEqual(meta);
          expect(await lingeringTemp(lbugPath)).toEqual([]);
          const read = () =>
            withLbugDb(
              lbugPath,
              () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
              { readOnly: true, skipFts: true },
              owner,
            );
          expect((await read()).map((row) => row.n).sort()).toEqual(['caller', 'greet']);
          await ctx.realClose?.();
          full.mockRestore();
          await runFullAnalysis(repo, { ...options, force }, callbacks);
          expect((await read()).map((row) => row.n)).toEqual(['replacement']);
          expect(await lingeringTemp(lbugPath)).toEqual([]);
        } finally {
          full.mockRestore();
          links.mockRestore();
        }
      } finally {
        vi.unstubAllEnvs();
        await ctx.realClose?.();
        await cleanup();
      }
    },
    120_000,
  );

  it('stops before the dirty receipt when initial swap identity inspection fails', async () => {
    const { repo, cleanup } = await makeRepo();
    const options = { force: true, skipAgentsMd: true, skipSkills: true };
    const callbacks = { onProgress() {} };
    const { lbugPath, storagePath } = getStoragePaths(repo);
    const identities = await import('../../src/core/lbug/db-identity.js');
    const capture = identities.captureSwapInputs;
    try {
      await runFullAnalysis(repo, options, callbacks);
      const [owner] = await readRegistry();
      const before = await fs.readFile(lbugPath);
      const prior = await loadMeta(storagePath);
      await fs.writeFile(path.join(repo, 'a.ts'), 'export function replacement() {}\n');
      const inspect = vi
        .spyOn(identities, 'captureSwapInputs')
        .mockImplementationOnce(async (...args) => {
          const error = Object.assign(new Error('failed stage inspection'), { code: 'EIO' });
          const stat = vi.spyOn(fs, 'lstat').mockRejectedValueOnce(error);
          try {
            return await capture(...args);
          } finally {
            stat.mockRestore();
          }
        });
      try {
        ctx.saveMetaMock.mockClear();
        await expect(runFullAnalysis(repo, options, callbacks)).rejects.toThrow(
          /previous graph could not be verified/i,
        );
        expect(inspect).toHaveBeenCalledTimes(1);
        expect(ctx.saveMetaMock.mock.calls.some(([, meta]) => meta.incrementalInProgress)).toBe(
          false,
        );
      } finally {
        inspect.mockRestore();
      }
      expect(await loadMeta(storagePath)).toEqual(prior);
      expect((await fs.readFile(lbugPath)).equals(before)).toBe(true);
      expect(await lingeringTemp(lbugPath)).toEqual([]);
      const read = () =>
        withLbugDb(
          lbugPath,
          () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
          { readOnly: true, skipFts: true },
          owner,
        );
      expect((await read()).map((row) => row.n).sort()).toEqual(['caller', 'greet']);
      await ctx.realClose?.();
      await runFullAnalysis(repo, options, callbacks);
      expect(await read()).toEqual([{ n: 'replacement' }]);
      expect(await lingeringTemp(lbugPath)).toEqual([]);
    } finally {
      await ctx.realClose?.();
      await cleanup();
    }
  }, 120_000);

  it('still swaps normally when the filesystem does not support hard links', async () => {
    const { repo, cleanup } = await makeRepo();
    const options = { force: true, skipAgentsMd: true, skipSkills: true };
    const callbacks = { onProgress() {} };
    const { lbugPath, storagePath } = getStoragePaths(repo);
    const link = fs.link;
    const denied = vi.fn();
    const links = vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (from === lbugPath && String(to).endsWith('.previous')) {
        denied();
        throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
      }
      await link(from, to);
    });
    try {
      await runFullAnalysis(repo, options, callbacks);
      const first = await fs.stat(lbugPath);
      await fs.writeFile(path.join(repo, 'a.ts'), 'export function completed() {}\n');
      await runFullAnalysis(repo, options, callbacks);
      expect(denied).toHaveBeenCalledTimes(1);
      expect((await fs.stat(lbugPath)).ino).not.toBe(first.ino);
      expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
      expect(await lingeringTemp(lbugPath)).toEqual([]);
      const [owner] = await readRegistry();
      const previous = await fs.readFile(lbugPath);
      await fs.writeFile(path.join(repo, 'a.ts'), 'export function incomplete() {}\n');
      const copy = fs.copyFile;
      const full = vi.spyOn(fs, 'copyFile').mockImplementation(async (from, to, flags) => {
        if (from === lbugPath && String(to).endsWith('.previous'))
          throw Object.assign(new Error('no space for predecessor'), { code: 'ENOSPC' });
        await copy(from, to, flags);
      });
      try {
        await expect(runFullAnalysis(repo, options, callbacks)).rejects.toThrow(
          /no space for predecessor/,
        );
      } finally {
        full.mockRestore();
      }
      expect((await fs.readFile(lbugPath)).equals(previous)).toBe(true);
      expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
      expect(await lingeringTemp(lbugPath)).toEqual([]);
      const failure = new Error('failed final receipt without hard links');
      ctx.saveMetaMock.mockImplementation(async (...args: Parameters<RepoManager['saveMeta']>) => {
        if (!args[1].incrementalInProgress && args[1].indexedAt !== owner.indexedAt) throw failure;
        if (!ctx.realSaveMeta) throw new Error('Missing metadata writer');
        await ctx.realSaveMeta(...args);
      });
      await expect(runFullAnalysis(repo, options, callbacks)).rejects.toBe(failure);
      expect(denied).toHaveBeenCalledTimes(3);
      const rows = await withLbugDb(
        lbugPath,
        () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
        { readOnly: true, skipFts: true },
        owner,
      );
      expect(rows.map((row) => row.n)).toEqual(['completed']);
      await ctx.realClose?.();
      const files = await lingeringTemp(lbugPath);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/\.previous$/);
      const saved = path.join(storagePath, files[0]);
      expect((await fs.readFile(saved)).equals(previous)).toBe(true);
      await fs.unlink(saved);
      const operation = vi.fn(async () => {});
      await expect(
        withLbugDb(lbugPath, operation, { readOnly: true, skipFts: true }, owner),
      ).rejects.toThrow(/interrupted|incomplete/);
      expect(operation).not.toHaveBeenCalled();
      expect(await lingeringTemp(lbugPath)).toEqual([]);
    } finally {
      links.mockRestore();
      await ctx.realClose?.();
      await cleanup();
    }
  }, 180_000);

  it('marks a failure after an atomic publish as potentially live-mutating', async () => {
    const { repo, cleanup } = await makeRepo();
    try {
      const failure = await runFullAnalysis(
        repo,
        {},
        {
          onProgress: (phase, percent) => {
            if (phase === 'done' && percent === 100) {
              throw new Error('injected post-publish failure');
            }
          },
        },
      ).catch((error: unknown) => error);

      expect(failure).toMatchObject({ message: 'injected post-publish failure' });
      expect(analyzeFailureMayHaveMutatedLiveIndex(failure)).toBe(true);
      await expect(fs.stat(getStoragePaths(repo).lbugPath)).resolves.toBeTruthy();
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('the read pool serves the freshly-swapped index after a rebuild (#1 + #2 end-to-end)', async () => {
    const { repo, cleanup } = await makeRepo();
    const repoId = 'atomic-swap-e2e';
    const names = async (): Promise<string[]> =>
      (await poolQuery(repoId, 'MATCH (f:Function) RETURN f.name AS n')).flatMap((r) =>
        Object.values(r as Record<string, unknown>).map(String),
      );
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} }); // v1: greet
      const { lbugPath } = getStoragePaths(repo);

      await poolInit(repoId, lbugPath);
      expect(await names()).toContain('greet');

      // Rebuild with a renamed function so v1 and v2 differ observably.
      await fs.writeFile(
        path.join(repo, 'a.ts'),
        'export function renamedGreet(n: string) { return `hi ${n}`; }\nexport function caller() { return renamedGreet("x"); }\n',
      );
      execSync('git -c user.name=t -c user.email=t@t commit -am rename', {
        cwd: repo,
        stdio: 'pipe',
      });
      await runFullAnalysis(repo, { force: true }, { onProgress: () => {} }); // v2 → atomic swap

      // Same repoId: initLbug detects the swapped inode and re-opens the pool
      // onto the new index instead of serving the stale (unlinked) one.
      await poolInit(repoId, lbugPath);
      const v2 = await names();
      expect(v2).toContain('renamedGreet');
      // Proves the pool actually re-opened — a stale handle would still see v1.
      expect(v2).not.toContain('greet');
    } finally {
      await poolClose(repoId);
      await cleanup();
    }
  }, 180_000);

  it('opt-in atomic incremental copies then swaps, no temp leak, change reflected', async () => {
    const { repo, cleanup } = await makeRepo();
    const prev = process.env.GITNEXUS_ATOMIC_INCREMENTAL;
    process.env.GITNEXUS_ATOMIC_INCREMENTAL = '1';
    const repoId = 'atomic-incr-e2e';
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} }); // v1
      const { lbugPath } = getStoragePaths(repo);

      // Change a single file so the next run is incremental, adding a function.
      await fs.writeFile(
        path.join(repo, 'a.ts'),
        'export function greet(n: string) { return `hi ${n}`; }\nexport function caller() { return greet("x"); }\nexport function addedFn() { return 1; }\n',
      );
      execSync('git -c user.name=t -c user.email=t@t commit -am change', {
        cwd: repo,
        stdio: 'pipe',
      });

      await runFullAnalysis(repo, {}, { onProgress: () => {} }); // incremental + atomic swap
      expect(await lingeringTemp(lbugPath)).toEqual([]);

      await poolInit(repoId, lbugPath);
      const names = (await poolQuery(repoId, 'MATCH (f:Function) RETURN f.name AS n')).flatMap(
        (r) => Object.values(r as Record<string, unknown>).map(String),
      );
      expect(names).toContain('addedFn'); // the incremental change landed via the swap
    } finally {
      if (prev === undefined) delete process.env.GITNEXUS_ATOMIC_INCREMENTAL;
      else process.env.GITNEXUS_ATOMIC_INCREMENTAL = prev;
      await poolClose(repoId);
      await cleanup();
    }
  }, 180_000);

  it.each([
    {
      label: 'legacy-only receipt is reconciled before staging',
      legacyOnly: true,
      envValue: undefined,
      expectStaged: true,
      stagedLines: [expect.stringMatching(/staging copy: apparent \d+ B, allocated /)],
      disabledNotices: [],
    },
    {
      label: 'unset keeps the caller request (staged)',
      legacyOnly: false,
      envValue: undefined,
      expectStaged: true,
      // The same `staging copy` label the failure evidence uses (#3530).
      stagedLines: [expect.stringMatching(/staging copy: apparent \d+ B, allocated /)],
      disabledNotices: [],
    },
    {
      label: '=0 overrides the caller request (in place)',
      legacyOnly: false,
      envValue: '0',
      expectStaged: false,
      stagedLines: [],
      disabledNotices: [
        expect.stringContaining(
          'disabled by GITNEXUS_ATOMIC_INCREMENTAL=0 although the caller requested staging; ' +
            'a failed write will leave the live index partly written and the next run will ' +
            'rebuild it in full',
        ),
      ],
    },
  ])(
    'GITNEXUS_ATOMIC_INCREMENTAL $label when the caller passes atomicIncremental (#3530)',
    async ({ envValue, expectStaged, stagedLines, disabledNotices, legacyOnly }) => {
      const { repo, cleanup } = await makeRepo();
      const repoId = 'atomic-incr-switch';
      vi.stubEnv('GITNEXUS_ATOMIC_INCREMENTAL', envValue);
      try {
        await runFullAnalysis(repo, {}, { onProgress: () => {} });
        const { lbugPath, storagePath } = getStoragePaths(repo);
        const inodeBefore = (await fs.stat(lbugPath)).ino;
        const primary = path.join(storagePath, 'gitnexus.json');
        if (legacyOnly) {
          const prior = await loadMeta(storagePath);
          expect(prior?.indexedAt).toBeTruthy();
          await fs.unlink(primary);
          expect(await loadMeta(storagePath)).toEqual(prior);
        }

        await fs.writeFile(
          path.join(repo, 'a.ts'),
          'export function greet(n: string) { return `hi ${n}`; }\nexport function addedFn() { return 1; }\n',
        );
        execSync('git -c user.name=t -c user.email=t@t commit -am change', {
          cwd: repo,
          stdio: 'pipe',
        });

        const logs: string[] = [];
        await runFullAnalysis(
          repo,
          { atomicIncremental: true },
          { onProgress: () => {}, onLog: (line) => logs.push(line) },
        );

        expect(logs.filter((line) => line.startsWith('atomic-incremental: staged'))).toEqual(
          stagedLines,
        );
        expect(logs.filter((line) => line.startsWith('atomic-incremental: disabled'))).toEqual(
          disabledNotices,
        );
        expect((await fs.stat(lbugPath)).ino !== inodeBefore).toBe(expectStaged);
        expect(await lingeringTemp(lbugPath)).toEqual([]);
        if (legacyOnly) {
          expect(await fs.readFile(primary, 'utf8')).toBe(
            await fs.readFile(path.join(storagePath, 'meta.json'), 'utf8'),
          );
          expect((await loadMeta(storagePath))?.incrementalInProgress).toBeUndefined();
        }

        await poolInit(repoId, lbugPath);
        const names = (await poolQuery(repoId, 'MATCH (f:Function) RETURN f.name AS n')).flatMap(
          (row) => Object.values(row as Record<string, unknown>).map(String),
        );
        expect(names).toContain('addedFn');
      } finally {
        vi.unstubAllEnvs();
        await poolClose(repoId);
        await cleanup();
      }
    },
    180_000,
  );

  it.each([
    {
      title: 'stages a requested Windows incremental write beside a held named generation',
      request: true,
      served: false,
      staged: true,
    },
    {
      title: 'stages an independently served Windows named generation by default',
      request: undefined,
      served: true,
      staged: true,
    },
    {
      title: 'updates an unserved Windows named generation in place',
      request: undefined,
      served: false,
      staged: false,
    },
    {
      title: 'respects explicit false for a served Windows named generation',
      request: false,
      served: true,
      staged: false,
    },
  ])(
    '$title',
    async ({ request, served, staged }) => {
      const { resolveAnalysisResourceBudget } =
        await import('../../src/core/analysis-resource-budget.js');
      const { repo, cleanup } = await makeRepo();
      const { storagePath } = getStoragePaths(repo);
      const platform = process.platform;
      const options = {
        resources: resolveAnalysisResourceBudget({
          effectiveMemoryBytes: 4 * 1024 ** 3,
          availableCpus: 2,
          totalMb: 2048,
          workers: 1,
          graphPoolBytes: 256 * 1024 ** 2,
          modelMemoryMb: 0,
        }),
        skipFts: true,
        skipAgentsMd: true,
        skipSkills: true,
      };
      const callbacks = { onProgress() {} };
      const publication = await import('../../src/core/analysis-publication.js');
      const attached = vi.spyOn(publication, 'hasIndependentServe').mockResolvedValue(served);
      const copy = vi.spyOn(fs, 'copyFile');
      try {
        vi.stubEnv('GITNEXUS_ATOMIC_INCREMENTAL', undefined);
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        await runFullAnalysis(repo, { ...options, graphPublication: 'inline' }, callbacks);
        const prior = await loadMeta(storagePath);
        if (!prior?.graphPath || !prior.graphGeneration) throw new Error('Missing named graph');
        const file = path.join(storagePath, prior.graphPath);
        const update = {
          ...options,
          graphPublication: 'auto' as const,
          atomicIncremental: request,
        };
        await fs.writeFile(path.join(repo, 'a.ts'), 'export function changed() { return 2; }\n');
        attached.mockClear();
        copy.mockClear();
        ctx.saveMetaMock.mockClear();
        if (!staged) {
          const inode = (await fs.stat(file)).ino;
          await runFullAnalysis(repo, update, callbacks);
          expect((await loadMeta(storagePath))?.graphPath).toBe(prior.graphPath);
          expect((await fs.stat(file)).ino).toBe(inode);
          expect(copy.mock.calls.filter(([src]) => src === file)).toEqual([]);
          if (request === undefined)
            expect(attached).toHaveBeenCalledWith(repo, storagePath, { stageIfBirthUnknown: true });
          else expect(attached).not.toHaveBeenCalled();
          expect(await lingeringTemp(file)).toEqual([]);
          return;
        }
        const held = await fs.open(file, 'r');
        try {
          const before = await fs.readFile(file);
          const interrupted = new Error('stopped before selective delete');
          ctx.deleteMock.mockRejectedValueOnce(interrupted);
          await expect(runFullAnalysis(repo, update, callbacks)).rejects.toBe(interrupted);
          if (request === undefined)
            expect(attached).toHaveBeenCalledWith(repo, storagePath, { stageIfBirthUnknown: true });
          else expect(attached).not.toHaveBeenCalled();
          expect(ctx.saveMetaMock.mock.calls.some(([, meta]) => meta.incrementalInProgress)).toBe(
            false,
          );
          expect(await loadMeta(storagePath)).toEqual(prior);
          expect(await lingeringTemp(file)).toEqual([]);
          await runFullAnalysis(repo, update, callbacks);
          const next = await loadMeta(storagePath);
          expect(next?.graphPath).toMatch(/^lbug\.generation\.[a-f0-9]{32}$/);
          expect(next?.graphPath).not.toBe(prior.graphPath);
          expect(await held.readFile()).toEqual(before);
          expect(await fs.readFile(file)).toEqual(before);
          expect(await lingeringTemp(file)).toEqual([]);
        } finally {
          await held.close();
        }
      } finally {
        copy.mockRestore();
        attached.mockRestore();
        Object.defineProperty(process, 'platform', { value: platform, configurable: true });
        vi.unstubAllEnvs();
        await ctx.realClose?.();
        await cleanup();
      }
    },
    120_000,
  );

  it('stays silent about GITNEXUS_ATOMIC_INCREMENTAL=0 unless an incremental run was asked to stage (#3530)', async () => {
    const { repo, cleanup } = await makeRepo();
    vi.stubEnv('GITNEXUS_ATOMIC_INCREMENTAL', '0');
    try {
      // A full build stages regardless, so the switch changes nothing for it.
      const fullBuildLogs: string[] = [];
      await runFullAnalysis(
        repo,
        { atomicIncremental: true },
        { onProgress: () => {}, onLog: (line) => fullBuildLogs.push(line) },
      );
      await fs.writeFile(path.join(repo, 'a.ts'), 'export function changed() { return 1; }\n');
      execSync('git -c user.name=t -c user.email=t@t commit -am change', {
        cwd: repo,
        stdio: 'pipe',
      });
      // An incremental run nobody asked to stage has nothing to disable.
      const unrequestedLogs: string[] = [];
      await runFullAnalysis(
        repo,
        {},
        { onProgress: () => {}, onLog: (line) => unrequestedLogs.push(line) },
      );

      expect([...fullBuildLogs, ...unrequestedLogs]).not.toContainEqual(
        expect.stringContaining('disabled by GITNEXUS_ATOMIC_INCREMENTAL=0'),
      );
    } finally {
      vi.unstubAllEnvs();
      await cleanup();
    }
  }, 180_000);

  it('keeps the live graph unchanged when atomic incremental writeback fails', async () => {
    const { repo, cleanup } = await makeRepo();
    const repoId = 'atomic-incr-failure';
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} });
      const { lbugPath } = getStoragePaths(repo);
      const before = await identity(lbugPath);

      await fs.writeFile(
        path.join(repo, 'a.ts'),
        'export function greet(n: string) { return `hi ${n}`; }\nexport function caller() { return greet("x"); }\nexport function addedAfterRetry() { return 1; }\n',
      );
      execSync('git -c user.name=t -c user.email=t@t commit -am change', {
        cwd: repo,
        stdio: 'pipe',
      });

      ctx.deleteMock.mockRejectedValueOnce(new Error('injected incremental write failure'));
      const failure = await runFullAnalysis(
        repo,
        { atomicIncremental: true },
        { onProgress: () => {} },
      ).catch((error: unknown) => error);
      expect(failure).toMatchObject({ message: 'injected incremental write failure' });
      expect(analyzeFailureMayHaveMutatedLiveIndex(failure)).toBe(false);
      expect(await identity(lbugPath)).toBe(before);
      expect(await lingeringTemp(lbugPath)).toEqual([]);

      await poolInit(repoId, lbugPath);
      const beforeRetry = (
        await poolQuery(repoId, 'MATCH (f:Function) RETURN f.name AS n')
      ).flatMap((row) => Object.values(row as Record<string, unknown>).map(String));
      expect(beforeRetry).toContain('greet');
      expect(beforeRetry).not.toContain('addedAfterRetry');
      await poolClose(repoId);

      await runFullAnalysis(repo, { atomicIncremental: true }, { onProgress: () => {} });
      await poolInit(repoId, lbugPath);
      const afterRetry = (await poolQuery(repoId, 'MATCH (f:Function) RETURN f.name AS n')).flatMap(
        (row) => Object.values(row as Record<string, unknown>).map(String),
      );
      expect(afterRetry).toContain('addedAfterRetry');
    } finally {
      await poolClose(repoId);
      await cleanup();
    }
  }, 180_000);

  const EOF_FAILURE_TAIL = 'numBytesRead: 0 numBytesToRead: 4096 position: 8011825152';

  /** Commits an edit so the next analyze is incremental. */
  const commitEdit = async (repo: string): Promise<void> => {
    await fs.writeFile(path.join(repo, 'a.ts'), 'export function changed() { return 1; }\n');
    execSync('git -c user.name=t -c user.email=t@t commit -am change', {
      cwd: repo,
      stdio: 'pipe',
    });
  };

  it('names the off-switch and appends staging evidence to the error when an atomic-incremental write hits EOF (#3530)', async () => {
    const { repo, cleanup } = await makeRepo();
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} });
      await commitEdit(repo);

      const failure = new Error(
        `IO exception: Cannot read from file: /repo/.gitnexus/lbug.staging.abc fileDescriptor: 19 ${EOF_FAILURE_TAIL}`,
      );
      const nativeMessage = failure.message;
      ctx.deleteMock.mockRejectedValueOnce(failure);
      const logs: string[] = [];
      const result = await runFullAnalysis(
        repo,
        { atomicIncremental: true },
        { onProgress: () => {}, onLog: (line) => logs.push(line) },
      ).catch((error: unknown) => error);

      expect(result).toBe(failure);
      // The message is the channel: watch and auto-sync surface it but not onLog.
      expect(failure.message.startsWith(`${nativeMessage}\n`)).toBe(true);
      expect(failure.message.split('\n')).toEqual(
        expect.arrayContaining([
          expect.stringContaining('The live index is untouched'),
          expect.stringContaining('GITNEXUS_ATOMIC_INCREMENTAL=0'),
          expect.stringMatching(/^Failure evidence — live index: apparent \d+ B, /),
          expect.stringMatching(/^Failure evidence — staging copy: apparent \d+ B, /),
        ]),
      );
      expect(logs.join('\n')).not.toContain('Failure evidence');
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('does not name the off-switch when an atomic-incremental run escalated to a full write (#3530)', async () => {
    const { repo, cleanup } = await makeRepo();
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} });
      await commitEdit(repo);

      // The #2409 valve wipes the staging copy and bulk-COPYs into it: a rebuild,
      // which stages whatever GITNEXUS_ATOMIC_INCREMENTAL says.
      ctx.escalateMock.mockReturnValueOnce(true);
      const failure = new Error(
        `IO exception: Cannot read from file: /repo/.gitnexus/lbug.staging.abc fileDescriptor: 19 ${EOF_FAILURE_TAIL}`,
      );
      ctx.loadMock.mockRejectedValueOnce(failure);
      const logs: string[] = [];
      const result = await runFullAnalysis(
        repo,
        { atomicIncremental: true },
        { onProgress: () => {}, onLog: (line) => logs.push(line) },
      ).catch((error: unknown) => error);

      expect(result).toBe(failure);
      expect(logs).toContainEqual(expect.stringContaining('incremental write escalated'));
      expect(failure.message).toContain('in the staged copy of the index');
      expect(failure.message).toContain('The live index is untouched');
      expect(failure.message).not.toContain('GITNEXUS_ATOMIC_INCREMENTAL');
      expect(analyzeFailureMayHaveMutatedLiveIndex(failure)).toBe(false);
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('forwards the remedy and evidence in the analyze worker terminal error message (#3530)', async () => {
    const { repo, cleanup } = await makeRepo();
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} });
      await commitEdit(repo);

      const failure = new Error(
        `IO exception: Cannot read from file: /repo/.gitnexus/lbug.staging.abc fileDescriptor: 19 ${EOF_FAILURE_TAIL}`,
      );
      ctx.deleteMock.mockRejectedValueOnce(failure);
      const send = vi.fn<(message: WorkerMessage) => void>();
      await runWorkerAnalysis(
        repo,
        { atomicIncremental: true },
        {
          // The worker sets skipNativeCloseOnExit because it exits right after
          // reporting; this process keeps running, so close the handle for real.
          runFullAnalysis: (repoPath, options, callbacks, ...rest) =>
            runFullAnalysis(
              repoPath,
              { ...options, skipNativeCloseOnExit: false },
              callbacks,
              ...rest,
            ),
          assertAnalysisFinalized: async () => undefined,
          send,
          claimTerminal: () => true,
        },
      );

      expect(send).toHaveBeenCalledWith({
        type: 'error',
        message: expect.stringMatching(
          /GITNEXUS_ATOMIC_INCREMENTAL=0[\s\S]*Failure evidence — staging copy: apparent/,
        ),
      });
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('tells an in-place write that hits EOF to rebuild, with live-index evidence only (#3530)', async () => {
    const { repo, cleanup } = await makeRepo();
    // The off-switch makes this run in place even though the caller asks for staging.
    vi.stubEnv('GITNEXUS_ATOMIC_INCREMENTAL', '0');
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} });
      await commitEdit(repo);

      const failure = new Error(
        `IO exception: Cannot read from file: /repo/.gitnexus/lbug fileDescriptor: 19 ${EOF_FAILURE_TAIL}`,
      );
      ctx.deleteMock.mockRejectedValueOnce(failure);
      const logs: string[] = [];
      const result = await runFullAnalysis(
        repo,
        { atomicIncremental: true },
        { onProgress: () => {}, onLog: (line) => logs.push(line) },
      ).catch((error: unknown) => error);

      expect(result).toBe(failure);
      expect(failure.message.split('\n')).toEqual(
        expect.arrayContaining([
          expect.stringContaining('analyze --force'),
          expect.stringMatching(/^Failure evidence — live index: apparent \d+ B, /),
        ]),
      );
      expect(failure.message).not.toContain('live index is untouched');
      expect(failure.message).not.toContain('GITNEXUS_ATOMIC_INCREMENTAL');
      expect(failure.message).not.toContain('Failure evidence — staging copy');
    } finally {
      vi.unstubAllEnvs();
      await cleanup();
    }
  }, 180_000);

  it('marks failed in-place incremental writes as potentially live-mutating', async () => {
    const { repo, cleanup } = await makeRepo();
    try {
      await runFullAnalysis(repo, {}, { onProgress: () => {} });
      await fs.writeFile(path.join(repo, 'a.ts'), 'export function changed() { return 1; }\n');
      execSync('git -c user.name=t -c user.email=t@t commit -am change', {
        cwd: repo,
        stdio: 'pipe',
      });

      ctx.deleteMock.mockRejectedValueOnce(new Error('injected in-place failure'));
      const failure = await runFullAnalysis(repo, {}, { onProgress: () => {} }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(failure).toMatchObject({ message: 'injected in-place failure' });
      expect(analyzeFailureMayHaveMutatedLiveIndex(failure)).toBe(true);
    } finally {
      await cleanup();
    }
  }, 180_000);

  it('publishes cleanly on the production close path (skipNativeCloseOnExit) (#2614 F5)', async () => {
    const { repo, cleanup } = await makeRepo();
    try {
      // The CLI and serve-worker set skipNativeCloseOnExit (dodges #2264), so the
      // build handle is still open at swap time — the path production actually
      // ships, distinct from the default real-close the other tests exercise.
      // Prove the POSIX swap still publishes a single consolidated file with no
      // .new temp and no orphan sidecar.
      await runFullAnalysis(repo, { skipNativeCloseOnExit: true }, { onProgress: () => {} });
      const { lbugPath } = getStoragePaths(repo);
      await expect(fs.stat(lbugPath)).resolves.toBeTruthy();
      expect(await lingeringTemp(lbugPath)).toEqual([]);
      for (const s of ['.wal', '.shadow', '.wal.checkpoint'] as const) {
        await expect(fs.stat(`${lbugPath}${s}`)).rejects.toThrow(); // no orphan sidecar
      }
    } finally {
      await cleanup();
    }
  }, 180_000);
});
