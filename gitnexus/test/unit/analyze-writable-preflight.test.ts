import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyzeCommand } from '../../src/cli/analyze.js';
import {
  evaluateAnalyzeWriteNeed,
  hasRetainedAnalysisWork,
  preflightAnalyzeStorage,
  resolveAnalyzePreflightDirs,
  resolvePdgConfig,
} from '../../src/core/analyze-write-preflight.js';
import { SPRING_ROUTE_BINDINGS_FEATURE } from '../../src/core/ingestion/frameworks/spring/analysis-features.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import {
  probeStoragePathWritable,
  StorageNotWritableError,
} from '../../src/storage/storage-resolver.js';
import { resolveSharedStore } from '../../src/storage/shared-store.js';
import { SCHEMA_FINGERPRINT } from '../../src/core/lbug/schema.js';
import { resolveAnalysisFeatureVersions } from '../../src/core/analysis-features.js';
import { ANALYSIS_FEATURES } from '../../src/core/analysis-feature-registry.js';
import { contentRetentionFromEnvironment } from '../../src/core/content-retention.js';
import { getSearchFTSCjkSegmentation } from '../../src/core/search/cjk-segmentation.js';
import { resolveProcessDetectionBudget } from '../../src/core/ingestion/process-detection-budget.js';
import { processCoverageFor } from '../helpers/process-coverage.js';

/** Whether a run may skip the writable probe: the evaluator's verdict is not a known write. */
const shouldSkipWritablePreflight = (
  existingMeta: Parameters<typeof evaluateAnalyzeWriteNeed>[0]['existingMeta'],
  currentCommit: string,
  options: {
    force?: boolean;
    skills?: boolean;
    repairFts?: boolean;
    parseCache?: boolean;
    pdg?: boolean;
    storagePath?: string;
  },
): boolean =>
  evaluateAnalyzeWriteNeed({
    existingMeta,
    currentCommit,
    storagePath: options.storagePath ?? '',
    options: { ...options, useParseCache: options.parseCache !== false },
  }).needsWrite !== true;

