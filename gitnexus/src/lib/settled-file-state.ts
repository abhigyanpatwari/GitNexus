import { statSync } from 'node:fs';

// A write inside one filesystem timestamp tick can keep the old state.
const SETTLED_MS = 2_000;

/**
 * A value that changes when the file does, or undefined when the file is missing or was written
 * so recently that another write could go unnoticed. To remember what a read returned, take the
 * state before the read: a file replaced in between then differs from it later.
 */
export function settledFileState(file: string, now = Date.now()): string | undefined {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
    const newest = BigInt(now - SETTLED_MS) * 1_000_000n;
    if (mtimeNs > newest || ctimeNs > newest) return undefined;
    return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
  } catch {
    return undefined;
  }
}
