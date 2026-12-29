import path from 'node:path';
import { pinDeferredVector, vectorReadIsCurrent } from '../../storage/deferred-vector-readers.js';
import { isMissingFilesystemError } from '../../storage/repo-meta.js';
import type { RepoMeta } from '../../storage/repo-meta.js';
import type { EmbeddingIdentity } from './embedding-identity.js';
import { embeddingVectorIdentity, legacyVectorsServable } from './embedding-job-identity.js';
import {
  assertOwnedVectorGeneration,
  selectVectorGeneration,
} from '../../storage/vector-generation.js';
import {
  initLbug,
  pinRepo,
  executeParameterized,
  ensureVectorExtension,
  getMaxResidentRepos,
  addPoolCloseListener,
} from '../lbug/pool-adapter.js';
import { VECTOR_STORE_SCHEMA } from '../lbug/vector-store.js';
import { getExactScanLimit } from '../platform/capabilities.js';
import { collectBestChunks } from './types.js';
import { rankExactEmbeddingRows, type ExactSearchChunk } from './exact-search.js';
import { assertQueryIdentity, rethrowSymbolIdentityError } from '../lbug/query-result-integrity.js';
import { effectiveRamBytes } from '../ingestion/utils/effective-ram.js';
import { logger } from '../logger.js';

const MIB = 1024 * 1024;
export const MIN_VECTOR_READER_POOL_BYTES = 64 * MIB;
export const MAX_VECTOR_READER_POOL_BYTES = 2048 * MIB;

interface ActiveVectorReservation {
  bufferPoolBytes: number;
  paths: Set<string>;
}

const activeVectorReservations = new Map<string, ActiveVectorReservation>();
const activeArtifactByPath = new Map<string, string>();
let poolCloseListenerRegistered = false;

function releaseActiveVectorReservation(dbPath: string): void {
  const artifactIdentity = activeArtifactByPath.get(dbPath);
  if (!artifactIdentity) return;
  activeArtifactByPath.delete(dbPath);
  const entry = activeVectorReservations.get(artifactIdentity);
  if (!entry) return;
  entry.paths.delete(dbPath);
  if (entry.paths.size === 0) {
    activeVectorReservations.delete(artifactIdentity);
  }
}

function recordActiveVectorReservation(
  dbPath: string,
  artifactIdentity: string,
  bufferPoolBytes: number,
): void {
  const previousArtifact = activeArtifactByPath.get(dbPath);
  if (previousArtifact && previousArtifact !== artifactIdentity) {
    releaseActiveVectorReservation(dbPath);
  }
  let entry = activeVectorReservations.get(artifactIdentity);
  if (!entry) {
    entry = { bufferPoolBytes, paths: new Set() };
    activeVectorReservations.set(artifactIdentity, entry);
  }
  entry.paths.add(dbPath);
  activeArtifactByPath.set(dbPath, artifactIdentity);
}

function ensurePoolCloseListener(): void {
  if (poolCloseListenerRegistered) return;
  poolCloseListenerRegistered = true;
  addPoolCloseListener((repoId) => {
    releaseActiveVectorReservation(repoId);
  });
}

/**
 * Size the read-only LadybugDB vector buffer pool for a published generation.
 * Scales from the artifact's float32 footprint (chunks * dimensions) so large
 * HNSW stores (e.g. ~480k x 1024-d) do not exhaust the historical 64 MiB pool,
 * while dividing the 25%-of-RAM aggregate vector allowance across all resident
 * vector slots (`maxResidentPools`, default `getMaxResidentRepos()`), capped at
 * 2 GiB per reader and floored at 64 MiB.
 */
