import { lstat } from 'node:fs/promises';
import { getHeapStatistics } from 'node:v8';
import { ensurePrivateSharedGraph, publishSharedGraph } from '../core/shared-store-analyze.js';
import {
  resolveGraphPath,
  sharedStoreLayout,
  storeRootOfCheckoutSlot,
} from '../storage/shared-store.js';
import { resolveHostAnalysisResources } from '../core/analysis-host-resources.js';
import { readPreparedAnalysis, syncPublishedMetadata } from '../core/analysis-publication.js';
import path from 'node:path';
import { deferredEmbeddingSkip } from '../core/embedding-mode.js';
import { reclaimAnalysisArtifacts } from '../storage/analysis-artifact-cleanup.js';
import { parseIntegerOption } from './int-option.js';
import { cliInfo } from './cli-message.js';
import { getCurrentCommit, getGitRoot } from '../storage/git.js';
import { requireExclusiveIndexLock, sweepStagingArtifacts } from '../storage/index-lock.js';
import { acquireAnalysisSlotLock } from '../storage/analysis-slot-lock.js';
import {
  getStoragePaths,
  loadMeta,
  saveMeta,
  resolveBranchPlacement,
} from '../storage/repo-manager.js';
import {
  requireGraphGeneration,
  syncDeferredVectors,
} from '../core/embeddings/deferred-vector-publication.js';
import {
  decideEmbeddingResume,
  embeddingIdentityDiffers,
  type EmbeddingRunIdentity,
} from '../core/embedding-checkpoint.js';
import { EMBEDDING_DIMS, embeddingDimsMismatch } from '../core/lbug/schema.js';
import type { RepoMeta } from '../storage/repo-manager.js';
import { isHttpMode } from '../core/embeddings/http-client.js';
import {
  ANALYZE_EMBEDDING_INSTALL_TIMEOUT_MS,
  getEmbeddingInstallTimeoutMs,
  getEmbeddingRuntimeDir,
  installEmbeddingRuntime,
} from '../core/embeddings/runtime-install.js';
import {
  assessLocalEmbeddingRuntime,
  localEmbeddingStackMissingMessage,
} from '../core/embeddings/runtime-support.js';

const providerLabel = (identity: EmbeddingRunIdentity): string =>
  identity.runtimeVersion === undefined
    ? identity.provider
    : `${identity.provider}, validation ${identity.runtimeVersion}`;

/** Run the embedding computation phase for a sync command. */
export async function runEmbeddingComputationPhase(
  metadataDirectory: string,
  graphPath: string,
  resources: ReturnType<typeof resolveHostAnalysisResources>,
  repoPath: string,
  expectedGeneration: string | undefined,
  beforeProviderBatch?: () => Promise<void>,
  cliInfoFn: (msg: string) => void = () => {},
): Promise<RepoMeta> {
  if (!isHttpMode()) {
    const assessment = assessLocalEmbeddingRuntime();
    if (assessment.status === 'blocked' || assessment.status === 'prefix-unloadable') {
      throw new Error(assessment.message);
    }
    if (assessment.status === 'needs-install') {
      cliInfoFn(`Local embedding runtime is not installed.`);
      cliInfoFn(`Downloading it now from your npm registry into ${getEmbeddingRuntimeDir()} …`);
      try {
        await installEmbeddingRuntime(
          {},
          getEmbeddingInstallTimeoutMs(ANALYZE_EMBEDDING_INSTALL_TIMEOUT_MS),
        );
      } catch (err) {
        throw new Error(
          `Could not install the embedding runtime: ${err instanceof Error ? err.message : String(err)}\n\n` +
            localEmbeddingStackMissingMessage(),
        );
      }
    }
  }

  cliInfoFn(`Embedding ${repoPath}`);
  let lastPercent = -1;
  const { runAnalysisEmbeddingPhase } = await import('../core/analysis-embedding-phase.js');
  return runAnalysisEmbeddingPhase({
    metadataDirectory,
    graphPath,
    resources,
    nodeLimit: 0,
    beforeProviderBatch,
    expectedGeneration,
    callbacks: {
      onLog: cliInfoFn,
      onProgress: (_phase, percent, message) => {
        const rounded = Math.floor(percent);
        if (rounded !== lastPercent) {
          lastPercent = rounded;
          cliInfoFn(`  ${rounded}% — ${message}`);
        }
      },
    },
  });
}

type EmbeddingsSyncOptions = { branch?: string; generation?: string; nodeLimit?: string };

