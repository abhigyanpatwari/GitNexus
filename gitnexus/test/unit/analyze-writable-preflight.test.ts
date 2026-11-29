import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { shouldSkipWritablePreflight } from '../../src/cli/analyze.js';
import {
  evaluateAnalyzeWriteNeed,
  resolveAnalyzePreflightDirs,
} from '../../src/core/analyze-write-preflight.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import {
  probeStoragePathWritable,
  StorageNotWritableError,
} from '../../src/storage/storage-resolver.js';
import { SCHEMA_FINGERPRINT } from '../../src/core/lbug/schema.js';
import { resolveAnalysisFeatureVersions } from '../../src/core/analysis-features.js';
import { ANALYSIS_FEATURES } from '../../src/core/analysis-feature-registry.js';
import { contentRetentionFromEnvironment } from '../../src/core/content-retention.js';
import { getSearchFTSCjkSegmentation } from '../../src/core/search/cjk-segmentation.js';
import { resolveProcessDetectionBudget } from '../../src/core/ingestion/process-detection-budget.js';

const upToDateMeta = (overrides: Record<string, unknown> = {}) => ({
  lastCommit: 'abc123',
  schemaFingerprint: SCHEMA_FINGERPRINT,
  analysisFeatures: resolveAnalysisFeatureVersions(ANALYSIS_FEATURES, []),
  ...overrides,
});

describe('shouldSkipWritablePreflight', () => {
  it('skips when existing metadata matches current commit and schema fingerprint and no rebuild flag is set', () => {
    expect(
      shouldSkipWritablePreflight(upToDateMeta(), 'abc123', {
        force: false,
        skills: false,
        repairFts: false,
        parseCache: true,
      }),
    ).toBe(true);
  });

  it('probes when --force is set', () => {
    expect(shouldSkipWritablePreflight({ lastCommit: 'abc123' }, 'abc123', { force: true })).toBe(
      false,
    );
  });

  it('probes when --skills is set', () => {
    expect(shouldSkipWritablePreflight({ lastCommit: 'abc123' }, 'abc123', { skills: true })).toBe(
      false,
    );
  });

  it('probes when --repair-fts is set', () => {
    expect(
      shouldSkipWritablePreflight({ lastCommit: 'abc123' }, 'abc123', { repairFts: true }),
    ).toBe(false);
  });

  it('probes when parseCache is false', () => {
    expect(
      shouldSkipWritablePreflight({ lastCommit: 'abc123' }, 'abc123', { parseCache: false }),
    ).toBe(false);
  });

  it('probes when commit differs', () => {
    expect(shouldSkipWritablePreflight({ lastCommit: 'abc123' }, 'def456', {})).toBe(false);
  });

  it('probes when existing metadata is missing', () => {
    expect(shouldSkipWritablePreflight(null, 'abc123', {})).toBe(false);
  });

  it('probes when commit matches but schema fingerprint mismatches (e.g. after a GitNexus upgrade)', () => {
    // A fingerprint that is the right length/shape but not this build's value.
    const staleFp = '000000000000';
    expect(staleFp).not.toBe(SCHEMA_FINGERPRINT); // sanity: our sentinel is not accidentally correct
    expect(
      shouldSkipWritablePreflight({ lastCommit: 'abc123', schemaFingerprint: staleFp }, 'abc123', {
        force: false,
      }),
    ).toBe(false);
  });

  it('probes when commit matches but schemaFingerprint is absent (backward-compat pre-fingerprint index)', () => {
    expect(
      shouldSkipWritablePreflight(
        { lastCommit: 'abc123', schemaFingerprint: undefined },
        'abc123',
        { force: false },
      ),
    ).toBe(false);
  });

  it('skips when commit matches AND schema fingerprint matches the current build', () => {
    expect(shouldSkipWritablePreflight(upToDateMeta(), 'abc123', { force: false })).toBe(true);
  });

  it('probes when --pdg is enabled on a matching commit and schema', () => {
    expect(shouldSkipWritablePreflight(upToDateMeta(), 'abc123', { force: false, pdg: true })).toBe(
      false,
    );
  });

  it.each<
    [
      string,
      ReturnType<typeof upToDateMeta> | null,
      string,
      {
        force?: boolean;
        skills?: boolean;
        repairFts?: boolean;
        parseCache?: boolean;
        pdg?: boolean;
      },
      boolean,
    ]
  >([
    ['up-to-date metadata', upToDateMeta(), 'abc123', {}, true],
    ['--force', upToDateMeta(), 'abc123', { force: true }, false],
    ['--skills', upToDateMeta(), 'abc123', { skills: true }, false],
    ['--repair-fts', upToDateMeta(), 'abc123', { repairFts: true }, false],
    ['--no-parse-cache', upToDateMeta(), 'abc123', { parseCache: false }, false],
    ['--pdg', upToDateMeta(), 'abc123', { pdg: true }, false],
    ['commit mismatch', upToDateMeta(), 'def456', {}, false],
    ['missing metadata', null, 'abc123', {}, false],
    ['schema mismatch', upToDateMeta({ schemaFingerprint: '000000000000' }), 'abc123', {}, false],
  ])('CLI and core write-need decision agree on %s', (_label, meta, commit, opts, expectSkip) => {
    const cliSkip = shouldSkipWritablePreflight(meta, commit, opts);
    const coreVerdict = evaluateAnalyzeWriteNeed({
      existingMeta: meta,
      currentCommit: commit,
      storagePath: '',
      options: {
        force: opts.force,
        skills: opts.skills,
        repairFts: opts.repairFts,
        useParseCache: opts.parseCache !== false,
        pdg: opts.pdg,
      },
      contentRetention: contentRetentionFromEnvironment(),
      cjkSegmentation: getSearchFTSCjkSegmentation(),
      processDetectionBudget: resolveProcessDetectionBudget({}, process.env),
    });
    expect(cliSkip).toBe(expectSkip);
    expect(coreVerdict.needsWrite !== true).toBe(cliSkip);
  });
});

