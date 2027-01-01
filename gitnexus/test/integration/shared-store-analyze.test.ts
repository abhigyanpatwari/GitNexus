import { execFileSync } from 'child_process';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLASS_FRAMEWORK_ANNOTATIONS_FEATURE } from '../../src/core/analysis-features.js';
import { resolveAnalyzerRunnerIdentity } from '../../src/core/analyzer-identity.js';
import { RebuildReasonCollector } from '../../src/core/rebuild-reasons.js';
import { MAX_INCREMENTAL_WRITES } from '../../src/core/incremental/compaction-policy.js';
import {
  processDetectionCoverageStatus,
  resolveProcessDetectionBudget,
} from '../../src/core/ingestion/process-detection-budget.js';
import type { EmbeddingCheckpoint } from '../../src/core/embedding-checkpoint.js';
import { runtimeParseIdentity } from '../helpers/runtime-parse-identity.js';
import { processCoverageFor } from '../helpers/process-coverage.js';
import { SCHEMA_FINGERPRINT } from '../../src/core/lbug/schema.js';
import {
  ensurePrivateSharedGraph,
  featureKeyOf,
  listStoreMetaRoots,
  publishSharedGraph,
  seedSharedSlot,
} from '../../src/core/shared-store-analyze.js';
import {
  getStoragePaths,
  listRegisteredRepos,
  loadMeta,
  registerRepo,
  saveMeta,
} from '../../src/storage/repo-manager.js';
import type { RepoMeta } from '../../src/storage/repo-meta.js';
import {
  commitGraphDir,
  resolveGraphPath,
  resolveSharedStore,
  type SharedStoreLayout,
} from '../../src/storage/shared-store.js';
import { createTempDir, supportsHardLinks } from '../helpers/test-db.js';

// These suites exercise sharing; an inherited opt-out would silently disable it.
const savedSharedStoreSwitch = process.env.GITNEXUS_SHARED_STORE;
beforeAll(() => {
  delete process.env.GITNEXUS_SHARED_STORE;
});
afterAll(() => {
  if (savedSharedStoreSwitch === undefined) delete process.env.GITNEXUS_SHARED_STORE;
  else process.env.GITNEXUS_SHARED_STORE = savedSharedStoreSwitch;
});

/**
 * #3352 — linked worktrees at one commit share one immutable commit graph in
 * the store under GITNEXUS_HOME, and a second worktree's analyze reuses it
 * without writing a graph.
 */
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf-8' }).trim();

const commitAll = (cwd: string, message: string): void => {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
};

const layoutOf = (checkout: string): SharedStoreLayout => {
  const layout = resolveSharedStore(checkout);
  expect(layout).not.toBeNull();
  return layout as SharedStoreLayout;
};

const listCommitDirs = async (layout: SharedStoreLayout): Promise<string[]> =>
  (await fs.readdir(layout.commitsDir).catch(() => [] as string[])).filter(
    (name) => !name.startsWith('.'),
  );