async function validateSyncSlot(
  metaDir: string,
  placement: { branch?: string },
  options: EmbeddingsSyncOptions,
): Promise<void> {
  // Sync writes the published graph and cannot recover a staged generation.
  // Reject even malformed receipts before sweeping staging files or writing.
  const initial = await loadMeta(metaDir);
  if (options.branch !== undefined && initial && initial.branch !== options.branch) {
    // The resolver intentionally selects the flat slot for an unstamped
    // legacy index. Sync its existing graph without claiming a new owner;
    // a named branch directory or restamped flat slot must still match.
    const unownedFlat =
      placement.branch === undefined && (initial.branch === undefined || initial.branch === '');
    if (!unownedFlat) throw new Error('Requested branch does not own this index slot');
  }
  if (options.generation !== undefined)
    requireGraphGeneration(options.generation, initial?.graphGeneration?.id);
  const recoveryCheckpoint = initial?.embeddingCheckpoint;
  if (recoveryCheckpoint && Object.hasOwn(recoveryCheckpoint, 'recovery')) {
    throw new Error(
      'Cannot sync embeddings: the index checkpoint references staged embeddings. ' +
        'Run `gitnexus analyze` to recover them first.',
    );
  }
  if (await readPreparedAnalysis(metaDir))
    throw new Error('A prepared graph awaits publication. Run gitnexus analyze first.');
}

async function prepareSyncGraph(metaDir: string, repoPath: string) {
  sweepStagingArtifacts(metaDir);
  // Writes go to the slot's own graph. A shared-store checkout that reads an
  // immutable commit graph (#3352) takes a private copy first.
  if (!(await ensurePrivateSharedGraph(metaDir, (m) => console.log(`  ${m}`)))) {
    throw new Error('The shared graph this checkout reads is gone. Run gitnexus analyze first.');
  }
  const meta = await loadMeta(metaDir);
  if (!meta)
    throw new Error(`No GitNexus index found for ${repoPath}. Run gitnexus analyze first.`);
  if (meta.incrementalInProgress || meta.graphWriteCollapsed)
    throw new Error('The structural index is incomplete. Run gitnexus analyze --force first.');
  const lbugPath = resolveGraphPath(metaDir);
  let lbugStat;
  try {
    lbugStat = await lstat(lbugPath);
  } catch {
    throw new Error(
      `The LadybugDB graph store at ${lbugPath} is missing. Run gitnexus analyze first.`,
    );
  }
  if (!lbugStat.isFile()) {
    throw new Error(
      `The LadybugDB graph store at ${lbugPath} is not a usable database file. Run gitnexus analyze first.`,
    );
  }
  return { meta, lbugPath };
}

async function shouldSkipEmbeddingSync(
  metaDir: string,
  meta: RepoMeta,
  generation: string | undefined,
  nodeLimit: number | undefined,
): Promise<boolean> {
  if (meta.embeddingSkipped) {
    const { nodeCount, nodeLimit: priorLimit } = meta.embeddingSkipped;
    if (priorLimit !== nodeLimit) {
      throw new Error(
        `Embeddings skipped: ${nodeCount} graph nodes exceed the ${priorLimit}-node limit. Re-run analyze with a higher limit or --embeddings 0.`,
      );
    }
    await syncPublishedMetadata(metaDir, meta);
    await reclaimAnalysisArtifacts(metaDir, meta);
    cliInfo(`Embeddings skipped: ${nodeCount} graph nodes exceed the ${priorLimit}-node limit.`);
    return true;
  }
  if (nodeLimit === undefined) return false;
  if (!meta.embeddingDeferred) {
    if (meta.vectorGeneration?.graphGeneration === generation) return true;
    throw new Error('--node-limit requires a deferred graph generation');
  }
  const count = meta.stats?.nodes;
  if (count === undefined || !Number.isSafeInteger(count) || count < 0)
    throw new Error('Cannot apply node limit without a verified graph node count.');
  const skip = deferredEmbeddingSkip(count, nodeLimit);
  if (!skip) return false;

  const skipped = { ...meta, embeddingDeferred: undefined, embeddingSkipped: skip };
  await saveMeta(metaDir, skipped);
  await syncPublishedMetadata(metaDir, skipped);
  await reclaimAnalysisArtifacts(metaDir, skipped);
  cliInfo(`Embeddings skipped: ${count} graph nodes exceed the ${nodeLimit}-node limit.`);
  return true;
}

function validateSyncIdentity(meta: RepoMeta, identity: EmbeddingRunIdentity): void {
  if (meta.embeddingCheckpoint) {
    const checkpoint = meta.embeddingCheckpoint;
    const decision = decideEmbeddingResume(checkpoint, identity);
    if (decision.action === 'abort') throw new Error(decision.error);
    // `abandon` on a foreign identity drops the pending set only. Existing
    // rows stay; sync would then embed the holes under the new identity and
    // mix vector spaces. Fail closed — rebuild via analyze.
    //
    // Every kind is gated, `unverified-count` included. Exempting it looked
    // safe because that kind only records "the count could not be read", but
    // `decideEmbeddingResume` returns `abandon` for it BEFORE comparing
    // identity, so the exemption was the only thing standing between a
    // foreign identity and a silently mixed table.
    if (embeddingIdentityDiffers(checkpoint, identity)) {
      throw new Error(
        `Cannot sync embeddings: the index checkpoint was written by ${checkpoint.model} ` +
          `(${providerLabel(checkpoint)}) at ${checkpoint.dimensions} dimensions, but this run ` +
          `resolves ${identity.model} (${providerLabel(identity)}) at ${identity.dimensions}. ` +
          'Run `gitnexus analyze --embeddings --force` to rebuild under the new identity.',
      );
    }
    cliInfo(decision.log);
  }

  // Keep legacy sync's explicit migration requirement; the new vector store
  // can use a different width once analyze has established its own generation.
  if (!meta.graphGeneration && embeddingDimsMismatch(meta.embeddingDims, EMBEDDING_DIMS))
    throw new Error(
      `Cannot sync embeddings: this index stores FLOAT[${meta.embeddingDims}] vectors, ` +
        `but this run embeds at ${EMBEDDING_DIMS} dimensions. Run gitnexus analyze --embeddings --force.`,
    );
}