const upToDateMeta = (overrides: Record<string, unknown> = {}) => ({
  lastCommit: 'abc123',
  schemaFingerprint: SCHEMA_FINGERPRINT,
  analysisFeatures: resolveAnalysisFeatureVersions(ANALYSIS_FEATURES, []),
  ...processCoverageFor(),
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

  it('rebuilds legacy indexes with no certified process coverage', () => {
    const legacy = {
      ...upToDateMeta(),
      processDetection: undefined,
      processGraphGeneration: undefined,
    };
    expect(shouldSkipWritablePreflight(legacy, 'abc123', {})).toBe(false);

    const stale = {
      ...upToDateMeta(),
      processGraphGeneration: { version: 1 as const, id: 'b'.repeat(32) },
    };
    expect(shouldSkipWritablePreflight(stale, 'abc123', {})).toBe(false);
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
const cleanupActions: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanupActions.length > 0) {
    const fn = cleanupActions.pop();
    try {
      // Restore permissions before the roots below are removed.
      await fn?.();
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

/** A temporary git repository with one commit, cleaned up after the test. */
function commitRepo(prefix: string): { repo: string; head: string } {
  const repo = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 't@t.com');
  git('config', 'user.name', 't');
  writeFileSync(path.join(repo, 'index.ts'), 'export const x = 1;\n');
  git('add', 'index.ts');
  git('commit', '-q', '-m', 'init');
  return { repo, head: git('rev-parse', 'HEAD').trim() };
}

async function makeReadOnly(target: string): Promise<void> {
  if (process.platform === 'win32') {
    const winUser = process.env.USERNAME || os.userInfo().username;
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
    cleanupActions.push(() => fs.chmod(target, 0o755));
  }
}

// Root writes through chmod 0o555, so these read-only setups would not be read-only.
const posixRoot = process.platform !== 'win32' && process.getuid?.() === 0;

describe.skipIf(posixRoot)(
  'writable preflight adoption, direct runFullAnalysis, and read-only up-to-date',
  () => {
    it('adoption: unused read-only shared slot does not reject a writable local resume with retained work', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gx-adopt-'));
      tempRoots.push(root);
      // The shared store lives under the global dir; keep it inside this test's root.
      vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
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
      await expect(resolveAnalyzePreflightDirs(worktreeRepo, { noShare: true })).rejects.toThrow(
        '--no-share',
      );
      expect(path.resolve(storagePath)).toBe(path.resolve(localStorage));

      // Even if the shared store this worktree would otherwise use is read-only,
      // writable local resume succeeds. Its checkout slot stays unused (missing),
      // so a probe of that slot would land on the read-only store root.
      const sharedRoot = resolveSharedStore(worktreeRepo)?.root;
      if (!sharedRoot) throw new Error('expected a shared store for a linked worktree');
      await fs.mkdir(sharedRoot, { recursive: true });
      await makeReadOnly(sharedRoot);
      const resolved = await resolveAnalyzePreflightDirs(worktreeRepo, {});
      expect(path.resolve(resolved.storagePath)).toBe(path.resolve(localStorage));
      await expect(probeStoragePathWritable(storagePath)).resolves.toBeUndefined();
      await expect(probeStoragePathWritable(metaDir)).resolves.toBeUndefined();
      const preflight = () =>
        preflightAnalyzeStorage(worktreeRepo, { repoHasGit: true }, { options: {} });
      await expect(preflight()).resolves.toBeUndefined();

      // When local retained storage itself is read-only, preflight throws StorageNotWritableError naming it.
      await makeReadOnly(localStorage);
      const err = await probeStoragePathWritable(storagePath).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StorageNotWritableError);
      expect((err as Error).message).toContain(localStorage);
      const refused = await preflight().catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(StorageNotWritableError);
      expect((refused as Error).message).toContain(localStorage);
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

    // Only the socket/pipe index lock (Linux, Windows) is taken without writing
    // the index directory. The file lock used elsewhere needs it writable, so a
    // read-only index is refused there instead of being analysed unlocked.
    // The file case is POSIX-only: a denied create on Windows may surface as
    // EPERM, which the file lock treats as contention and waits out.
    const readOnlyCases: Array<['socket' | 'file', boolean]> = [];
    if (process.platform === 'linux' || process.platform === 'win32') {
      readOnlyCases.push(['socket', true]);
    }
    if (process.platform !== 'win32') readOnlyCases.push(['file', false]);

    it.each(readOnlyCases)(
      'read-only up-to-date index with the %s index lock (up to date: %s)',
      async (backend, upToDate) => {
        const { repo } = commitRepo('gx-ro-uptodate-');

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

        vi.stubEnv('GITNEXUS_INDEX_LOCK_BACKEND', backend);
        try {
          const second = runFullAnalysis(
            repo,
            { skipAgentsMd: true, skipSkills: true, skipFts: true, embeddings: false },
            { onProgress: () => undefined },
          );
          if (upToDate) expect((await second).alreadyUpToDate).toBe(true);
          else await expect(second).rejects.toThrow('Cannot acquire the index lock');
        } finally {
          vi.unstubAllEnvs();
        }
      },
      180_000,
    );

    it.skipIf(process.platform === 'win32')(
      'preflight compares a read-only index against the run process-detection budget',
      async () => {
        const { repo, head } = commitRepo('gx-budget-ro-');
        const storageDir = path.join(repo, '.gitnexus');
        await fs.mkdir(storageDir);
        const budget = resolveProcessDetectionBudget({ maxProcessTraceDepth: 4 }, {});
        await fs.writeFile(
          path.join(storageDir, 'gitnexus.json'),
          JSON.stringify(upToDateMeta({ lastCommit: head, ...processCoverageFor(budget) })),
        );
        await makeReadOnly(storageDir);
        const preflight = (processDetectionBudget?: typeof budget) =>
          preflightAnalyzeStorage(
            repo,
            { repoHasGit: true },
            { options: {}, processDetectionBudget },
          );

        // Compared against the default budget the index looks stale, so the probe refuses it.
        await expect(preflight()).rejects.toBeInstanceOf(StorageNotWritableError);
        await expect(preflight(budget)).resolves.toBeUndefined();
      },
    );

    it.skipIf(process.platform === 'win32')(
      'preflight reads a --branch run that owns the flat slot from the flat slot',
      async () => {
        const { repo, head } = commitRepo('gx-branch-flat-ro-');
        const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: repo,
          encoding: 'utf8',
        }).trim();
        const storageDir = path.join(repo, '.gitnexus');
        await fs.mkdir(storageDir);
        const budget = resolveProcessDetectionBudget({}, {});
        const processCoverage = processCoverageFor(budget);
        await fs.writeFile(
          path.join(storageDir, 'gitnexus.json'),
          JSON.stringify(upToDateMeta({ lastCommit: head, branch, ...processCoverage })),
        );
        await makeReadOnly(storageDir);
        const preflight = (label: string) =>
          preflightAnalyzeStorage(
            repo,
            { repoHasGit: true, branch: label },
            { options: {}, processDetectionBudget: budget },
          );

        // The run updates the flat slot in place, as resolveWriteTarget places it.
        await expect(preflight(branch)).resolves.toBeUndefined();
        // Another label gets a new branch slot, which the run must create.
        await expect(preflight('other')).rejects.toBeInstanceOf(StorageNotWritableError);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'analyzeCommand stops before indexing when the index directory is read-only',
      async () => {
        const { repo } = commitRepo('gx-cli-ro-');
        const storageDir = path.join(repo, '.gitnexus');
        await fs.mkdir(storageDir);
        await makeReadOnly(storageDir);
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
          await analyzeCommand(repo, {});
          expect(process.exitCode).toBe(1);
          expect(stderr.mock.calls.join('')).toContain(`not readable: ${storageDir}`);
        } finally {
          stderr.mockRestore();
          process.exitCode = undefined;
        }
      },
    );
  },
);

describe('evaluateAnalyzeWriteNeed reasons', () => {
  const springBound = {
    ...upToDateMeta().analysisFeatures,
    [SPRING_ROUTE_BINDINGS_FEATURE.id]: SPRING_ROUTE_BINDINGS_FEATURE.version,
  };
  it.each<[string, Record<string, unknown>, { pdg?: boolean; dropEmbeddings?: boolean }?]>([
    ['drop-embeddings', {}, { dropEmbeddings: true }],
    ['embedding-checkpoint', { embeddingCheckpoint: { recovery: false } }],
    ['pdg-mode', { pdg: resolvePdgConfig({ pdg: true, pdgMaxFunctionLines: 1 }) }, { pdg: true }],
    ['content-retention', { contentRetention: 'none' }],
    ['graph-write-collapse', { graphWriteCollapsed: true }],
    ['route-hook-config', { routeHookConfig: 'custom' }],
    ['spring-vendor-prefixes', { analysisFeatures: springBound, springVendorPrefixes: 'acme' }],
    ['cjk-segmentation', { cjkSegmentation: 'bigram-x' }],
    ['embedding-dims', { embeddingDims: 1 }],
    ['spring-actuator', { springActuator: { enabled: true } }],
    ['asyncapi', { asyncApiSpec: { enabled: true } }],
    ['include-dot-dirs', { indexCoverage: { includeDotDirs: ['.x'] } }],
  ])('reports %s', (reason, metaOverrides, options = {}) => {
    const verdict = evaluateAnalyzeWriteNeed({
      existingMeta: upToDateMeta(metaOverrides),
      currentCommit: 'abc123',
      storagePath: '',
      options,
    });
    expect(verdict).toMatchObject({ needsWrite: true, reasons: expect.arrayContaining([reason]) });
  });

  it('counts a published checkpoint as a write until the run resumes it', () => {
    const ask = (resumesEmbeddingCheckpoint?: boolean) =>
      evaluateAnalyzeWriteNeed({
        existingMeta: upToDateMeta({ embeddingCheckpoint: { recovery: undefined } }),
        currentCommit: 'abc123',
        storagePath: '',
        options: { graphPublication: 'auto' },
        resumesEmbeddingCheckpoint,
      });
    const written = { needsWrite: true, reasons: ['embedding-checkpoint'] };
    // Before the lock nobody knows yet; either way the run or the embedding phase writes.
    expect(ask()).toMatchObject(written);
    expect(ask(false)).toMatchObject(written);
    // A resumed checkpoint is the embedding phase's, not a reason to skip the up-to-date return.
    expect(ask(true)).toEqual({ needsWrite: 'unknown' });
  });

  it('compares a run that keeps the existing PDG layer with that layer, as the locked run does', () => {
    const ask = (
      pdg: ReturnType<typeof resolvePdgConfig>,
      options: Parameters<typeof evaluateAnalyzeWriteNeed>[0]['options'],
    ) =>
      evaluateAnalyzeWriteNeed({
        existingMeta: upToDateMeta({ pdg }),
        currentCommit: 'abc123',
        storagePath: '',
        options,
      });
    const recorded = resolvePdgConfig({ pdg: true });
    // MCP refresh and auto-sync leave `pdg` unset; under the lock the run adopts `pdg: true`.
    const lockedRun = ask(recorded, { preserveExistingPdg: true, pdg: true });
    expect(lockedRun).toEqual({ needsWrite: 'unknown' });
    expect(ask(recorded, { preserveExistingPdg: true })).toEqual(lockedRun);
    // An index without PDG, and a caller that passes nothing, are unchanged.
    expect(ask(undefined, { preserveExistingPdg: true })).toEqual({ needsWrite: 'unknown' });
    expect(ask(undefined, {})).toEqual({ needsWrite: 'unknown' });
    expect(ask(recorded, {})).toMatchObject({ needsWrite: true, reasons: ['pdg-mode'] });
    // An explicit value still wins.
    expect(ask(recorded, { preserveExistingPdg: true, pdg: false })).toMatchObject({
      needsWrite: true,
      reasons: ['pdg-mode'],
    });
  });

  it('reports a known costly mismatch, and rules a write out only once every costly gate is known', () => {
    const ask = (expensiveGates: Record<string, boolean | undefined>) =>
      evaluateAnalyzeWriteNeed({
        existingMeta: upToDateMeta(),
        currentCommit: 'abc123',
        storagePath: '',
        options: {},
        expensiveGates,
      });
    const known = {
      parserIdentityMismatch: false,
      runnerIdentityMismatch: false,
      ftsModeChanged: false,
      storageCompactionNeeded: false,
      workingTreeNeedsWrite: false,
    };
    expect(ask({ ...known, workingTreeNeedsWrite: undefined })).toEqual({ needsWrite: 'unknown' });
    expect(ask(known)).toEqual({ needsWrite: false });
    expect(ask({ ...known, parserIdentityMismatch: true, ftsModeChanged: true })).toMatchObject({
      needsWrite: true,
      reasons: ['parser-identity', 'fts-mode-changed'],
    });
    // A known mismatch already decides the write; an unknown gate cannot undo it.
    expect(
      ask({ ...known, parserIdentityMismatch: true, workingTreeNeedsWrite: undefined }),
    ).toMatchObject({ needsWrite: true, reasons: ['parser-identity'] });
  });
});

describe('hasRetainedAnalysisWork', () => {
  it('finds unfinished work in the slot or one of its branch slots', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gx-retained-'));
    tempRoots.push(root);
    expect(await hasRetainedAnalysisWork(root)).toBe(false);
    await fs.mkdir(path.join(root, 'branches', 'feature'), { recursive: true });
    expect(await hasRetainedAnalysisWork(root)).toBe(false);
    await fs.writeFile(path.join(root, 'branches', 'feature', 'analysis-publication.json'), '{}');
    expect(await hasRetainedAnalysisWork(root)).toBe(true);
  });

  it('treats a present source-worktree pin as retained work without shareWith', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gx-retained-'));
    tempRoots.push(root);
    const branch = path.join(root, 'branches', 'feature');
    await fs.mkdir(branch, { recursive: true });
    await fs.writeFile(path.join(branch, 'meta.json'), JSON.stringify({ repoPath: root }));
    expect(await hasRetainedAnalysisWork(root)).toBe(true);
    expect(await hasRetainedAnalysisWork(root, { shareWith: 'other' })).toBe(false);
  });

  it('detects retained embedding metadata on the root slot', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gx-retained-'));
    tempRoots.push(root);
    await fs.writeFile(path.join(root, 'meta.json'), JSON.stringify({ embeddingDeferred: true }));
    expect(await hasRetainedAnalysisWork(root)).toBe(true);
  });
});