describe('shared sibling store analyze (#3352)', () => {
  let tmpHome: Awaited<ReturnType<typeof createTempDir>>;
  let tmpRepo: Awaited<ReturnType<typeof createTempDir>>;
  let savedHome: string | undefined;
  let main: string;
  let wtA: string;
  let wtB: string;

  beforeEach(async () => {
    tmpHome = await createTempDir('gitnexus-test-shared-home-');
    tmpRepo = await createTempDir('gitnexus-test-shared-repo-');
    savedHome = process.env.GITNEXUS_HOME;
    process.env.GITNEXUS_HOME = tmpHome.dbPath;

    const root = await fs.realpath(tmpRepo.dbPath);
    main = path.join(root, 'main');
    wtA = path.join(root, 'wt-a');
    wtB = path.join(root, 'wt-b');
    await fs.mkdir(main);
    git(main, 'init', '-q', '-b', 'main');
    await fs.writeFile(
      path.join(main, 'a.ts'),
      'export function a() { return b(); }\nexport function b() { return 1; }\n',
    );
    commitAll(main, 'init');
    git(main, 'worktree', 'add', '-q', '-b', 'wt-a', wtA);
    git(main, 'worktree', 'add', '-q', '-b', 'wt-b', wtB);
  });

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.GITNEXUS_HOME;
    else process.env.GITNEXUS_HOME = savedHome;
    await tmpRepo.cleanup();
    await tmpHome.cleanup();
  });

  it('keeps the shared graph pointed at the prior commit if a no-copy rebuild stops during parsing', async () => {
    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    const options = { skipSkills: true, skipAgentsMd: true };
    const callbacks = { onProgress: () => {} };
    await runFullAnalysis(main, options, callbacks);
    const slot = layoutOf(main).checkoutSlot;
    const before = await loadMeta(slot);
    expect(before?.graphPath).toBeTruthy();
    await fs.writeFile(path.join(main, 'a.ts'), 'export function changed() { return 2; }\n');
    await expect(
      runFullAnalysis(
        main,
        { ...options, force: true },
        {
          onProgress(phase) {
            if (phase === 'parsing') throw new Error('interrupted during parsing');
          },
        },
      ),
    ).rejects.toThrow('interrupted during parsing');
    expect(await loadMeta(slot)).toEqual(before);
    expect(resolveGraphPath(slot)).toBe(before?.graphPath);
    expect(existsSync(path.join(slot, 'lbug'))).toBe(false);
    await runFullAnalysis(main, { ...options, force: true }, callbacks);
    expect(resolveGraphPath(slot)).toBe(path.join(slot, 'lbug'));
    expect((await loadMeta(slot))?.incrementalInProgress).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32').each(['coordinated edit', 'failed clone'])(
    'keeps the commit readable during interrupted shared preparation (%s)',
    async (mode) => {
      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const { resolveAnalysisResourceBudget } =
        await import('../../src/core/analysis-resource-budget.js');
      const adapter = await import('../../src/core/lbug/lbug-adapter.js');
      const coordinated = mode === 'coordinated edit';
      const options = {
        skipAgentsMd: true,
        skipSkills: true,
        skipFts: true,
        resources: resolveAnalysisResourceBudget({
          effectiveMemoryBytes: 4 * 1024 ** 3,
          availableCpus: 2,
          totalMb: 2048,
          workers: 1,
          graphPoolBytes: 256 * 1024 ** 2,
          modelMemoryMb: 0,
        }),
      };
      const callbacks = { onProgress() {} };
      const update = { ...options, graphPublication: 'auto' as const };
      const slot = layoutOf(main).checkoutSlot;
      const own = path.join(slot, 'lbug');
      const read = (query: string) =>
        adapter.withLbugDb(
          resolveGraphPath(slot),
          () => adapter.executeQuery(query),
          { readOnly: true, skipFts: true },
          { name: 'main', path: main, storagePath: slot },
        );
      try {
        vi.stubEnv('GITNEXUS_ATOMIC_INCREMENTAL', undefined);
        await runFullAnalysis(
          main,
          { ...options, graphPublication: coordinated ? 'inline' : undefined },
          callbacks,
        );
        const before = await loadMeta(slot);
        const shared = resolveGraphPath(slot);
        expect(shared).not.toBe(own);
        expect(before?.graphPath).toBe(shared);
        expect(!!before?.graphGeneration).toBe(coordinated);
        await fs.writeFile(path.join(main, 'a.ts'), 'export function replacement() {}\n');
        const interrupted = new Error('stopped before updating the graph');
        const stop = coordinated
          ? vi.spyOn(adapter, 'deleteNodesForFiles').mockRejectedValueOnce(interrupted)
          : vi.spyOn(adapter, 'loadGraphToLbug').mockRejectedValueOnce(interrupted);
        const realRename = fs.rename;
        let installs = 0;
        const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
          if (to === own && String(from).startsWith(own + '.new.')) {
            installs++;
            if (!coordinated) throw Object.assign(new Error('blocked clone'), { code: 'EBUSY' });
          }
          await realRename(from, to);
        });
        const copy = vi.spyOn(fs, 'copyFile');
        try {
          await expect(runFullAnalysis(main, update, callbacks)).rejects.toBe(interrupted);
          expect(installs).toBe(1);
          expect(copy.mock.calls.filter(([from]) => from === own)).toEqual([]);
        } finally {
          stop.mockRestore();
          copy.mockRestore();
          rename.mockRestore();
        }
        expect(await loadMeta(slot)).toEqual(before);
        expect(resolveGraphPath(slot)).toBe(shared);
        expect(existsSync(own)).toBe(false);
        expect(readdirSync(slot).filter((name) => /^lbug\.(staging|new)\./.test(name))).toEqual([]);
        expect(
          await read(
            "MATCH (f:Function)-[r:CodeRelation]->(g:Function) WHERE r.type='CALLS' RETURN f.name AS source, g.name AS target",
          ),
        ).toEqual([{ source: 'a', target: 'b' }]);
        await adapter.closeLbug();
        await runFullAnalysis(main, update, callbacks);
        expect(await read('MATCH (f:Function) RETURN f.name AS n')).toEqual([{ n: 'replacement' }]);
      } finally {
        vi.unstubAllEnvs();
        await adapter.closeLbug();
      }
    },
    120_000,
  );

  it.skipIf(process.platform === 'win32').each(['publish', 'restore', 'low space'])(
    'opens the complete private graph while a shared promotion is waiting to install (%s)',
    async (outcome) => {
      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const { withLbugDb, executeQuery, closeLbug } =
        await import('../../src/core/lbug/lbug-adapter.js');
      const slot = layoutOf(main).checkoutSlot;
      const own = path.join(slot, 'lbug');
      const owner = { name: 'main', path: main, storagePath: slot };
      const read = async (file: string) => {
        const rows = await withLbugDb(
          file,
          () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
          { readOnly: true, skipFts: true },
          owner,
        );
        return rows.map((row) => row.n).sort();
      };
      const realRename = fs.rename;
      const realCopy = fs.copyFile;
      const observed: unknown[] = [];
      const inspect = async () => {
        observed.push(await read(resolveGraphPath(slot)).catch((error) => error));
        observed.push(await read(resolveGraphPath(slot)).catch((error) => error));
        await closeLbug();
        observed.push(await read(resolveGraphPath(slot)).catch((error) => error));
        await closeLbug();
      };
      const copy = vi.spyOn(fs, 'copyFile').mockImplementation(async (from, to, flags) => {
        if (from === own && String(to).includes('.publish-') && outcome === 'low space') {
          await inspect();
          throw Object.assign(new Error('shared snapshot full'), { code: 'ENOSPC' });
        }
        await realCopy(from, to, flags);
      });
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (path.basename(String(from)).startsWith('.publish-')) {
          await inspect();
          if (outcome === 'restore') throw new Error('failed shared promotion');
        }
        await realRename(from, to);
      });
      try {
        await runFullAnalysis(main, { skipAgentsMd: true, skipSkills: true }, { onProgress() {} });
        expect(resolveGraphPath(slot) === own).toBe(outcome !== 'publish');
        expect((await loadMeta(slot))?.incrementalInProgress).toBeUndefined();
        expect(observed).toEqual([
          ['a', 'b'],
          ['a', 'b'],
          ['a', 'b'],
        ]);
        expect(
          readdirSync(layoutOf(main).commitsDir).filter((name) => name.startsWith('.publish-')),
        ).toEqual([]);
        expect(await read(resolveGraphPath(slot))).toEqual(['a', 'b']);
      } finally {
        copy.mockRestore();
        rename.mockRestore();
        await closeLbug();
      }
    },
    90_000,
  );

  const interruptWindowsRebuild = async (blockRetirement: boolean) => {
    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    const adapter = await import('../../src/core/lbug/lbug-adapter.js');
    const { withLbugDb, executeQuery, closeLbug } = adapter;
    const manager = await import('../../src/storage/repo-manager.js');
    const save = manager.saveMeta;
    const platform = process.platform;
    const options = { skipAgentsMd: true, skipSkills: true };
    const callbacks = { onProgress() {} };
    try {
      vi.stubEnv('GITNEXUS_ATOMIC_WINDOWS_SWAP', undefined);
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const slot = layoutOf(main).checkoutSlot;
      const own = path.join(slot, 'lbug');
      const remove = adapter.wipeLbugDbFiles;
      const wipe = vi.spyOn(adapter, 'wipeLbugDbFiles').mockImplementation(async (file) => {
        if (blockRetirement && file === own && resolveGraphPath(slot) !== own)
          throw Object.assign(new Error('reader still active'), { code: 'EBUSY' });
        await remove(file);
      });
      try {
        await runFullAnalysis(main, options, callbacks);
      } finally {
        wipe.mockRestore();
      }
      const graph = resolveGraphPath(slot);
      expect(graph).not.toBe(own);
      const prior = await fs.readFile(graph);
      if (blockRetirement) expect((await fs.readFile(own)).equals(prior)).toBe(true);
      const owner = { name: 'main', path: main, storagePath: slot };
      const read = () =>
        withLbugDb(
          resolveGraphPath(slot),
          () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
          { readOnly: true, skipFts: true },
          owner,
        );
      await fs.writeFile(path.join(main, 'a.ts'), 'export function replacement() {}\n');
      for (const phase of ['full-rebuild', 'fts']) {
        const interrupted = new Error('interrupted ' + phase);
        const cache = vi.spyOn(adapter, 'loadCachedEmbeddings');
        const stop = vi.spyOn(manager, 'saveMeta').mockImplementation(async (dir, meta) => {
          await save(dir, meta);
          if (dir === slot && meta.incrementalInProgress?.phase === phase) throw interrupted;
        });
        try {
          await expect(runFullAnalysis(main, { ...options, force: true }, callbacks)).rejects.toBe(
            interrupted,
          );
          if (phase === 'full-rebuild') expect(cache).not.toHaveBeenCalled();
        } finally {
          stop.mockRestore();
          cache.mockRestore();
        }
        expect(resolveGraphPath(slot)).toBe(graph);
        if (phase === 'full-rebuild') {
          expect(existsSync(own)).toBe(blockRetirement);
          if (blockRetirement) expect((await fs.readFile(own)).equals(prior)).toBe(true);
        }
        expect(await fs.readFile(graph)).toEqual(prior);
        expect((await read()).map((row) => row.n).sort()).toEqual(['a', 'b']);
        await closeLbug();
      }
      await runFullAnalysis(main, options, callbacks);
      expect(resolveGraphPath(slot)).toBe(own);
      expect((await loadMeta(slot))?.incrementalInProgress).toBeUndefined();
      expect(await read()).toEqual([{ n: 'replacement' }]);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      vi.unstubAllEnvs();
      await closeLbug();
    }
  };

  it(
    'pins the Windows shared commit across interrupted private rebuilds',
    () => interruptWindowsRebuild(false),
    120_000,
  );
  it(
    'pins the Windows shared commit after a blocked private retirement',
    () => interruptWindowsRebuild(true),
    120_000,
  );

  it.skipIf(process.platform === 'win32')(
    'keeps the immutable graph when interrupted before a private swap',
    async () => {
      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const { withLbugDb, executeQuery, closeLbug } =
        await import('../../src/core/lbug/lbug-adapter.js');
      const options = { skipAgentsMd: true, skipSkills: true };
      const callbacks = { onProgress() {} };
      await runFullAnalysis(main, options, callbacks);
      const slot = layoutOf(main).checkoutSlot;
      const graph = resolveGraphPath(slot);
      const own = path.join(slot, 'lbug');
      expect(graph).not.toBe(own);
      await fs.writeFile(path.join(main, 'a.ts'), 'export function replacement() {}\n');
      const interrupted = new Error('interrupted before the private rename');
      const realRename = fs.rename;
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === own && String(from).startsWith(own + '.staging.')) throw interrupted;
        await realRename(from, to);
      });
      try {
        for (const attempt of [{ ...options, force: true }, options]) {
          await expect(runFullAnalysis(main, attempt, callbacks)).rejects.toBe(interrupted);
          expect(await loadMeta(slot)).toMatchObject({
            graphPath: graph,
            incrementalInProgress: { phase: 'full-rebuild' },
          });
          const rows = await withLbugDb(
            graph,
            () =>
              executeQuery(
                "MATCH (f:Function)-[r:CodeRelation]->(g:Function) WHERE r.type='CALLS' RETURN f.name AS source, g.name AS target",
              ),
            { readOnly: true, skipFts: true },
            { name: 'main', path: main, storagePath: slot },
          );
          expect(rows).toEqual([{ source: 'a', target: 'b' }]);
          await closeLbug();
        }
      } finally {
        rename.mockRestore();
        await closeLbug();
      }
      await runFullAnalysis(main, options, callbacks);
      expect(resolveGraphPath(slot)).toBe(own);
      expect((await loadMeta(slot))?.incrementalInProgress).toBeUndefined();
      try {
        expect(
          await withLbugDb(
            own,
            () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
            { readOnly: true, skipFts: true },
            { name: 'main', path: main, storagePath: slot },
          ),
        ).toEqual([{ n: 'replacement' }]);
      } finally {
        await closeLbug();
      }
    },
  );

  it
    .skipIf(process.platform === 'win32')
    .for(['private swap', 'private retry', 'new target', 'reuse target'])(
    'serves the completed graph after a failed final metadata save (%s)',
    async (mode, context) => {
      if (mode === 'private retry' && !(await supportsHardLinks(tmpHome.dbPath)))
        context.skip('Fixture filesystem cannot create hard links');
      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const { withLbugDb, closeLbug, executeQuery } =
        await import('../../src/core/lbug/lbug-adapter.js');
      const { acquireAnalysisSlotLock } = await import('../../src/storage/analysis-slot-lock.js');
      const layout = layoutOf(main);
      const slot = layout.checkoutSlot;
      const own = path.join(slot, 'lbug');
      const analyze = () =>
        runFullAnalysis(
          main,
          { force: true, skipAgentsMd: true, skipSkills: true },
          { onProgress() {} },
        );
      const change = (name: string) =>
        fs.writeFile(
          path.join(main, 'a.ts'),
          `export function ${name}() { return b(); }\nexport function b() { return 1; }\n`,
        );
      const privateGraph = mode.startsWith('private');
      const prepareInitialGraph = async () => {
        let interrupted: RepoMeta | undefined;
        if (privateGraph) {
          await change('first');
          await analyze();
          const stalled = path.join(tmpHome.dbPath, 'stalled');
          if (mode === 'private retry') await fs.copyFile(own, stalled);
          await change('completed');
          await analyze();
          expect((await loadMeta(slot))?.graphPath).toBeUndefined();
          if (mode === 'private retry') {
            // An interrupted writer left both its stage and the preceding
            // graph in place. The following rebuild will replace the live name.
            const { randomUUID } = await import('node:crypto');
            const { captureSwapInputs } = await import('../../src/core/lbug/db-identity.js');
            const prior = await loadMeta(slot);
            if (!prior) throw new Error('Missing published graph');
            const id = randomUUID();
            const stage = own + '.staging.' + id;
            await fs.rename(stalled, stage);
            await fs.link(own, stage + '.previous');
            const inputs = await captureSwapInputs(stage, own, true);
            if (!inputs) throw new Error('Missing swap inputs');
            interrupted = {
              ...prior,
              incrementalInProgress: {
                phase: 'full-rebuild',
                startedAt: Date.now(),
                toWriteCount: 0,
                writePlan: 'staging',
                stagedSwap: { version: 1, id, inputs },
              },
            };
            await saveMeta(slot, interrupted);
          }
          await change('unpublished');
        } else if (mode === 'reuse target') {
          await analyze();
          expect(resolveGraphPath(slot)).not.toBe(own);
          expect(await ensurePrivateSharedGraph(slot, () => {})).toBe(true);
          expect(resolveGraphPath(slot)).toBe(own);
        }
        return interrupted;
      };
      const interrupted = await prepareInitialGraph();

      const failure = new Error('failed final metadata save');
      const realRename = fs.rename;
      let installed = false;
      const read = async () => {
        const owner = (await listRegisteredRepos({ validate: true })).find(
          (row) => row.path === main,
        );
        if (!owner) throw new Error('Missing registered graph after interrupted publication');
        return withLbugDb(
          resolveGraphPath(slot),
          () =>
            executeQuery(
              "MATCH (f:Function)-[r:CodeRelation]->(g:Function) WHERE r.type='CALLS' RETURN f.name AS source, g.name AS target",
            ),
          { readOnly: true, skipFts: true },
          owner,
        );
      };
      const observed: unknown[] = [];
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === path.join(slot, 'gitnexus.json')) {
          const next = JSON.parse(await fs.readFile(from, 'utf8')) as RepoMeta;
          if (!next.incrementalInProgress && (privateGraph ? installed : next.graphPath))
            throw failure;
        }
        const swapping = to === own && String(from).startsWith(own + '.staging.');
        if (swapping && privateGraph) observed.push(await read().catch((error) => error));
        await realRename(from, to);
        if (swapping) installed = true;
        if (swapping && privateGraph) observed.push(await read().catch((error) => error));
      });
      try {
        if (mode === 'reuse target') {
          const lock = await acquireAnalysisSlotLock(slot);
          try {
            await expect(
              publishSharedGraph(layout, main, git(main, 'rev-parse', 'HEAD'), () => {}),
            ).rejects.toBe(failure);
          } finally {
            lock.release();
          }
        } else await expect(analyze()).rejects.toBe(failure);
      } finally {
        rename.mockRestore();
        await closeLbug();
      }
      expect((await loadMeta(slot))?.incrementalInProgress).toBeDefined();
      expect(existsSync(own)).toBe(privateGraph);
      if (!privateGraph) expect(await listCommitDirs(layout)).toHaveLength(1);
      try {
        const rows = [{ source: privateGraph ? 'completed' : 'a', target: 'b' }];
        observed.push(await read().catch((error) => error));
        expect(observed).toEqual(privateGraph ? [rows, rows, rows] : [rows]);
        if (mode === 'new target') {
          // Retry the failed promotion through the coordinated publisher.
          // A second interruption must leave the same certified commit.
          const { resolveAnalysisResourceBudget } =
            await import('../../src/core/analysis-resource-budget.js');
          const options = {
            graphPublication: 'inline' as const,
            skipAgentsMd: true,
            skipSkills: true,
            resources: resolveAnalysisResourceBudget({
              effectiveMemoryBytes: 4 * 1024 ** 3,
              availableCpus: 2,
              totalMb: 2048,
              workers: 1,
              graphPoolBytes: 256 * 1024 ** 2,
              modelMemoryMb: 0,
            }),
          };
          const before = await loadMeta(slot);
          expect(before?.incrementalInProgress?.phase).toBe('shared-publication');
          await closeLbug();
          await change('resumed');
          const stop = new Error('interrupted inline recovery');
          const interruptedRun = await runFullAnalysis(main, options, {
            onProgress(phase) {
              if (phase === 'parsing') throw stop;
            },
          }).catch((error: unknown) => error);
          // The pipeline adds phase context and preserves the original error.
          expect(interruptedRun).toBeInstanceOf(Error);
          expect((interruptedRun as Error).cause).toBe(stop);
          expect(resolveGraphPath(slot)).toBe(before?.graphPath);
          expect((await loadMeta(slot))?.incrementalInProgress).toEqual(
            before?.incrementalInProgress,
          );
          expect(await read()).toEqual(rows);
          await closeLbug();
          await runFullAnalysis(main, options, { onProgress() {} });
          expect(await read()).toEqual([{ source: 'resumed', target: 'b' }]);
        }
        if (interrupted) {
          const current = await loadMeta(slot);
          if (!current) throw new Error('Missing recovery marker');
          await closeLbug();
          await saveMeta(slot, interrupted);
          await expect(read()).rejects.toThrow(/interrupted|incomplete/);
          await saveMeta(slot, current);
          (await acquireAnalysisSlotLock(slot)).release();
          expect(await read()).toEqual(rows);
          await closeLbug();
          await analyze();
          expect(await read()).toEqual([{ source: 'unpublished', target: 'b' }]);
          expect(readdirSync(slot).filter((file) => file.startsWith('lbug.staging.'))).toEqual([]);
        }
      } finally {
        await closeLbug();
      }
    },
  );

  it.skipIf(process.platform === 'win32').each(['immutable', 'private'])(
    'keeps a cold reader on the published %s graph when staged COPY fails',
    async (kind) => {
      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const { withLbugDb, executeQuery, closeLbug } =
        await import('../../src/core/lbug/lbug-adapter.js');
      const file = path.join(main, 'a.ts');
      if (kind === 'private') await fs.appendFile(file, '// local edit\n');
      const options = { skipAgentsMd: true, skipSkills: true };
      await runFullAnalysis(main, options, { onProgress: () => {} });
      const slot = layoutOf(main).checkoutSlot;
      const graph = resolveGraphPath(slot);
      const meta = await loadMeta(slot);
      expect(Boolean(meta?.graphPath)).toBe(kind === 'immutable');
      await fs.writeFile(file, 'export function changed() { return 2; }\n');
      const interrupted = new Error('interrupted staged COPY');
      await expect(
        runFullAnalysis(
          main,
          { ...options, force: true },
          {
            onProgress(phase, percent) {
              if (
                phase === 'lbug' &&
                percent >= 65 &&
                readdirSync(slot).some((name) => name.startsWith('lbug.staging.'))
              )
                throw interrupted;
            },
          },
        ),
      ).rejects.toBe(interrupted);
      expect(resolveGraphPath(slot)).toBe(graph);
      expect(await loadMeta(slot)).toEqual(meta);
      const owner = (await listRegisteredRepos({ validate: true })).find(
        (row) => row.path === main,
      );
      if (!owner) throw new Error('Missing checkout registration after staged COPY');
      try {
        const result = await withLbugDb(
          graph,
          () => executeQuery('MATCH (f:Function) RETURN f.name AS n'),
          { readOnly: true, skipFts: true },
          owner,
        );
        expect(result.map((row) => row.n).sort()).toEqual(['a', 'b']);
      } finally {
        await closeLbug();
      }
    },
  );

  it('Covers AE1: three clean worktrees at one commit share one commit graph', async () => {
    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    const results = [];
    for (const checkout of [main, wtA, wtB]) {
      results.push(await runFullAnalysis(checkout, {}, { onProgress: () => {} }));
    }

    const layout = layoutOf(main);
    const commitDirs = await listCommitDirs(layout);
    expect(commitDirs).toHaveLength(1);
    const graph = path.join(layout.commitsDir, commitDirs[0], 'lbug');

    for (const checkout of [main, wtA, wtB]) {
      const slot = layoutOf(checkout).checkoutSlot;
      expect(getStoragePaths(checkout, undefined, slot).lbugPath).toBe(graph);
      expect(existsSync(path.join(slot, 'lbug'))).toBe(false);
      // The pre-existing repository-local index location is never written.
      expect(existsSync(path.join(checkout, '.gitnexus', 'lbug'))).toBe(false);
    }
    // Siblings after the first reuse the published graph without a pipeline run.
    expect(results.map((r) => r.alreadyUpToDate === true)).toEqual([false, true, true]);

    const registered = await listRegisteredRepos();
    for (const checkout of [main, wtA, wtB]) {
      const entry = registered.find((e) => e.path === checkout);
      expect(entry?.storagePath).toBe(layoutOf(checkout).checkoutSlot);
    }
  }, 180_000);

  it.each(['expired', 'missing'] as const)(
    'keeps a healthy private graph after edit/revert when the shared receipt is %s',
    async (kind) => {
      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const options = { skipAgentsMd: true, skipSkills: true };
      const callbacks = { onProgress: () => {} };
      await runFullAnalysis(main, options, callbacks);
      await runFullAnalysis(wtA, options, callbacks); // A reader keeps the shared copy alive.
      const slot = layoutOf(main).checkoutSlot;
      const before = await loadMeta(slot);
      assert(before?.graphCompaction);
      const sharedGraph = resolveGraphPath(slot, before);
      const sharedMeta = await loadMeta(path.dirname(sharedGraph));
      assert(sharedMeta?.graphCompaction);
      const due =
        kind === 'missing'
          ? undefined
          : { ...sharedMeta.graphCompaction, incrementalWrites: MAX_INCREMENTAL_WRITES };
      await saveMeta(path.dirname(sharedGraph), { ...sharedMeta, graphCompaction: due });
      await saveMeta(slot, { ...before, graphCompaction: due });

      const result = await runFullAnalysis(main, options, callbacks);
      expect(result.incrementalStats?.writeMode).toBe('full');
      const compacted = await loadMeta(slot);
      assert(compacted);
      const compactGraph = resolveGraphPath(slot, compacted);
      expect(compactGraph).toBe(path.join(slot, 'lbug'));
      expect(compacted.graphCompaction).toEqual({
        version: 1,
        compactBytes: (await fs.stat(compactGraph)).size,
        incrementalWrites: 0,
      });
      expect((await loadMeta(path.dirname(sharedGraph)))?.graphCompaction).toEqual(due);
      expect((await runFullAnalysis(main, options, callbacks)).alreadyUpToDate).toBe(true);
      const reused = await loadMeta(slot);
      assert(reused);
      expect(resolveGraphPath(slot, reused)).toBe(compactGraph);
      const source = await fs.readFile(path.join(main, 'a.ts'), 'utf8');
      for (const text of [source + '\n// dirty edit\n', source]) {
        await fs.writeFile(path.join(main, 'a.ts'), text);
        const edited = await runFullAnalysis(main, options, callbacks);
        expect(edited.incrementalStats?.writeMode).toBe('incremental');
        const meta = await loadMeta(slot);
        assert(meta);
        expect(resolveGraphPath(slot, meta)).toBe(compactGraph);
      }
      expect((await loadMeta(slot))?.graphCompaction?.incrementalWrites).toBe(2);
      expect((await runFullAnalysis(main, options, callbacks)).alreadyUpToDate).toBe(true);
    },
    120_000,
  );

  it('uses the shared physical file receipt when reusing an existing commit graph', async () => {
    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    const options = { skipAgentsMd: true, skipSkills: true };
    await runFullAnalysis(main, options, { onProgress: () => {} });
    const slot = layoutOf(main).checkoutSlot;
    const before = await loadMeta(slot);
    assert(before?.graphCompaction);
    await saveMeta(slot, {
      ...before,
      graphCompaction: { ...before.graphCompaction, incrementalWrites: 7 },
    });
    expect((await runFullAnalysis(main, options, { onProgress: () => {} })).alreadyUpToDate).toBe(
      true,
    );
    expect((await loadMeta(slot))?.graphCompaction).toEqual(before.graphCompaction);
  }, 120_000);

  it('reports a checkout that reads a commit graph as indexed', async () => {
    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    await runFullAnalysis(wtA, {}, { onProgress: () => {} });
    await runFullAnalysis(wtB, {}, { onProgress: () => {} });
    const slot = layoutOf(wtB).checkoutSlot;
    expect(existsSync(path.join(slot, 'lbug'))).toBe(false);

    const { inspectRegisteredStorage } = await import('../../src/storage/storage-resolver.js');
    const inspection = await inspectRegisteredStorage({ path: wtB, storagePath: slot });
    expect(inspection).toMatchObject({ state: 'owned', hasCodeIndexDB: true });
    const validated = await listRegisteredRepos({ validate: true });
    expect(validated.map((e) => e.path)).toEqual(expect.arrayContaining([wtA, wtB]));
  }, 180_000);

  it('Covers AE1: MCP opens one database for three checkouts on one commit graph', async () => {
    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    for (const checkout of [main, wtA, wtB]) {
      await runFullAnalysis(checkout, {}, { onProgress: () => {} });
    }
    const graphs = [main, wtA, wtB].map(
      (c) => getStoragePaths(c, undefined, layoutOf(c).checkoutSlot).lbugPath,
    );
    expect(new Set(graphs).size).toBe(1);

    const { initLbug, closeLbug } = await import('../../src/core/lbug/pool-adapter.js');
    const savedTrace = process.env.GITNEXUS_POOL_RSS_TRACE;
    process.env.GITNEXUS_POOL_RSS_TRACE = '1';
    const traces: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (String(chunk).startsWith('[pool-rss]')) traces.push(String(chunk));
      return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    try {
      for (const [i, graph] of graphs.entries()) await initLbug(`shared-${i}`, graph);
    } finally {
      process.stderr.write = write;
      if (savedTrace === undefined) delete process.env.GITNEXUS_POOL_RSS_TRACE;
      else process.env.GITNEXUS_POOL_RSS_TRACE = savedTrace;
      await closeLbug();
    }
    const last = traces.filter((t) => t.includes(' init ')).pop();
    expect(last).toMatch(/pool=3 dbCache=1 /);
  }, 240_000);

  it('serves a sibling the same relative file paths from the shared graph', async () => {
    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    await runFullAnalysis(wtA, {}, { onProgress: () => {} });
    await runFullAnalysis(wtB, {}, { onProgress: () => {} });

    const lbug = (await import('@ladybugdb/core')).default;
    const graph = getStoragePaths(wtB, undefined, layoutOf(wtB).checkoutSlot).lbugPath;
    const db = new lbug.Database(graph, 0, true, true);
    const conn = new lbug.Connection(db);
    let rows: { p: string }[];
    try {
      const result = await conn.query('MATCH (f:File) RETURN f.filePath AS p ORDER BY p');
      if (Array.isArray(result)) throw new Error('Expected a single query result');
      rows = (await result.getAll()) as { p: string }[];
    } finally {
      await conn.close();
      await db.close();
    }
    expect(rows.map((r) => r.p)).toEqual(['a.ts']);
  }, 180_000);

  it('publishes a new commit graph when a clean worktree moves to a new commit', async () => {
    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    await runFullAnalysis(wtA, {}, { onProgress: () => {} });
    await fs.writeFile(path.join(wtA, 'c.ts'), 'export const c = 3;\n');
    commitAll(wtA, 'c');
    await runFullAnalysis(wtA, {}, { onProgress: () => {} });

    const layout = layoutOf(wtA);
    const head = git(wtA, 'rev-parse', 'HEAD');
    const meta = await loadMeta(layout.checkoutSlot);
    expect(meta?.lastCommit).toBe(head);
    expect(meta?.graphPath).toBe(
      path.join(commitGraphDir(layout, head, featureKeyOf(meta as RepoMeta)), 'lbug'),
    );
    // The previous commit's graph is no longer referenced and is reclaimed at once.
    expect(await listCommitDirs(layout)).toEqual([
      path.basename(path.dirname(meta?.graphPath as string)),
    ]);
  }, 180_000);

  it('never publishes a graph that was built from uncommitted edits', async () => {
    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    await fs.writeFile(path.join(wtA, 'a.ts'), 'export function uncommitted() { return 9; }\n');
    await runFullAnalysis(wtA, {}, { onProgress: () => {} });

    const layout = layoutOf(wtA);
    expect(await listCommitDirs(layout)).toEqual([]);
    expect(existsSync(path.join(layout.checkoutSlot, 'lbug'))).toBe(true);

    git(wtA, 'checkout', '--', 'a.ts');
    await runFullAnalysis(wtA, {}, { onProgress: () => {} });

    const meta = await loadMeta(layout.checkoutSlot);
    expect(meta?.indexCoverage?.dirtyPaths).toEqual([]);
    expect(await listCommitDirs(layout)).toEqual([
      path.basename(path.dirname(meta?.graphPath as string)),
    ]);
    expect(existsSync(path.join(layout.checkoutSlot, 'lbug'))).toBe(false);
  }, 180_000);
});

