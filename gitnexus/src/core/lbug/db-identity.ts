import fs from 'fs/promises';

/** Filesystem identity used to detect an index rebuilt/mutated under a live
 *  reader. `ino` catches a full-rebuild unlink+recreate or an atomic-rename
 *  swap; `mtimeMs`+`size` catch an in-place incremental writeback. */
export interface DbIdentity {
  ino: number;
  mtimeMs: number;
  size: number;
}

export async function statDbIdentity(dbPath: string): Promise<DbIdentity | null> {
  try {
    const s = await fs.stat(dbPath);
    return { ino: s.ino, mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    return null;
  }
}

/** True only when both identities are known AND differ. A stat failure
 *  (ENOENT during the brief unlink window of a full rebuild) yields false, so
 *  the reader keeps serving its still-valid open inode until the NEW file
 *  appears with a different identity — avoiding a churn into a failed reopen
 *  mid-rebuild. */
export function dbIdentityChanged(prev: DbIdentity | null, next: DbIdentity | null): boolean {
  if (!prev || !next) return false;
  return prev.ino !== next.ino || prev.mtimeMs !== next.mtimeMs || prev.size !== next.size;
}