export function resolveVectorReaderPoolBytes(
  chunks: number,
  dimensions: number,
  effectiveMemoryBytes: number = effectiveRamBytes(),
  maxResidentPools: number = getMaxResidentRepos(),
): number {
  if (
    !Number.isFinite(chunks) ||
    chunks <= 0 ||
    !Number.isFinite(dimensions) ||
    dimensions <= 0
  ) {
    return MIN_VECTOR_READER_POOL_BYTES;
  }
  // 0.5x raw float32 footprint (2 bytes/dim) covers HNSW traversal working set
  // (~937 MiB for 479k x 1024-d, well above the 512 MiB verified floor) without
  // reserving the entire dense matrix on small or medium repos.
  const estimatedMb = Math.ceil((chunks * dimensions * 2) / MIB);
  const residentSlots =
    Number.isSafeInteger(maxResidentPools) && maxResidentPools > 0 ? maxResidentPools : 1;
  const perReaderRamCapMb =
    Number.isFinite(effectiveMemoryBytes) && effectiveMemoryBytes > 0
      ? Math.floor((effectiveMemoryBytes * 0.25) / residentSlots / MIB)
      : Math.floor(MIN_VECTOR_READER_POOL_BYTES / MIB);
  const maxMb = Math.min(Math.floor(MAX_VECTOR_READER_POOL_BYTES / MIB), perReaderRamCapMb);
  const minMb = Math.floor(MIN_VECTOR_READER_POOL_BYTES / MIB);
  return Math.max(minMb, Math.min(estimatedMb, maxMb)) * MIB;
}

export interface VectorSearchSnapshot {
  metadataDirectory: string;
  metadata: RepoMeta | null;
  graphPath: string;
}

const configuredIdentity = async (): Promise<EmbeddingIdentity> => {
  const { resolveEmbeddingIdentity } = await import('./embedding-identity.js');
  return resolveEmbeddingIdentity();
};

/** null means a legacy monolithic reader is required. An empty array is a
 * deliberate unavailable lane and must not fall through to legacy vectors. */
