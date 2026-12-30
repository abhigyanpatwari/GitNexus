/** Classify semantic failures without exposing the error message, stack, or cause. */
export function classifySemanticSearchError(err: unknown): string {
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
  if (/unverified|coverage does not match|vector dimensions/i.test(msg)) {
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
  const msg = err instanceof Error ? err.message : String(err ?? '');
  // The `not (defined|found)` arm is scoped to a schema object (table/label/
  // rel/column/property), mirroring lbug-adapter's isMissingColumnError
  // (`/(table|column|property).*not found/i`): an unscoped "not found" matched
  // operation failures like `rg: not found` (ripgrep absent) or `Symbol not
  // found`, which this helper would then silently demote to `debug` (#2283).
  return /does not exist|no such (table|label|rel)|unknown (table|label)|(table|label|rel|column|property)[^\n]*\bnot (defined|found)\b/i.test(
    msg,
  );
}