export async function republishSharedGraph(
  metaDir: string,
  repoPath: string,
  storeRoot: string,
  generation: string | undefined,
): Promise<void> {
  const layout = sharedStoreLayout(path.basename(storeRoot), repoPath);
  if (path.relative(layout.checkoutSlot, metaDir) !== '') return;
  const publication = await acquireAnalysisSlotLock(metaDir, { sweep: false });
  try {
    requireExclusiveIndexLock(publication, 'Cannot lock completed graph for sharing');
    const current = await loadMeta(metaDir);
    if (
      current &&
      current.graphGeneration?.id === generation &&
      !current.embeddingDeferred &&
      !(await readPreparedAnalysis(metaDir))
    ) {
      await publishSharedGraph(layout, repoPath, getCurrentCommit(repoPath), cliInfo);
    }
  } finally {
    publication.release();
  }
}

/** Add missing embeddings directly to a healthy index, checkpointing periodically. */
export const embeddingsSyncCommand = async (
  inputPath?: string,
  options: EmbeddingsSyncOptions = {},
): Promise<void> => {
  const repoPath = inputPath ? path.resolve(inputPath) : getGitRoot(process.cwd());
  if (!repoPath) throw new Error('Not inside a git repository. Pass a repository path.');

  const nodeLimit =
    options.nodeLimit === undefined
      ? undefined
      : parseIntegerOption(options.nodeLimit, '--node-limit', { minimum: 0 });
  if (options.branch === '') throw new Error('--branch must not be empty');
  if (options.generation === '') throw new Error('--generation must not be empty');
  if (nodeLimit !== undefined && options.generation === undefined)
    throw new Error('--node-limit requires a pinned --generation');

  const placement =
    options.branch === undefined ? {} : await resolveBranchPlacement(repoPath, options.branch);
  const { metaPath } = getStoragePaths(repoPath, placement.branch);
  const metaDir = path.dirname(metaPath);
  const reserveEmbeddingResources = () =>
    resolveHostAnalysisResources({
      mainHeapMb: Math.ceil(getHeapStatistics().heap_size_limit / 1024 ** 2),
      includeParsing: false,
      includeEmbeddings: true,
    });
  const preflightResources = nodeLimit === undefined ? reserveEmbeddingResources() : undefined;
  const lock = await acquireAnalysisSlotLock(metaDir, { sweep: false });
  try {
    requireExclusiveIndexLock(
      lock,
      `Cannot acquire the index lock at ${metaDir}; refusing an unlocked embeddings sync.`,
    );
    await validateSyncSlot(metaDir, placement, options);
    const { meta, lbugPath } = await prepareSyncGraph(metaDir, repoPath);
    if (await shouldSkipEmbeddingSync(metaDir, meta, options.generation, nodeLimit)) return;

    const resources = preflightResources ?? reserveEmbeddingResources();
    const { resolveEmbeddingIdentity } = await import('../core/embeddings/embedding-identity.js');
    validateSyncIdentity(meta, resolveEmbeddingIdentity());

    const deferred = Boolean(meta.graphGeneration && meta.embeddingDeferred);
    const completed = deferred
      ? await syncDeferredVectors(
          metaDir,
          meta,
          lbugPath,
          lock,
          async (
            metadataDirectory: string,
            graphPath: string,
            beforeProviderBatch?: () => Promise<void>,
          ): Promise<RepoMeta> => {
            return runEmbeddingComputationPhase(
              metadataDirectory,
              graphPath,
              resources,
              repoPath,
              meta.graphGeneration?.id,
              beforeProviderBatch,
              cliInfo,
            );
          },
        )
      : await runEmbeddingComputationPhase(
          metaDir,
          lbugPath,
          resources,
          repoPath,
          meta.graphGeneration?.id,
          undefined, // beforeProviderBatch is undefined here since it's not needed for non-deferred
          cliInfo,
        );
    // Deferred computation releases the online lock. Only publish from the
    // flat shared checkout slot, after rechecking its current generation.
    const storeRoot = storeRootOfCheckoutSlot(metaDir);
    if (deferred && storeRoot) {
      await republishSharedGraph(metaDir, repoPath, storeRoot, meta.graphGeneration?.id);
    }
    cliInfo(`Embeddings ready: ${completed.stats?.embeddings ?? 0}`);
  } finally {
    lock.release();
  }
};