describe('featureKeyOf', () => {
  const base: RepoMeta = {
    repoPath: '/a',
    storagePath: '/a/.gitnexus',
    lastCommit: 'abc1234',
    indexedAt: '2026-01-01T00:00:00.000Z',
    schemaFingerprint: 'fp1',
    analysisFeatures: { x: 1 },
  };

  it('shares equivalent process coverage across runs and keeps the limits and counters', () => {
    // Only an automatic process limit can vary without invalidating the budget stamp.
    const budget = resolveProcessDetectionBudget({}, {});
    const first = processCoverageFor(budget);
    const second = processCoverageFor(budget);
    const key = featureKeyOf({ ...base, ...first });
    second.processGraphGeneration.id = 'b'.repeat(32);
    expect(featureKeyOf({ ...base, ...second })).not.toBe(key);

    const { coverage } = second.processDetection;
    coverage.generation = second.processGraphGeneration.id;
    expect(featureKeyOf({ ...base, ...second })).toBe(key);
    expect(coverage.generation).toBe('b'.repeat(32));

    coverage.effectiveLimits.maxProcesses++;
    coverage.effectiveLimits.maxProcessTraces += 2;
    expect(processDetectionCoverageStatus(second).status).toBe('complete');
    expect(featureKeyOf({ ...base, ...second })).not.toBe(key);
    coverage.effectiveLimits = first.processDetection.coverage.effectiveLimits;
    coverage.truncation.truncated = true;
    coverage.truncation.tracesDepthCapped = 1;
    expect(processDetectionCoverageStatus(second).status).toBe('incomplete');
    expect(featureKeyOf({ ...base, ...second })).not.toBe(key);
  });

  it('ignores per-checkout and per-run fields', () => {
    expect(
      featureKeyOf({
        ...base,
        repoPath: '/b',
        storagePath: '/b/.gitnexus',
        indexedAt: '2027-01-01T00:00:00.000Z',
        lastCommit: 'def5678',
        branch: 'feature',
        fileHashes: { 'a.ts': 'h' },
        stats: { nodes: 9 },
        graphCompaction: { version: 1, compactBytes: 1024, incrementalWrites: 7 },
      }),
    ).toBe(featureKeyOf(base));
  });

  it('is independent of key order', () => {
    const reordered = Object.fromEntries(Object.entries(base).reverse()) as RepoMeta;
    expect(featureKeyOf(reordered)).toBe(featureKeyOf(base));
  });

  it.each([
    ['schema fingerprint', { schemaFingerprint: 'fp2' }],
    ['analysis features', { analysisFeatures: { x: 2 } }],
    ['PDG layer', { pdg: {} as RepoMeta['pdg'] }],
    ['content retention', { contentRetention: 'none' as const }],
    ['embeddings present', { stats: { embeddings: 3 } }],
  ])('changes with %s', (_label, delta) => {
    expect(featureKeyOf({ ...base, ...delta })).not.toBe(featureKeyOf(base));
  });
});

