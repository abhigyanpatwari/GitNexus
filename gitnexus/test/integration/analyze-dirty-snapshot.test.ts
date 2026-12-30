/** Real filesystem, graph and native FTS coverage for unchanged dirty analysis. */
import { execFileSync, execSync } from 'node:child_process';
import fs, { writeFile, readFile, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { detectIndexContentDrift } from '../../src/core/index-content-drift.js';
import { getStoragePaths, loadMeta, saveMeta } from '../../src/storage/repo-manager.js';
import { setupMiniRepo as setupSharedMiniRepo } from '../helpers/mini-repo.js';

const setupMiniRepo = () => setupSharedMiniRepo('gitnexus-dirty-snapshot-');

describe('unchanged dirty snapshot analysis', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['before parsing', 'during the pipeline scan'])(
    'preserves the saved graph when an indexed path cannot be statted (%s)',
    async (failureStage) => {
      const repo = await setupMiniRepo();
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      try {
        const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
        const adapter = await import('../../src/core/lbug/lbug-adapter.js');
        const { storagePath, lbugPath } = getStoragePaths(repo.dbPath);
        const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
        const analyze = () => runFullAnalysis(repo.dbPath, options, { onProgress: () => {} });
        const file = 'src/formatter.ts';
        const absoluteFile = path.join(repo.dbPath, file);
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd: repo.dbPath, encoding: 'utf8', stdio: 'pipe' }).trim();
        // Keep the target outside the index. POSIX exercises a tracked
        // symlink; Windows uses the tracked file so no link privilege is needed.
        if (process.platform !== 'win32') {
          await rename(absoluteFile, path.join(repo.dbPath, '.git', 'formatter-target.ts'));
          await symlink('../.git/formatter-target.ts', absoluteFile);
          git('add', '--', file);
          git(
            '-c',
            'user.name=test',
            '-c',
            'user.email=t@t',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '-m',
            'Track formatter symlink',
          );
        }
        const indexedFiles = async () => {
          await adapter.initLbug(lbugPath);
          try {
            return await adapter.executeQuery(
              "MATCH (f:File {filePath: 'src/formatter.ts'}) RETURN f.filePath AS filePath",
            );
          } finally {
            await adapter.closeLbug();
          }
        };

        await analyze();
        expect(await indexedFiles()).toEqual([{ filePath: file }]);
        const before = await loadMeta(storagePath);
        // Force a rebuild without touching Git's working tree: a local ignore
        // rule can change the scan, while an unrelated previously indexed file
        // can temporarily be inaccessible.
        await writeFile(path.join(repo.dbPath, '.git', 'info', 'exclude'), '.gitnexusignore\n', {
          flag: 'a',
        });
        await writeFile(path.join(repo.dbPath, '.gitnexusignore'), 'src/logger.ts\n');
        expect(git('status', '--porcelain')).toBe('');

        const stat = fs.stat;
        let scans = 0;
        const inaccessible = Object.assign(new Error('fixture target temporarily inaccessible'), {
          code: 'EACCES',
        });
        // Inject only the failed stat so this also runs on Windows runners
        // without symlink privileges. The graph, walks, and Git status are real.
        const statSpy = vi.spyOn(fs, 'stat').mockImplementation((target, options) => {
          if (target === absoluteFile && ++scans >= (failureStage === 'before parsing' ? 1 : 3)) {
            return Promise.reject(inaccessible);
          }
          return stat(target, options);
        });
        try {
          if (failureStage === 'before parsing') {
            expect(
              await detectIndexContentDrift(repo.dbPath, before?.fileHashes, before?.indexCoverage),
            ).toMatchObject({ kind: 'unmeasurable', reason: 'scan-failed' });
          }
          await expect(analyze()).rejects.toThrow('fixture target temporarily inaccessible');
        } finally {
          statSpy.mockRestore();
        }
        expect(await indexedFiles()).toEqual([{ filePath: file }]);
        expect(await loadMeta(storagePath)).toEqual(before);
        await analyze();
        expect(await indexedFiles()).toEqual([{ filePath: file }]);
        expect((await analyze()).alreadyUpToDate).toBe(true);

        if (failureStage === 'before parsing' && process.platform !== 'win32') {
          // Only the target disappears: the tracked link and Git status stay unchanged.
          const linkTarget = path.join(repo.dbPath, '.git', 'formatter-target.ts');
          const movedTarget = path.join(repo.dbPath, '.git', 'formatter-target-moved.ts');
          await rename(linkTarget, movedTarget);
          expect((await fs.lstat(absoluteFile)).isSymbolicLink()).toBe(true);
          await expect(fs.stat(absoluteFile)).rejects.toMatchObject({ code: 'ENOENT' });
          expect(git('status', '--porcelain')).toBe('');
          const indexed = await loadMeta(storagePath);
          expect(
            await detectIndexContentDrift(repo.dbPath, indexed?.fileHashes, indexed?.indexCoverage),
          ).toMatchObject({ kind: 'drifted', deleted: [file] });
          expect((await analyze()).alreadyUpToDate).not.toBe(true);
          expect(await indexedFiles()).toEqual([]);
          expect((await loadMeta(storagePath))?.fileHashes).not.toHaveProperty([file]);
          expect((await analyze()).alreadyUpToDate).toBe(true);

          await rename(movedTarget, linkTarget);
          expect(git('status', '--porcelain')).toBe('');
          expect((await analyze()).alreadyUpToDate).not.toBe(true);
          expect(await indexedFiles()).toEqual([{ filePath: file }]);
        }
      } finally {
        await repo.cleanup();
      }
    },
    300_000,
  );

  it.each(['missing digest', 'missing coverage receipt'])(
    'refreshes a clean index after ignore rules change (%s)',
    async (legacyReceipt) => {
      const repo = await setupMiniRepo();
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      try {
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd: repo.dbPath, encoding: 'utf8', stdio: 'pipe' }).trim();
        vi.stubEnv('GITNEXUS_MAX_FILE_SIZE', '64');
        const oversized = 'src/oversized.ts';
        await writeFile(path.join(repo.dbPath, oversized), `// ${'x'.repeat(65 * 1024)}\n`);
        git('add', '--', oversized);
        git(
          '-c',
          'user.name=test',
          '-c',
          'user.email=t@t',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-m',
          'Add oversized fixture',
        );
        const ignore = path.join(repo.dbPath, '.gitnexusignore');
        await writeFile(path.join(repo.dbPath, '.git', 'info', 'exclude'), '.gitnexusignore\n', {
          flag: 'a',
        });
        const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
        const adapter = await import('../../src/core/lbug/lbug-adapter.js');
        const { storagePath, lbugPath } = getStoragePaths(repo.dbPath);
        const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
        const analyze = () => runFullAnalysis(repo.dbPath, options, { onProgress: () => {} });
        const drift = async () => {
          const meta = await loadMeta(storagePath);
          return detectIndexContentDrift(repo.dbPath, meta?.fileHashes, meta?.indexCoverage);
        };
        const file = 'src/formatter.ts';
        const indexedFiles = async () => {
          await adapter.initLbug(lbugPath);
          try {
            return await adapter.executeQuery(
              `MATCH (f:File {filePath: '${file}'}) RETURN f.filePath AS filePath`,
            );
          } finally {
            await adapter.closeLbug();
          }
        };

        await analyze();
        expect((await loadMeta(storagePath))?.fileHashes).not.toHaveProperty([oversized]);
        expect(await indexedFiles()).toEqual([{ filePath: file }]);
        expect((await analyze()).alreadyUpToDate).toBe(true);
        const head = git('rev-parse', 'HEAD');
        // The first run after upgrading must also refresh a stale existing index.
        const prior = (await loadMeta(storagePath))!;
        await saveMeta(storagePath, {
          ...prior,
          indexCoverage:
            legacyReceipt === 'missing digest'
              ? { ...prior.indexCoverage!, scannedPathDigest: undefined }
              : undefined,
        });

        await writeFile(ignore, `${file}\n`);
        expect(git('status', '--porcelain')).toBe('');
        if (legacyReceipt === 'missing digest') {
          expect(await drift()).toMatchObject({ kind: 'drifted', deleted: [file] });
        }
        expect((await analyze()).alreadyUpToDate).not.toBe(true);
        expect(await indexedFiles()).toEqual([]);
        expect(await drift()).toMatchObject({ kind: 'current' });
        expect((await analyze()).alreadyUpToDate).toBe(true);

        await rm(ignore);
        expect(git('status', '--porcelain')).toBe('');
        expect(await drift()).toMatchObject({ kind: 'drifted', added: [file] });
        expect((await analyze()).alreadyUpToDate).not.toBe(true);
        expect(await indexedFiles()).toEqual([{ filePath: file }]);
        expect(await drift()).toMatchObject({ kind: 'current' });
        await writeFile(ignore, '# Does not change the set of indexed files\n');
        expect((await analyze()).alreadyUpToDate).toBe(true);
        if (legacyReceipt === 'missing digest') {
          vi.stubEnv('GITNEXUS_MAX_FILE_SIZE', '128');
          expect(await drift()).toMatchObject({ kind: 'current' });
          expect((await analyze()).alreadyUpToDate).not.toBe(true);
          expect((await loadMeta(storagePath))?.fileHashes).toHaveProperty([oversized]);
          expect((await analyze()).alreadyUpToDate).toBe(true);
        }
        expect(git('rev-parse', 'HEAD')).toBe(head);
      } finally {
        await repo.cleanup();
      }
    },
    300_000,
  );

  it('dirty snapshot fast path preserves the database bytes, call edges, and native FTS', async (ctx) => {
    const repo = await setupMiniRepo();
    vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
    try {
      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const adapter = await import('../../src/core/lbug/lbug-adapter.js');
      const target = path.join(repo.dbPath, 'src/logger.ts');
      const dirtySource = `${await readFile(target, 'utf8')}\n// dirtysnapshotneedle\n`;
      await writeFile(target, dirtySource);
      const options = { skipAgentsMd: true, skipSkills: true };
      const indexed = await runFullAnalysis(repo.dbPath, options, { onProgress: () => {} });
      if (indexed.ftsSkipped) {
        if (process.env.GITNEXUS_REQUIRE_FTS === '1') throw new Error('Native FTS is required');
        ctx.skip('Packaged FTS is unavailable on this platform');
      }
      const { storagePath, lbugPath } = getStoragePaths(repo.dbPath);
      const readEvidence = async () => {
        await adapter.initLbug(lbugPath);
        try {
          return {
            calls: await adapter.executeQuery(
              "MATCH (a:Function)-[r:CodeRelation]->(b:Function) WHERE r.type = 'CALLS' " +
                'RETURN a.id AS source, b.id AS target ORDER BY source, target',
            ),
            search: await adapter.executeQuery(
              "CALL QUERY_FTS_INDEX('File', 'file_fts', 'dirtysnapshotneedle') " +
                'RETURN node.filePath AS filePath ORDER BY filePath',
            ),
          };
        } finally {
          await adapter.closeLbug();
        }
      };
      const evidence = await readEvidence();
      expect(evidence.calls.length).toBeGreaterThan(0);
      expect(evidence.search).toEqual([{ filePath: 'src/logger.ts' }]);
      const database = await readFile(lbugPath);
      const meta = await loadMeta(storagePath);
      const onProgress = vi.fn();

      const repeated = await runFullAnalysis(repo.dbPath, options, { onProgress });
      expect(repeated.alreadyUpToDate).toBe(true);
      expect(repeated.pipelineResult).toBeUndefined();
      expect(repeated.rebuildReasons).toEqual([]);
      expect(onProgress).not.toHaveBeenCalled();
      expect((await readFile(lbugPath)).equals(database)).toBe(true);
      expect(await loadMeta(storagePath)).toEqual(meta);
      expect(await readEvidence()).toEqual(evidence);

      // Same Git dirty path, different bytes: this must still run the pipeline.
      await writeFile(
        target,
        `${dirtySource}\nexport function nextDirtyVersion() { return 42; }\n`,
      );
      const edited = await runFullAnalysis(repo.dbPath, options, { onProgress: () => {} });
      expect(edited.alreadyUpToDate).toBeUndefined();
      expect(edited.incrementalStats).toMatchObject({ changedFiles: 1, writeMode: 'incremental' });
      await adapter.initLbug(lbugPath);
      try {
        expect(
          await adapter.executeQuery(
            "MATCH (f:Function {name: 'nextDirtyVersion'}) RETURN f.filePath AS filePath",
          ),
        ).toEqual([{ filePath: 'src/logger.ts' }]);
      } finally {
        await adapter.closeLbug();
      }
    } finally {
      await repo.cleanup();
    }
  }, 300_000);

  it.each([
    'addition',
    'deletion',
    'rename',
    'restore-one-dirty-file',
    'hidden-edit',
    'ignored-scan-policy',
    'file-size-policy',
    'force',
    'interrupted-write',
    'scope-incomplete',
    'scope-unverified',
  ] as const)(
    'dirty snapshot fast path falls back for %s',
    async (change) => {
      const repo = await setupMiniRepo();
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      try {
        const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
        // This policy file can change the scan without appearing in Git status.
        await writeFile(path.join(repo.dbPath, '.gitignore'), '.gitnexusignore\n');
        execSync('git add .gitignore', { cwd: repo.dbPath, stdio: 'pipe' });
        execSync(
          'git -c user.name=test -c user.email=t@t -c commit.gpgsign=false commit -qm policy',
          {
            cwd: repo.dbPath,
            stdio: 'pipe',
          },
        );
        const target = path.join(repo.dbPath, 'src/logger.ts');
        const original = await readFile(target, 'utf8');
        await writeFile(target, `${original}\n// indexed dirty snapshot\n`);
        if (change === 'restore-one-dirty-file') {
          const handler = path.join(repo.dbPath, 'src/handler.ts');
          await writeFile(handler, `${await readFile(handler, 'utf8')}\n// also dirty\n`);
        }
        const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
        await runFullAnalysis(repo.dbPath, options, { onProgress: () => {} });
        expect(
          (await runFullAnalysis(repo.dbPath, options, { onProgress: () => {} })).alreadyUpToDate,
        ).toBe(true);
        const { storagePath } = getStoragePaths(repo.dbPath);

        switch (change) {
          case 'addition':
            await writeFile(
              path.join(repo.dbPath, 'src/added.ts'),
              'export const addedValue = 1;\n',
            );
            break;
          case 'deletion':
            await rm(path.join(repo.dbPath, 'src/formatter.ts'));
            break;
          case 'rename':
            execSync('git mv src/formatter.ts src/renamed.ts', { cwd: repo.dbPath, stdio: 'pipe' });
            break;
          case 'restore-one-dirty-file':
            await writeFile(target, original);
            break;
          case 'hidden-edit': {
            execSync('git update-index --assume-unchanged src/formatter.ts', {
              cwd: repo.dbPath,
              stdio: 'pipe',
            });
            const formatter = path.join(repo.dbPath, 'src/formatter.ts');
            await writeFile(formatter, `${await readFile(formatter, 'utf8')}\n// hidden edit\n`);
            break;
          }
          case 'ignored-scan-policy':
            await writeFile(path.join(repo.dbPath, '.gitnexusignore'), 'src/formatter.ts\n');
            break;
          case 'file-size-policy':
            vi.stubEnv('GITNEXUS_MAX_FILE_SIZE', '1024');
            break;
          case 'interrupted-write': {
            const meta = await loadMeta(storagePath);
            await saveMeta(storagePath, {
              ...meta!,
              incrementalInProgress: { startedAt: Date.now(), toWriteCount: 0 },
            });
            break;
          }
          case 'scope-incomplete':
          case 'scope-unverified': {
            const meta = await loadMeta(storagePath);
            await saveMeta(storagePath, {
              ...meta!,
              ...(change === 'scope-incomplete'
                ? { scopeExtractionFailures: { total: 1, paths: ['src/logger.ts'] } }
                : { scopeExtractionReceipt: undefined }),
            });
            break;
          }
          case 'force':
            break;
        }

        const refreshed = await runFullAnalysis(
          repo.dbPath,
          { ...options, force: change === 'force' },
          { onProgress: () => {} },
        );
        expect(refreshed.alreadyUpToDate).toBeUndefined();
        expect(refreshed.pipelineResult).toBeDefined();
        const hashes = (await loadMeta(storagePath))!.fileHashes!;
        if (change === 'addition') expect(hashes).toHaveProperty('src/added.ts');
        if (change === 'deletion' || change === 'rename' || change === 'ignored-scan-policy') {
          expect(hashes).not.toHaveProperty('src/formatter.ts');
        }
        if (change === 'rename') expect(hashes).toHaveProperty('src/renamed.ts');
        if (change === 'force') expect(refreshed.rebuildReasons).toContain('user-force');
        if (change === 'interrupted-write')
          expect(refreshed.rebuildReasons).toContain('interrupted-rebuild');
      } finally {
        await repo.cleanup();
      }
    },
    300_000,
  );

  it.each(['fresh', 'incremental'] as const)(
    'reconciles a file edited after %s parsing before accepting a dirty snapshot',
    async (mode) => {
      const repo = await setupMiniRepo();
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      try {
        const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
        const pipeline = await import('../../src/core/ingestion/pipeline.js');
        const adapter = await import('../../src/core/lbug/lbug-adapter.js');
        const target = path.join(repo.dbPath, 'src/logger.ts');
        const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
        if (mode === 'incremental') {
          await runFullAnalysis(repo.dbPath, options, { onProgress: () => {} });
        }
        const dirtySource = `${await readFile(target, 'utf8')}\n// indexed dirty snapshot\n`;
        await writeFile(target, dirtySource);
        const runPipeline = pipeline.runPipelineFromRepo;
        const editDuringAnalysis = vi
          .spyOn(pipeline, 'runPipelineFromRepo')
          .mockImplementationOnce(async (...args) => {
            const result = await runPipeline(...args);
            await writeFile(target, `${dirtySource}\nexport function editedDuringAnalysis() {}\n`);
            return result;
          });
        try {
          await runFullAnalysis(repo.dbPath, options, { onProgress: () => {} });
        } finally {
          editDuringAnalysis.mockRestore();
        }

        const refreshed = await runFullAnalysis(repo.dbPath, options, { onProgress: () => {} });
        expect(refreshed.alreadyUpToDate).toBeUndefined();
        const { lbugPath } = getStoragePaths(repo.dbPath);
        await adapter.initLbug(lbugPath);
        try {
          expect(
            await adapter.executeQuery(
              "MATCH (f:Function {name: 'editedDuringAnalysis'}) RETURN f.filePath AS filePath",
            ),
          ).toEqual([{ filePath: 'src/logger.ts' }]);
        } finally {
          await adapter.closeLbug();
        }
        expect(
          (await runFullAnalysis(repo.dbPath, options, { onProgress: () => {} })).alreadyUpToDate,
        ).toBe(true);
      } finally {
        await repo.cleanup();
      }
    },
    300_000,
  );

  it('dirty snapshot fast path falls back when the coverage scan fails', async () => {
    const repo = await setupMiniRepo();
    vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
    try {
      const { runFullAnalysis } = await import('../../src/core/run-analyze.js');
      const walker = await import('../../src/core/ingestion/filesystem-walker.js');
      const target = path.join(repo.dbPath, 'src/logger.ts');
      await writeFile(target, `${await readFile(target, 'utf8')}\n// indexed dirty snapshot\n`);
      const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
      await runFullAnalysis(repo.dbPath, options, { onProgress: () => {} });
      const scan = vi
        .spyOn(walker, 'walkRepositoryPaths')
        .mockRejectedValueOnce(new Error('unreadable directory'));
      try {
        const refreshed = await runFullAnalysis(repo.dbPath, options, { onProgress: () => {} });
        expect(refreshed.alreadyUpToDate).toBeUndefined();
        expect(refreshed.pipelineResult).toBeDefined();
      } finally {
        scan.mockRestore();
      }
    } finally {
      await repo.cleanup();
    }
  }, 300_000);
});