export async function searchVectorGeneration(
  snapshot: VectorSearchSnapshot,
  embed: () => Promise<readonly number[]>,
  limit: number,
  maxDistance: number,
  resolveIdentity: () => Promise<EmbeddingIdentity> = configuredIdentity,
): Promise<ExactSearchChunk[] | null> {
  const exactLimit = getExactScanLimit();
  const selected = selectVectorGeneration(
    snapshot.metadataDirectory,
    snapshot.metadata,
    snapshot.graphPath,
    exactLimit,
  );
  if (selected.kind === 'legacy') {
    if (!legacyVectorsServable(await resolveIdentity())) {
      logger.warn(
        'Local embedding validation changed; run analyze --embeddings to rebuild. Existing vectors are retained.',
      );
      return [];
    }
    return null;
  }
  if (selected.kind !== 'ready') return [];
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000 || !Number.isFinite(maxDistance))
    throw new Error('Invalid vector search bounds');
  const identity = await resolveIdentity();
  if (embeddingVectorIdentity(identity) !== selected.generation.vectorIdentity) {
    logger.warn(
      'Embedding vector space changed; run analyze --embeddings to rebuild. Existing vectors are retained.',
    );
    return [];
  }
  const dbPath = selected.path;
  const artifactIdentity = selected.generation.artifactIdentity ?? selected.generation.identity;
  // Deferred workers publish a private artifact incarnation. Older completed
  // receipts also carried the deferred model stamp after publication.
  const deferred =
    snapshot.metadata &&
    (snapshot.metadata.deferredVectorIdentity ||
      artifactIdentity !== selected.generation.identity ||
      (snapshot.metadata.vectorGeneration &&
        path.basename(path.dirname(snapshot.metadataDirectory)) === 'branches'))
      ? snapshot.metadata
      : undefined;
  const open = async () => {
    await assertOwnedVectorGeneration(snapshot.metadataDirectory, artifactIdentity);
    ensurePoolCloseListener();
    // Keep the reservation stable while this artifact handle (or a hard-linked
    // sibling) remains resident in pool-adapter; dynamic cgroup memory-limit
    // changes would otherwise fail initLbug's reservation equality check until
    // the handle closes and reopens cleanly.
    const existingReservation = activeVectorReservations.get(artifactIdentity);
    const bufferPoolBytes =
      existingReservation?.bufferPoolBytes ??
      resolveVectorReaderPoolBytes(selected.generation.chunks, selected.generation.dimensions);
    await initLbug(dbPath, dbPath, {
      kind: 'vector',
      bufferPoolBytes,
      threads: 2,
    });
    recordActiveVectorReservation(dbPath, artifactIdentity, bufferPoolBytes);
  };
  let unpin: (() => Promise<void>) | undefined;
  const release = pinRepo(dbPath);
  try {
    if (deferred) {
      unpin = await pinDeferredVector(snapshot.metadataDirectory, deferred, open);
      if (!unpin) return [];
    } else {
      await open();
    }
    const execute = (query: string, parameters: Record<string, unknown> = {}) =>
      executeParameterized(dbPath, query, parameters);
    const artifact = await execute(
      "MATCH (a:EmbeddingArtifact {id:'artifact'}) RETURN a.identity AS identity, a.schema AS schema, a.dimensions AS dimensions, a.complete AS complete, a.indexKind AS kind",
    );
    const proof = artifact[0];
    if (
      artifact.length !== 1 ||
      proof.identity !== artifactIdentity ||
      proof.schema !== VECTOR_STORE_SCHEMA ||
      Number(proof.dimensions) !== selected.generation.dimensions ||
      proof.complete !== true ||
      proof.kind !== selected.generation.indexKind
    )
      throw new Error('Published vector identity is unverified');
    const annReady =
      selected.generation.indexKind === 'hnsw' &&
      (await ensureVectorExtension(dbPath).catch((error: unknown) => {
        logger.warn(
          { err: error },
          'Published VECTOR extension could not load; checking the bounded exact-search fallback',
        );
        return false;
      }));
    if (!annReady && selected.generation.chunks > exactLimit) return [];
    // Neither a metadata pointer nor a timestamp alone authorizes a model call.
    const query = await embed();
    if (
      query.length !== selected.generation.dimensions ||
      query.some((value) => !Number.isFinite(value))
    )
      throw new Error('Query embedding does not match the published vector dimensions');
    if (annReady) {
      try {
        const best = await collectBestChunks(limit, async (fetchLimit) => {
          const rows = await execute(
            `CALL QUERY_VECTOR_INDEX('CodeEmbedding', 'code_embedding_idx', $vector, $limit)
            YIELD node AS emb, distance WITH emb, distance WHERE distance < $distance
            RETURN emb.nodeId AS nodeId, emb.chunkIndex AS chunkIndex, emb.startLine AS startLine, emb.endLine AS endLine, distance ORDER BY distance`,
            { vector: [...query], limit: fetchLimit, distance: maxDistance },
          );
          return rows.map((row) => {
            assertQueryIdentity(row, 'nodeId', 0);
            return row as ExactSearchChunk;
          });
        });
        if (best.size > 0) return [...best].map(([nodeId, chunk]) => ({ nodeId, ...chunk }));
      } catch (error) {
        rethrowSymbolIdentityError(error);
        if (selected.generation.chunks > exactLimit) throw error;
      }
    }
    if (selected.generation.chunks > exactLimit) return [];
    // determinism: probe — fetch the entire verified set; reject partial or oversized coverage before ranking.
    const rows =
      await execute(`MATCH (e:CodeEmbedding) RETURN e.nodeId AS nodeId, e.chunkIndex AS chunkIndex,
      e.startLine AS startLine, e.endLine AS endLine, e.embedding AS embedding LIMIT ${exactLimit + 1}`);
    if (rows.length !== selected.generation.chunks || rows.length > exactLimit)
      throw new Error('Published vector coverage does not match its receipt');
    for (const row of rows) assertQueryIdentity(row, 'nodeId', 0);
    const seen = new Set<string>();
    return rankExactEmbeddingRows(rows, query, rows.length, maxDistance)
      .filter((row) => {
        if (seen.has(row.nodeId)) return false;
        seen.add(row.nodeId);
        return true;
      })
      .slice(0, limit);
  } catch (error) {
    if (deferred && isMissingFilesystemError(error)) {
      if (await vectorReadIsCurrent(snapshot.metadataDirectory, deferred)) {
        logger.warn(
          { err: error },
          'Deferred vector artifact missing while metadata is still current; treating as unavailable',
        );
      }
      return [];
    }
    throw error;
  } finally {
    release();
    await unpin?.();
  }
}