describe('publishSharedGraph race (#3352)', () => {
  let tmpHome: Awaited<ReturnType<typeof createTempDir>>;
  let tmpRepo: Awaited<ReturnType<typeof createTempDir>>;
  let savedHome: string | undefined;

  beforeEach(async () => {
    tmpHome = await createTempDir('gitnexus-test-shared-race-home-');
    tmpRepo = await createTempDir('gitnexus-test-shared-race-repo-');
    savedHome = process.env.GITNEXUS_HOME;
    process.env.GITNEXUS_HOME = tmpHome.dbPath;
  });

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.GITNEXUS_HOME;
    else process.env.GITNEXUS_HOME = savedHome;
    await tmpRepo.cleanup();
    await tmpHome.cleanup();
  });

  const setup = async (): Promise<{ checkouts: string[]; head: string }> => {
    const root = await fs.realpath(tmpRepo.dbPath);
    const main = path.join(root, 'main');
    await fs.mkdir(main);
    git(main, 'init', '-q', '-b', 'main');
    await fs.writeFile(path.join(main, 'a.ts'), 'export const a = 1;\n');
    commitAll(main, 'init');
    const wt = path.join(root, 'wt');
    git(main, 'worktree', 'add', '-q', '-b', 'wt', wt);
    const head = git(main, 'rev-parse', 'HEAD');
    for (const checkout of [main, wt]) {
      const slot = layoutOf(checkout).checkoutSlot;
      await fs.mkdir(slot, { recursive: true });
      await fs.writeFile(path.join(slot, 'lbug'), `graph from ${checkout}`);
      await saveMeta(slot, {
        repoPath: checkout,
        storagePath: slot,
        lastCommit: head,
        indexedAt: new Date().toISOString(),
        parseCacheIdentity: { base: (await runtimeParseIdentity()).base },
      });
    }
    return { checkouts: [main, wt], head };
  };

  it.each(['new target', 'reuse target', 'failed install'])(
    'protects the owned graph at a shared handoff (%s)',
    async (mode) => {
      const {
        checkouts: [main, other],
        head,
      } = await setup();
      const layout = layoutOf(main),
        slot = layout.checkoutSlot;
      const own = path.join(slot, 'lbug');
      if (mode === 'reuse target') await publishSharedGraph(layoutOf(other), other, head, () => {});
      const realRename = fs.rename,
        realRemove = fs.rm;
      const gaps: (RepoMeta | null)[] = [];
      const inspect = async () => {
        gaps.push(await loadMeta(slot));
      };
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (mode === 'failed install' && path.basename(String(from)).startsWith('.publish-'))
          throw Error('controlled promotion failure');
        await realRename(from, to);
        if (from === own) await inspect();
      });
      const remove = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
        await realRemove(file, options);
        if (file === own) await inspect();
      });
      try {
        await publishSharedGraph(layout, main, head, () => {});
      } finally {
        rename.mockRestore();
        remove.mockRestore();
      }
      const after = await loadMeta(slot);
      if (mode === 'failed install') {
        expect(gaps).toEqual([]);
        expect(after?.incrementalInProgress).toBeUndefined();
        expect(after?.graphPath).toBeUndefined();
        expect(await fs.readFile(own, 'utf8')).toBe(`graph from ${main}`);
        return;
      }
      expect(gaps).toHaveLength(1);
      const [during] = gaps;
      expect(during?.repoPath).toBe(main);
      if (process.platform === 'win32') {
        expect(during?.graphPath).toBe(after?.graphPath);
        expect(during?.graphPath).toBeTruthy();
        expect(during?.incrementalInProgress).toBeUndefined();
        expect(existsSync(own)).toBe(false);
        return;
      }
      expect(during?.incrementalInProgress).toBeDefined();
      expect(after?.incrementalInProgress).toBeUndefined();
      expect(existsSync(own)).toBe(false);
      expect(after?.graphPath).toBeTruthy();
    },
  );

  it('retains the staging copy when installation fails after the private name disappears', async () => {
    const {
      checkouts: [main],
      head,
    } = await setup();
    const layout = layoutOf(main);
    const slot = layout.checkoutSlot;
    const own = path.join(slot, 'lbug');
    const meta = (await loadMeta(slot)) as RepoMeta;
    const target = commitGraphDir(layout, head, featureKeyOf(meta));
    const realRename = fs.rename;
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === target) {
        // Model losing the private name after staging has captured its contents.
        await fs.unlink(own);
        throw new Error('controlled installation failure');
      }
      return realRename(from, to);
    });
    try {
      await publishSharedGraph(layout, main, head, () => {});
    } finally {
      rename.mockRestore();
    }
    expect(existsSync(own)).toBe(false);
    expect(existsSync(target)).toBe(false);
    const stages = (await fs.readdir(layout.commitsDir)).filter((name) =>
      name.startsWith('.publish-'),
    );
    expect(stages).toHaveLength(1);
    const retained = path.join(layout.commitsDir, stages[0], 'lbug');
    expect(await fs.readFile(retained, 'utf8')).toBe(`graph from ${main}`);
  });

  it.skipIf(process.platform === 'win32').each(['new', 'reused'])(
    'keeps the private publication when the %s commit cannot be verified',
    async (mode) => {
      const {
        checkouts: [main, other],
        head,
      } = await setup();
      const layout = layoutOf(main);
      const slot = layout.checkoutSlot;
      const own = path.join(slot, 'lbug');
      if (mode === 'reused') await publishSharedGraph(layoutOf(other), other, head, () => {});
      const identities = await import('../../src/core/lbug/db-identity.js');
      const inspect = identities.capturePrivateGraph;
      const stat = vi
        .spyOn(identities, 'capturePrivateGraph')
        .mockImplementation(async (file) =>
          file.startsWith(layout.commitsDir + path.sep) ? undefined : inspect(file),
        );
      try {
        await publishSharedGraph(layout, main, head, () => {});
        expect(
          stat.mock.calls.some(([file]) => file.startsWith(layout.commitsDir + path.sep)),
        ).toBe(true);
      } finally {
        stat.mockRestore();
      }
      const after = await loadMeta(slot);
      expect(after?.incrementalInProgress).toBeUndefined();
      expect(after?.graphPath).toBeUndefined();
      expect(await fs.readFile(own, 'utf8')).toBe(`graph from ${main}`);
      await publishSharedGraph(layout, main, head, () => {});
      expect((await loadMeta(slot))?.graphPath).toBeTruthy();
      expect(existsSync(own)).toBe(false);
    },
  );

  it.each(['main', 'custom-alias'])(
    'preserves explicit registry name %s after shared-store registration',
    async (registryName) => {
      const { checkouts, head } = await setup();
      const [main] = checkouts;
      const layout = layoutOf(main);
      const meta = await loadMeta(layout.checkoutSlot);
      if (!meta) throw new Error('Shared-store fixture is missing metadata');
      git(main, 'remote', 'add', 'origin', 'https://example.com/team/remote-name.git');
      await registerRepo(main, meta, { name: registryName, storagePath: layout.checkoutSlot });

      await publishSharedGraph(layout, main, head, () => {}, { name: registryName });

      const entry = (await listRegisteredRepos()).find((repo) => repo.path === main);
      expect(entry?.name).toBe(registryName);
      expect(entry?.storagePath).toBe(layout.checkoutSlot);
    },
  );

  it('keeps an explicitly permitted duplicate name through shared publication', async () => {
    const { checkouts, head } = await setup();
    for (const checkout of checkouts) {
      const slot = layoutOf(checkout).checkoutSlot;
      const meta = await loadMeta(slot);
      if (!meta) throw new Error('Shared-store fixture is missing metadata');
      await registerRepo(checkout, meta, {
        name: 'shared-alias',
        allowDuplicateName: true,
        storagePath: slot,
      });
    }

    const checkout = checkouts[1];
    await publishSharedGraph(layoutOf(checkout), checkout, head, () => {}, {
      name: 'shared-alias',
      allowDuplicateName: true,
    });

    const entry = (await listRegisteredRepos()).find((repo) => repo.path === checkout);
    expect(entry?.name).toBe('shared-alias');
  });

  it('Covers AE6: two checkouts publishing one new commit produce exactly one graph', async () => {
    const { checkouts } = await setup();
    await Promise.all(
      checkouts.map((c) =>
        publishSharedGraph(layoutOf(c), c, git(c, 'rev-parse', 'HEAD'), () => {}),
      ),
    );
    const layout = layoutOf(checkouts[0]);
    expect(await listCommitDirs(layout)).toHaveLength(1);
    const pointers = await Promise.all(
      checkouts.map(async (c) => (await loadMeta(layoutOf(c).checkoutSlot))?.graphPath),
    );
    expect(new Set(pointers).size).toBe(1);
    for (const c of checkouts) {
      expect(existsSync(path.join(layoutOf(c).checkoutSlot, 'lbug'))).toBe(false);
    }
  });

  it('keeps a private graph whose sidecars are not consolidated', async () => {
    const { checkouts, head } = await setup();
    const [main] = checkouts;
    const slot = layoutOf(main).checkoutSlot;
    await fs.writeFile(path.join(slot, 'lbug.wal'), 'pending');
    await publishSharedGraph(layoutOf(main), main, head, () => {});
    expect(await listCommitDirs(layoutOf(main))).toEqual([]);
    expect(existsSync(path.join(slot, 'lbug'))).toBe(true);
    expect((await loadMeta(slot))?.graphPath).toBeUndefined();
  });

  it('keeps a dirty checkout private', async () => {
    const { checkouts, head } = await setup();
    const [main] = checkouts;
    await fs.writeFile(path.join(main, 'a.ts'), 'export const a = 2;\n');
    await publishSharedGraph(layoutOf(main), main, head, () => {});
    expect(await listCommitDirs(layoutOf(main))).toEqual([]);
    expect(existsSync(path.join(layoutOf(main).checkoutSlot, 'lbug'))).toBe(true);
  });

  // #3374: `git status` is clean in a sparse checkout, but the graph lacks the
  // files the checkout leaves out.
  it('keeps a checkout that hides committed files private', async () => {
    const { checkouts, head } = await setup();
    const [main] = checkouts;
    git(main, 'update-index', '--skip-worktree', '--', 'a.ts');
    await fs.rm(path.join(main, 'a.ts'));
    await publishSharedGraph(layoutOf(main), main, head, () => {});
    expect(await listCommitDirs(layoutOf(main))).toEqual([]);
    expect(existsSync(path.join(layoutOf(main).checkoutSlot, 'lbug'))).toBe(true);
  });

  /** Fail every rename onto one of `blocked`; others run for real. */
  const blockRenamesOnto = (blocked: ReadonlySet<string>) => {
    const realRename = fs.rename.bind(fs);
    return vi
      .spyOn(fs, 'rename')
      .mockImplementation((from, to) =>
        blocked.has(String(to))
          ? Promise.reject(Object.assign(new Error('rename blocked'), { code: 'EIO' }))
          : realRename(from, to),
      );
  };

  // #3374: the snapshot stays in the private slot during installation.
  it('needs no restore rename after a blocked installation', async () => {
    const { checkouts, head } = await setup();
    const [main] = checkouts;
    const layout = layoutOf(main);
    const slot = layout.checkoutSlot;
    const meta = (await loadMeta(slot)) as RepoMeta;
    const target = commitGraphDir(layout, head, featureKeyOf(meta));
    const own = path.join(slot, 'lbug');
    const spy = blockRenamesOnto(new Set([target, own]));
    try {
      await publishSharedGraph(layout, main, head, () => {});
      expect(spy).toHaveBeenCalledWith(expect.any(String), target);
      expect(spy).not.toHaveBeenCalledWith(expect.any(String), own);
    } finally {
      spy.mockRestore();
    }
    const staging = (await fs.readdir(layout.commitsDir)).filter((n) => n.startsWith('.publish-'));
    expect(staging).toEqual([]);
    expect(await fs.readFile(path.join(slot, 'lbug'), 'utf-8')).toBe(`graph from ${main}`);
    expect(await listCommitDirs(layout)).toEqual([]);
    expect((await loadMeta(slot))?.graphPath).toBeUndefined();
  });

  it('drops the staging dir when the graph never left the slot', async () => {
    const { checkouts, head } = await setup();
    const [main] = checkouts;
    const layout = layoutOf(main);
    const slot = layout.checkoutSlot;
    const meta = (await loadMeta(slot)) as RepoMeta;
    const target = commitGraphDir(layout, head, featureKeyOf(meta));
    const spy = blockRenamesOnto(new Set([target]));
    try {
      await publishSharedGraph(layout, main, head, () => {});
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readdir(layout.commitsDir)).toEqual([]);
    expect(await fs.readFile(path.join(slot, 'lbug'), 'utf-8')).toBe(`graph from ${main}`);
  });

  const seedFreshSlot = async (checkout: string): Promise<RepoMeta | null> => {
    const layout = layoutOf(checkout);
    await fs.rm(layout.checkoutSlot, { recursive: true, force: true });
    await seedSharedSlot(layout, checkout, () => {});
    return loadMeta(layout.checkoutSlot);
  };

  it.skipIf(process.platform === 'win32').for(['pointer', 'metadata', 'replaced', 'foreign link'])(
    'recovers only the named graph installed by an interrupted publication (%s)',
    async (phase, context) => {
      const {
        checkouts: [main, other],
        head,
      } = await setup();
      const layout = layoutOf(main);
      // Keep copy fallback coverage on mounts without hard links.
      if (!(await supportsHardLinks(layout.checkoutSlot)))
        context.skip('Fixture filesystem cannot create hard links');
      const slot = layout.checkoutSlot;
      const meta = await loadMeta(slot);
      if (!meta) throw new Error('Missing private generation');
      const generation = 'lbug.generation.' + 'a'.repeat(32);
      const own = path.join(slot, generation);
      await fs.rename(path.join(slot, 'lbug'), own);
      await saveMeta(slot, { ...meta, graphPath: generation });
      const target = commitGraphDir(layout, head, featureKeyOf(meta));
      const shared = path.join(target, 'lbug');
      const original = fs.rename;
      const afterPointer = phase !== 'metadata';
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (!afterPointer && to === path.join(target, 'gitnexus.json'))
          throw new Error('interrupted publication');
        await original(from, to);
        if (afterPointer && to === path.join(slot, 'gitnexus.json') && existsSync(shared))
          throw new Error('interrupted publication');
      });
      const publish = () => publishSharedGraph(layout, main, head, () => {});
      try {
        await expect(publish()).rejects.toThrow('interrupted publication');
      } finally {
        rename.mockRestore();
      }
      expect(resolveGraphPath(slot)).toBe(shared);
      expect(await loadMeta(target)).toBeNull();
      expect(existsSync(own)).toBe(afterPointer);
      expect((await seedFreshSlot(other))?.graphPath).toBeUndefined();
      if (phase === 'replaced') {
        await fs.rename(shared, shared + '.old');
        await fs.writeFile(shared, 'replacement');
      }
      if (phase === 'foreign link') await fs.link(shared, own + '.extra');
      await publish();
      if (phase === 'replaced' || phase === 'foreign link') {
        expect(await loadMeta(target)).toBeNull();
        expect(await fs.readFile(own, 'utf8')).toBe('graph from ' + main);
        return;
      }
      expect(await loadMeta(target)).toMatchObject({ lastCommit: head });
      expect(existsSync(own)).toBe(false);
      expect((await fs.stat(shared)).nlink).toBe(1);
      expect((await seedFreshSlot(other))?.graphPath).toBe(shared);
    },
  );

  it.skipIf(process.platform === 'win32').for(['publish', 'interrupted', 'no links'])(
    'keeps a named private generation available until commit installation (%s)',
    async (mode, context) => {
      const {
        checkouts: [main, other],
        head,
      } = await setup();
      const layout = layoutOf(main);
      // Keep copy fallback coverage on mounts without hard links.
      if (mode !== 'no links' && !(await supportsHardLinks(layout.checkoutSlot)))
        context.skip('Fixture filesystem cannot create hard links');
      const slot = layout.checkoutSlot;
      const meta = await loadMeta(slot);
      if (!meta) throw new Error('Missing private graph metadata');
      const generation = 'lbug.generation.' + 'b'.repeat(32);
      const own = path.join(slot, generation);
      await fs.rename(path.join(slot, 'lbug'), own);
      await saveMeta(slot, { ...meta, graphPath: generation });
      const before = await fs.stat(own);
      const target = commitGraphDir(layout, head, featureKeyOf(meta));
      const shared = path.join(target, 'lbug');
      const original = fs.rename;
      const observed: string[] = [];
      const link = vi.spyOn(fs, 'link');
      if (mode === 'no links')
        link.mockRejectedValue(Object.assign(new Error('no links'), { code: 'ENOTSUP' }));
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === target) observed.push(await fs.readFile(resolveGraphPath(slot), 'utf8'));
        if (to === path.join(slot, 'gitnexus.json') && existsSync(shared)) {
          observed.push(await fs.readFile(resolveGraphPath(slot), 'utf8'));
          if (mode === 'interrupted') throw new Error('interrupted generation pointer');
        }
        await original(from, to);
      });
      try {
        const publish = publishSharedGraph(layout, main, head, () => {});
        if (mode === 'interrupted')
          await expect(publish).rejects.toThrow('interrupted generation pointer');
        else await publish;
      } finally {
        rename.mockRestore();
        link.mockRestore();
      }
      expect(observed).toEqual(Array(mode === 'no links' ? 3 : 2).fill(`graph from ${main}`));
      expect(await fs.readFile(resolveGraphPath(slot), 'utf8')).toBe(`graph from ${main}`);
      if (mode === 'interrupted') {
        expect(resolveGraphPath(slot)).toBe(own);
        expect(await loadMeta(target)).toBeNull();
        expect((await seedFreshSlot(other))?.graphPath).toBeUndefined();
        expect(await ensurePrivateSharedGraph(slot, () => {})).toBe(true);
        await fs.writeFile(own, 'next writer');
        expect(await fs.readFile(shared, 'utf8')).toBe(`graph from ${main}`);
      } else {
        expect(resolveGraphPath(slot)).toBe(shared);
        expect(existsSync(own)).toBe(false);
        expect((await fs.stat(shared)).ino === before.ino).toBe(mode === 'publish');
        expect((await seedFreshSlot(other))?.graphPath).toBe(shared);
      }
    },
  );

  it('publishes a named generation on Windows even when a reader blocks private cleanup', async () => {
    const {
      checkouts: [main, other],
      head,
    } = await setup();
    const layout = layoutOf(main);
    const slot = layout.checkoutSlot;
    const meta = await loadMeta(slot);
    if (!meta) throw new Error('Missing private graph metadata');
    const generation = 'lbug.generation.' + 'b'.repeat(32);
    const own = path.join(slot, generation);
    await fs.rename(path.join(slot, 'lbug'), own);
    await saveMeta(slot, { ...meta, graphPath: generation });
    const shared = path.join(commitGraphDir(layout, head, featureKeyOf(meta)), 'lbug');
    const adapter = await import('../../src/core/lbug/lbug-adapter.js');
    const wipe = vi
      .spyOn(adapter, 'wipeLbugDbFiles')
      .mockRejectedValueOnce(
        Object.assign(new Error('private reader still active'), { code: 'EBUSY' }),
      );
    const platform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      await publishSharedGraph(layout, main, head, () => {});
      expect(wipe).toHaveBeenCalledWith(own);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      wipe.mockRestore();
    }
    expect(resolveGraphPath(slot)).toBe(shared);
    expect(await fs.readFile(own, 'utf8')).toBe(`graph from ${main}`);
    expect((await fs.stat(shared)).ino).not.toBe((await fs.stat(own)).ino);
    expect((await seedFreshSlot(other))?.graphPath).toBe(shared);
  });

  it.each(['released', 'still busy'])(
    'does not restore a discarded private graph after Windows retirement fails (%s)',
    async (mode) => {
      const {
        checkouts: [main, other],
        head,
      } = await setup();
      const layout = layoutOf(main);
      const slot = layout.checkoutSlot;
      const own = path.join(slot, 'lbug');
      await publishSharedGraph(layoutOf(other), other, head, () => {});
      const shared = resolveGraphPath(layoutOf(other).checkoutSlot);
      const adapter = await import('../../src/core/lbug/lbug-adapter.js');
      const busy = Object.assign(new Error('reader still active'), { code: 'EBUSY' });
      const wipe = vi.spyOn(adapter, 'wipeLbugDbFiles').mockRejectedValueOnce(busy);
      const platform = process.platform;
      try {
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        await publishSharedGraph(layout, main, head, () => {});
        expect(wipe).toHaveBeenCalledWith(own);
        expect(resolveGraphPath(slot)).toBe(shared);
        expect(await fs.readFile(own, 'utf8')).toBe(`graph from ${main}`);
        if (mode === 'still busy') {
          const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(busy);
          try {
            expect(await ensurePrivateSharedGraph(slot, () => {})).toBe(false);
            expect(resolveGraphPath(slot)).toBe(shared);
          } finally {
            rename.mockRestore();
          }
        }
        expect(await ensurePrivateSharedGraph(slot, () => {})).toBe(true);
        expect(resolveGraphPath(slot)).toBe(own);
        expect(await fs.readFile(own, 'utf8')).toBe(`graph from ${other}`);
        expect(await fs.readFile(shared, 'utf8')).toBe(`graph from ${other}`);
      } finally {
        Object.defineProperty(process, 'platform', { value: platform, configurable: true });
        wipe.mockRestore();
      }
    },
  );

  it.runIf(process.platform === 'win32').each(['new', 'reused'])(
    'keeps the private graph if saving a %s commit pointer fails on Windows',
    async (mode) => {
      const {
        checkouts: [main, other],
        head,
      } = await setup();
      const layout = layoutOf(main);
      const slot = layout.checkoutSlot;
      if (mode === 'reused') await publishSharedGraph(layoutOf(other), other, head, () => {});
      const prior = await loadMeta(slot);
      if (!prior) throw new Error('Missing private graph metadata');
      const shared = path.join(commitGraphDir(layout, head, featureKeyOf(prior)), 'lbug');
      const original = fs.rename;
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (to === path.join(slot, 'gitnexus.json')) {
          const next = JSON.parse(await fs.readFile(from, 'utf8')) as RepoMeta;
          if (next.graphPath === shared && !next.incrementalInProgress)
            throw new Error('failed commit pointer');
        }
        await original(from, to);
      });
      try {
        await expect(publishSharedGraph(layout, main, head, () => {})).rejects.toThrow(
          'failed commit pointer',
        );
      } finally {
        rename.mockRestore();
      }
      expect((await loadMeta(slot))?.incrementalInProgress).toBeUndefined();
      expect(await fs.readFile(resolveGraphPath(slot), 'utf8')).toBe(`graph from ${main}`);
      expect(await fs.readFile(shared, 'utf8')).toBe(
        `graph from ${mode === 'reused' ? other : main}`,
      );
      await publishSharedGraph(layout, main, head, () => {});
      expect(resolveGraphPath(slot)).toBe(shared);
      expect(existsSync(path.join(slot, 'lbug'))).toBe(false);
    },
  );

  it('seeds a pristine checkout at the graph commit as up to date', async () => {
    const { checkouts, head } = await setup();
    const [main, wt] = checkouts;
    await publishSharedGraph(layoutOf(main), main, head, () => {});
    const seeded = await seedFreshSlot(wt);
    expect(seeded?.graphPath).toBe((await loadMeta(layoutOf(main).checkoutSlot))?.graphPath);
    expect(seeded?.lastCommit).toBe(head);
  });

  it('seeds a checkout that hides committed files without a commit, then re-points', async () => {
    const { checkouts, head } = await setup();
    const [main, wt] = checkouts;
    await publishSharedGraph(layoutOf(main), main, head, () => {});
    const shared = (await loadMeta(layoutOf(main).checkoutSlot))?.graphPath;
    git(wt, 'update-index', '--skip-worktree', '--', 'a.ts');
    const seeded = await seedFreshSlot(wt);
    expect(seeded?.graphPath).toBe(shared);
    // An empty lastCommit sends the next analyze through the file-hash diff.
    expect(seeded?.lastCommit).toBe('');

    // That analyze copies the graph, finds nothing to change, and stamps HEAD;
    // once the checkout shows every file again, publish drops the copy.
    const slot = layoutOf(wt).checkoutSlot;
    expect(await ensurePrivateSharedGraph(slot, () => {})).toBe(true);
    const copied = await loadMeta(slot);
    expect(copied).not.toBeNull();
    await saveMeta(slot, { ...(copied as RepoMeta), lastCommit: head });
    git(wt, 'update-index', '--no-skip-worktree', '--', 'a.ts');
    await publishSharedGraph(layoutOf(wt), wt, head, () => {});
    expect((await loadMeta(slot))?.graphPath).toBe(shared);
    expect(existsSync(path.join(slot, 'lbug'))).toBe(false);
  });

  const checkpoint: EmbeddingCheckpoint = {
    at: '2026-01-01T00:00:00.000Z',
    nodesProcessed: 1,
    totalNodes: 2,
    chunksProcessed: 1,
    model: 'm',
    dimensions: 4,
    provider: 'local',
    kind: 'partial',
    pendingNodeIds: ['n2'],
  };

  // #3374: a graph with embeddings still owed would become every checkout's
  // graph, and its checkpoint-free copy would look complete forever.
  it('keeps a graph with pending embeddings private', async () => {
    const { checkouts, head } = await setup();
    const [main] = checkouts;
    const slot = layoutOf(main).checkoutSlot;
    const meta = (await loadMeta(slot)) as RepoMeta;
    await saveMeta(slot, { ...meta, embeddingCheckpoint: checkpoint });
    await publishSharedGraph(layoutOf(main), main, head, () => {});
    expect(await listCommitDirs(layoutOf(main))).toEqual([]);
    expect(existsSync(path.join(slot, 'lbug'))).toBe(true);
    expect((await loadMeta(slot))?.embeddingCheckpoint).toEqual(checkpoint);
  });

  // A commit graph published before that rule may still be the weaker one;
  // the checkout keeps its own graph rather than trading down to it.
  it.each<[string, Partial<RepoMeta>]>([
    ['records pending embeddings', { embeddingCheckpoint: checkpoint, stats: { embeddings: 5 } }],
    ['has fewer embeddings', { stats: { embeddings: 2 } }],
  ])('keeps the private graph when the published one %s', async (_label, targetDelta) => {
    const { checkouts, head } = await setup();
    const [main, wt] = checkouts;
    const layout = layoutOf(main);
    const slot = layout.checkoutSlot;
    const own: RepoMeta = { ...((await loadMeta(slot)) as RepoMeta), stats: { embeddings: 5 } };
    await saveMeta(slot, own);
    const target = commitGraphDir(layout, head, featureKeyOf(own));
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'lbug'), 'older published graph');
    const targetMeta: Partial<RepoMeta> = {
      lastCommit: head,
      indexedAt: own.indexedAt,
      ...targetDelta,
    };
    await fs.writeFile(path.join(target, 'gitnexus.json'), JSON.stringify(targetMeta));
    // Another checkout reads the published graph.
    const wtSlot = layoutOf(wt).checkoutSlot;
    await fs.rm(path.join(wtSlot, 'lbug'));
    const wtMeta = (await loadMeta(wtSlot)) as RepoMeta;
    await saveMeta(wtSlot, { ...wtMeta, graphPath: path.join(target, 'lbug') });
    await publishSharedGraph(layout, main, head, () => {});
    expect(await fs.readFile(path.join(slot, 'lbug'), 'utf-8')).toBe(`graph from ${main}`);
    expect((await loadMeta(slot))?.graphPath).toBeUndefined();
    // The published graph is immutable: other checkouts may point at it.
    expect(await fs.readFile(path.join(target, 'lbug'), 'utf-8')).toBe('older published graph');
  });
});