describe('preflightAnalyzeStorage', () => {
  it('uses the destination commit when an optional source path is empty', async () => {
    const { repo, head } = commitRepo('gx-empty-source-');
    const git = await import('../../src/storage/git.js');
    const readCommit = vi.spyOn(git, 'getCurrentCommit');
    try {
      await fs.mkdir(path.join(repo, '.gitnexus'));
      await fs.writeFile(
        path.join(repo, '.gitnexus', 'gitnexus.json'),
        JSON.stringify(upToDateMeta({ lastCommit: head })),
      );
      await preflightAnalyzeStorage(
        repo,
        { repoHasGit: true, sourceWorktree: '' },
        { options: {} },
      );
      expect(readCommit).toHaveBeenCalledWith(repo);
    } finally {
      readCommit.mockRestore();
    }
  });

  it('probes the branch slot as well as the flat slot when the run writes', async () => {
    const { repo } = commitRepo('gx-branch-probe-');
    // A flat slot owned by another branch places `feature` in its own branch slot.
    await fs.mkdir(path.join(repo, '.gitnexus'));
    await fs.writeFile(
      path.join(repo, '.gitnexus', 'gitnexus.json'),
      JSON.stringify(upToDateMeta({ branch: 'owner' })),
    );
    await expect(
      preflightAnalyzeStorage(
        repo,
        { repoHasGit: true, branch: 'feature' },
        { options: { force: true } },
      ),
    ).resolves.toBeUndefined();
  });
});