const tempRoots: string[] = [];
const cleanupActions: Array<() => void> = [];

afterEach(async () => {
  while (cleanupActions.length > 0) {
    const fn = cleanupActions.pop();
    try {
      fn?.();
    } catch {
      /* best-effort */
    }
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

const icaclsExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
const winUser = process.env.USERNAME || '';

async function makeReadOnly(target: string): Promise<void> {
  if (process.platform === 'win32') {
    // (WD,AD) denies file/subdir creation without denying SYNCHRONIZE (which
    // would block scandir on a readable-only directory).
    execFileSync(icaclsExe, [target, '/deny', `${winUser}:(WD,AD)`], {
      windowsHide: true,
      stdio: 'ignore',
    });
    cleanupActions.push(() => {
      execFileSync(icaclsExe, [target, '/remove:d', winUser], {
        windowsHide: true,
        stdio: 'ignore',
      });
    });
  } else {
    await fs.chmod(target, 0o555);
    cleanupActions.push(() => {
      void fs.chmod(target, 0o755).catch(() => undefined);
    });
  }
}

describe('writable preflight adoption, direct runFullAnalysis, and read-only up-to-date', () => {
  it('adoption: unused read-only shared slot does not reject a writable local resume with retained work', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gx-adopt-'));
    tempRoots.push(root);
    const mainRepo = path.join(root, 'main');
    const worktreeRepo = path.join(root, 'wt');
    await fs.mkdir(mainRepo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.email', 't@t.com'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: mainRepo });
    await fs.writeFile(path.join(mainRepo, 'index.ts'), 'export const a = 1;\n');
    execFileSync('git', ['add', 'index.ts'], { cwd: mainRepo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: mainRepo });
    execFileSync('git', ['worktree', 'add', '-q', worktreeRepo, '-b', 'wt-branch'], {
      cwd: mainRepo,
    });

    // Simulate retained local work in worktree/.gitnexus
    const localStorage = path.join(worktreeRepo, '.gitnexus');
    await fs.mkdir(localStorage, { recursive: true });
    await fs.writeFile(path.join(localStorage, 'analysis-publication.json'), '{}');

    // First resolve without retained work would pick sharedStore; with retained work it picks localStorage.
    const { storagePath, metaDir } = await resolveAnalyzePreflightDirs(worktreeRepo, {});
    expect(path.resolve(storagePath)).toBe(path.resolve(localStorage));

    // Even if the shared store root is read-only, writable local resume succeeds.
    const sharedDir = path.join(mainRepo, '.git', 'gitnexus-shared');
    await fs.mkdir(sharedDir, { recursive: true });
    await makeReadOnly(sharedDir);
    await expect(probeStoragePathWritable(storagePath)).resolves.toBeUndefined();
    await expect(probeStoragePathWritable(metaDir)).resolves.toBeUndefined();

    // When local retained storage itself is read-only, preflight throws StorageNotWritableError naming it.
    await makeReadOnly(localStorage);
    const err = await probeStoragePathWritable(storagePath).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageNotWritableError);
    expect((err as Error).message).toContain(localStorage);
  });

  it('direct programmatic runFullAnalysis throws StorageNotWritableError before acquireIndexLock on read-only repo', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gx-direct-ro-'));
    tempRoots.push(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 't@t.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo });
    await fs.writeFile(path.join(repo, 'index.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', 'index.ts'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

    await makeReadOnly(repo);

    const err = await runFullAnalysis(
      repo,
      { skipAgentsMd: true, skipSkills: true, embeddings: false },
      { onProgress: () => undefined },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(StorageNotWritableError);
    expect((err as Error).message).toContain(repo);
  });

  it('read-only up-to-date index skips early probe and returns alreadyUpToDate', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gx-ro-uptodate-'));
    tempRoots.push(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 't@t.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo });
    await fs.writeFile(path.join(repo, 'index.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', 'index.ts'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

    const prevWorkerTimeout = process.env.GITNEXUS_WORKER_READY_TIMEOUT_MS;
    process.env.GITNEXUS_WORKER_READY_TIMEOUT_MS = '30000';
    try {
      const first = await runFullAnalysis(
        repo,
        { skipAgentsMd: true, skipSkills: true, skipFts: true, embeddings: false },
        { onProgress: () => undefined },
      );
      expect(first.alreadyUpToDate).not.toBe(true);
    } finally {
      if (prevWorkerTimeout === undefined) {
        delete process.env.GITNEXUS_WORKER_READY_TIMEOUT_MS;
      } else {
        process.env.GITNEXUS_WORKER_READY_TIMEOUT_MS = prevWorkerTimeout;
      }
    }

    const storageDir = path.join(repo, '.gitnexus');
    await makeReadOnly(storageDir);

    const second = await runFullAnalysis(
      repo,
      { skipAgentsMd: true, skipSkills: true, skipFts: true, embeddings: false },
      { onProgress: () => undefined },
    );
    expect(second.alreadyUpToDate).toBe(true);
  }, 180_000);
});