// #3374: a publish interrupted between its renames (or a reclaimed commit
// graph) leaves slot metadata at HEAD with no graph behind it.
describe('up-to-date fast path over a missing shared graph (#3374)', () => {
  let tmpHome: Awaited<ReturnType<typeof createTempDir>>;
  let tmpRepo: Awaited<ReturnType<typeof createTempDir>>;
  let savedHome: string | undefined;

  beforeEach(async () => {
    tmpHome = await createTempDir('gitnexus-test-shared-missing-home-');
    tmpRepo = await createTempDir('gitnexus-test-shared-missing-repo-');
    savedHome = process.env.GITNEXUS_HOME;
    process.env.GITNEXUS_HOME = tmpHome.dbPath;
  });

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.GITNEXUS_HOME;
    else process.env.GITNEXUS_HOME = savedHome;
    await tmpRepo.cleanup();
    await tmpHome.cleanup();
  });

  /** A linked-worktree checkout slot whose metadata is current in every stamp. */
  const currentCheckoutSlot = async (
    overrides: Partial<RepoMeta> = {},
  ): Promise<{ wt: string; slot: string }> => {
    const root = await fs.realpath(tmpRepo.dbPath);
    const main = path.join(root, 'main');
    await fs.mkdir(main);
    git(main, 'init', '-q', '-b', 'main');
    git(
      main,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    );
    const wt = path.join(root, 'wt');
    git(main, 'worktree', 'add', '-q', '-b', 'wt', wt);
    const slot = layoutOf(wt).checkoutSlot;
    await fs.mkdir(slot, { recursive: true });
    await saveMeta(slot, {
      repoPath: wt,
      storagePath: slot,
      lastCommit: git(wt, 'rev-parse', 'HEAD'),
      indexedAt: new Date().toISOString(),
      schemaFingerprint: SCHEMA_FINGERPRINT,
      parseCacheIdentity: { base: (await runtimeParseIdentity()).base },
      analysisFeatures: {
        [CLASS_FRAMEWORK_ANNOTATIONS_FEATURE.id]: CLASS_FRAMEWORK_ANNOTATIONS_FEATURE.version,
      },
      runnerIdentity: resolveAnalyzerRunnerIdentity(
        pathToFileURL(path.resolve(__dirname, '../../src/core/run-analyze.ts')).href,
      ),
      // Same FTS mode as the runs below, so only the graph can decide
      // against the fast path.
      capabilities: {
        graph: { provider: 'ladybugdb', status: 'available' },
        fts: { provider: 'ladybugdb-fts', status: 'unavailable', skipReason: 'disabled-by-flag' },
        vectorSearch: { provider: 'exact-scan', status: 'unavailable', exactScanLimit: 0 },
      },
      ...overrides,
    });
    return { wt, slot };
  };

  it('rebuilds a slot whose metadata is at HEAD but whose graph is gone', async () => {
    const { wt, slot } = await currentCheckoutSlot();

    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    const result = await runFullAnalysis(
      wt,
      { skipAgentsMd: true, skipSkills: true, skipFts: true },
      { onProgress: () => {} },
    );

    expect(result.alreadyUpToDate).not.toBe(true);
    expect(result.rebuildReasons).toEqual(['shared-store-missing-graph']);
    expect(existsSync(resolveGraphPath(slot))).toBe(true);
  }, 120_000);

  it('names a failed shared-graph copy in the summary, not in a follow-up (#3137)', async () => {
    // The slot records an older commit, so the run reaches the copy, and
    // points at a published commit graph that exists but cannot be copied (a
    // directory where the graph file belongs).
    const olderCommit = '0'.repeat(40);
    const { wt, slot } = await currentCheckoutSlot({ lastCommit: olderCommit });
    const unreadableGraph = path.join(
      commitGraphDir(layoutOf(wt), olderCommit, 'deadbeefdeadbeef'),
      'lbug',
    );
    await fs.mkdir(unreadableGraph, { recursive: true });
    const meta = await loadMeta(slot);
    if (meta === null) throw new Error('slot metadata missing');
    await saveMeta(slot, { ...meta, graphPath: unreadableGraph });
    expect(resolveGraphPath(slot)).toBe(unreadableGraph);

    const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
    const logs: string[] = [];
    const result = await runFullAnalysis(
      wt,
      { skipAgentsMd: true, skipSkills: true, skipFts: true },
      { onProgress: () => {}, onLog: (m) => logs.push(m) },
    );

    expect(result.rebuildReasons).toEqual(['private-graph-unavailable']);
    const single = new RebuildReasonCollector();
    single.add({ key: 'private-graph-unavailable', text: '' });
    const summaryPrefix = single.formatSummary() ?? '';
    const late = new RebuildReasonCollector();
    late.formatSummary();
    late.add({ key: 'private-graph-unavailable', text: '' });
    const followUpPrefix = late.formatFollowUp() ?? '';
    expect(logs.filter((m) => m.startsWith(summaryPrefix))).toHaveLength(1);
    expect(logs.filter((m) => m.startsWith(followUpPrefix))).toEqual([]);
  }, 120_000);
});

