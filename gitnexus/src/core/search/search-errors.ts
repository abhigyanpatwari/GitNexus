import { EMBEDDING_TABLE_NAME } from 'gitnexus-shared';

/** Request-scoped diagnostics for lookups that can fail after vector ranking succeeds. */
export interface SemanticSearchDiagnostics {
  metadataErrorCategory?: string;
}

export const SEMANTIC_METADATA_WARNING =
  'Semantic search is incomplete because a metadata lookup failed. Some matches may be missing.';

/** A legacy embedding table is optional only when the receipt expects no vectors. */
export function checkEmptyLegacyEmbeddings(recordedCount = 0): void {
  if (Number.isSafeInteger(recordedCount) && recordedCount > 0) {
    throw new Error('Legacy embedding coverage does not match the recorded count');
  }
}

/** Only the initial legacy probe can treat a missing embedding table as an empty index. */
export function isMissingLegacyEmbeddingTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : error;
  if (typeof message !== 'string') return false;
  // LADYBUGDB-CONTRACT: "Binder exception: Table CodeEmbedding does not exist."
  const missing = /(?:^|:\s*)Table (\w+) does not exist\b/i.exec(message);
  return missing?.[1] === EMBEDDING_TABLE_NAME;
}

/** Preserve a failed checkout's category without passing native error details to HTTP callers. */
export class VectorExtensionLoadError extends Error {
  readonly category: string;

  constructor(reason: unknown) {
    super('Published VECTOR extension could not load');
    const category = classifySemanticSearchError(reason);
    this.category = category === 'unexpected-error' ? 'vector-extension-unavailable' : category;
  }
}

/** Classify semantic failures without exposing the error message, stack, or cause. */
export function classifySemanticSearchError(err: unknown): string {
  if (err instanceof VectorExtensionLoadError) return err.category;
  if (!(err instanceof Error) && typeof err !== 'string') return 'unexpected-error';
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : err;
  if (/buffer pool|unable to allocate memory/i.test(msg)) return 'buffer-pool-exhausted';
  if (/VECTOR extension unavailable/i.test(msg)) return 'vector-extension-unavailable';
  if (/different resource reservation/i.test(msg)) return 'resource-reservation-mismatch';
  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    /timed?\s*out|\btimeout\b|\bETIMEDOUT\b/i.test(msg)
  ) {
    return 'timeout';
  }
  if (name === 'HttpEmbeddingError') return 'http-embedding-error';
  if (
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|unreachable|socket hang up|\bnetwork\b/i.test(
      msg,
    )
  ) {
    return 'network-error';
  }
  if (/query embedding does not match/i.test(msg)) return 'invalid-query-embedding';
  if (/unverified|coverage does not match/i.test(msg)) {
    return 'publication-unverified';
  }
  if (isBenignMissingTableError(msg)) return 'missing-table';
  if (
    /ladybug|lbug|\bwal\b|corrupt|binder exception|catalog exception|runtime exception/i.test(msg)
  ) {
    return 'database-error';
  }
  return 'unexpected-error';
}

/**
 * A "missing table/label/relation" prepare error is benign for the query tool's
 * best-effort enrichment: a repo analyzed without processes or communities simply
 * has no `Process`/`Community` tables, so the `STEP_IN_PROCESS` / `MEMBER_OF`
 * enrichment queries fail to prepare. That is a normal configuration, NOT a
 * degraded result — it must not raise the `partial` flag (which callers would
 * then learn to ignore). Real failures (timeouts, locks, native faults) do.
 */
export function isBenignMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : err;
  if (typeof msg !== 'string') return false;
  // A missing file, executable, or symbol is an operational failure (#2283).
  if (/\bunknown (table|label)\b/i.test(msg)) return true;
  if (/\bno such (table|label|rel|relation|relationship)\b/i.test(msg)) return true;
  return /\b(table|label|rel|relation|relationship|column|property)\b[^\n]*\b(does not exist|not defined|not found)\b/i.test(
    msg,
  );
}