describe('resolveAnalyzePreflightDirs retained local storage', () => {
  it('keeps previous local storage when shareWith resolves but local has retained work', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hit231-'));
    const home = path.join(root, 'home');
    await fs.mkdir(home, { recursive: true });
    vi.stubEnv('GITNEXUS_HOME', home);
    vi.stubEnv('GITNEXUS_STORAGE_PATH', '');

    const repo = path.join(root, 'repo');
    await fs.mkdir(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 't@t.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo });
    await fs.writeFile(path.join(repo, 'a.ts'), 'export const a=1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

    const prev = path.join(root, 'prev-storage');
    await fs.mkdir(prev, { recursive: true });
    await fs.writeFile(
      path.join(prev, 'meta.json'),
      JSON.stringify({
        repoPath: repo,
        indexedAt: '',
        lastCommit: 'x',
        embeddingDeferred: true,
        graphGeneration: { version: 1, id: 'a'.repeat(32), coveredContent: 'b'.repeat(64) },
      }),
    );
    vi.stubEnv('GITNEXUS_STORAGE_PATH', prev);

    const storeRoot = path.join(home, 'stores', 'mystore');
    const targetSlot = path.join(storeRoot, 'checkouts', 'targetslot');
    await fs.mkdir(targetSlot, { recursive: true });
    await fs.writeFile(
      path.join(home, 'registry.json'),
      JSON.stringify({
        version: 2,
        repos: [
          {
            name: 'target',
            repoPath: path.join(root, 'target'),
            storagePath: targetSlot,
            lastIndexedAt: '2024-01-01T00:00:00.000Z',
          },
        ],
      }),
    );
    const targetRepo = path.join(root, 'target');
    await fs.mkdir(targetRepo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: targetRepo });
    execFileSync('git', ['config', 'user.email', 't@t.com'], { cwd: targetRepo });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: targetRepo });
    await fs.writeFile(path.join(targetRepo, 'a.ts'), 'export const a=1;\n');
    execFileSync('git', ['add', '.'], { cwd: targetRepo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: targetRepo });

    const res = await resolveAnalyzePreflightDirs(repo, { shareWith: 'target' });
    expect(res.storagePath).toBe(prev);
    expect(res.sharedStore).toBeUndefined();

    await fs.rm(root, { recursive: true, force: true });
  });
});