describe('listStoreMetaRoots', () => {
  let tmp: Awaited<ReturnType<typeof createTempDir>>;
  let layout: SharedStoreLayout;

  beforeEach(async () => {
    tmp = await createTempDir('gitnexus-test-store-roots-');
    const root = path.join(tmp.dbPath, 'store');
    layout = {
      key: 'repo-0000',
      root,
      cachesDir: path.join(root, 'caches'),
      commitsDir: path.join(root, 'commits'),
      checkoutsDir: path.join(root, 'checkouts'),
      checkoutSlot: path.join(root, 'checkouts', 'slot-a'),
      canonicalCheckout: null,
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await tmp.cleanup();
  });

  it('stays complete when the store directories do not exist yet', async () => {
    expect(await listStoreMetaRoots(layout)).toEqual({ roots: [], complete: true });
  });

  it('lists checkout slots and commit graphs, skipping dot entries', async () => {
    await fs.mkdir(path.join(layout.checkoutsDir, 'slot-a'), { recursive: true });
    await fs.mkdir(path.join(layout.checkoutsDir, '.lock'), { recursive: true });
    await fs.mkdir(path.join(layout.commitsDir, 'abc'), { recursive: true });
    expect(await listStoreMetaRoots(layout)).toEqual({
      roots: [path.join(layout.checkoutsDir, 'slot-a'), path.join(layout.commitsDir, 'abc')],
      complete: true,
    });
  });

  it('reports an incomplete listing when a store directory cannot be read', async () => {
    await fs.mkdir(path.join(layout.commitsDir, 'abc'), { recursive: true });
    await fs.mkdir(layout.checkoutsDir, { recursive: true });
    const realReaddir = fs.readdir;
    vi.spyOn(fs, 'readdir').mockImplementation((async (dir: string) => {
      if (dir === layout.checkoutsDir) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return realReaddir(dir);
    }) as unknown as typeof fs.readdir);
    expect(await listStoreMetaRoots(layout)).toEqual({
      roots: [path.join(layout.commitsDir, 'abc')],
      complete: false,
    });
  });
});
