import fs from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';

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

// Preserve full integer precision in the publication receipt.
const fileStamp = ({ dev, ino, ctimeNs, mtimeNs, size }: BigIntStats) =>
  [dev, ino, ctimeNs, mtimeNs, size].join(',');

/** Adding or removing a link can advance ctime. All other fields must match. */
const matchesLinkChange = (expected: string, current: string) => {
  const before = expected.split(',');
  const after = current.split(',');
  return (
    before.length === after.length &&
    /^\d+$/.test(before[2]) &&
    BigInt(before[2]) <= BigInt(after[2]) &&
    after.every((value, field) => field === 2 || value === before[field])
  );
};

/** Only a regular, single-link graph can be certified for shared promotion. */
export async function capturePrivateGraph(file: string) {
  try {
    const stat = await fs.lstat(file, { bigint: true });
    if (stat.isFile() && stat.ino && stat.nlink === 1n) return fileStamp(stat);
  } catch {
    return;
  }
}

/** The writer holds the slot. Clone one private graph into its exclusive
 * staging name. A filesystem without reflinks needs one graph of space. */
export async function copyPrivateGraph(source: string, destination: string) {
  const before = await fs.lstat(source, { bigint: true });
  if (!before.isFile() || !before.ino || before.nlink !== 1n)
    throw new Error('Expected a private graph before copying.');
  try {
    await fs.copyFile(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code !== 'ENOSPC' && code !== 'EDQUOT') throw error;
    throw Object.assign(
      new Error(
        `Insufficient space to retain the previous graph. Free up to ${before.size} bytes and retry analysis. ${message}`,
        { cause: error },
      ),
      { code },
    );
  }
  try {
    const copy = await fs.lstat(destination, { bigint: true });
    if (
      !copy.isFile() ||
      !copy.ino ||
      copy.nlink !== 1n ||
      copy.size !== before.size ||
      (copy.dev === before.dev && copy.ino === before.ino) ||
      fileStamp(before) !== (await capturePrivateGraph(source))
    )
      throw new Error('The graph changed while copying the prior index.');
    return fileStamp(copy);
  } catch (error) {
    await fs.unlink(destination).catch(() => {});
    throw error;
  }
}

/** A POSIX rename consumes the writer's unique staging name. The only
 * permitted extra link is the writer's own temporary name for the prior
 * graph. This is never evidence about an in-place write. */
export async function captureSwapInputs(
  staged: string,
  live: string,
  linked = false,
  beforeLink?: string,
  previous = `${staged}.previous`,
) {
  try {
    const [source, target, prior] = await Promise.all([
      fs.lstat(staged, { bigint: true }),
      fs.lstat(live, { bigint: true }),
      linked ? fs.lstat(previous, { bigint: true }) : undefined,
    ]);
    if (
      !source.isFile() ||
      !target.isFile() ||
      !source.ino ||
      !target.ino ||
      source.dev !== target.dev ||
      source.ino === target.ino ||
      source.nlink !== 1n ||
      target.nlink !== (linked ? 2n : 1n) ||
      (prior && (!prior.isFile() || prior.nlink !== 2n || fileStamp(prior) !== fileStamp(target)))
    )
      return;
    const from = fileStamp(source);
    const to = fileStamp(target);
    if (beforeLink) {
      const [stage, original] = beforeLink.split('/');
      if (from !== stage || !matchesLinkChange(original, to)) return;
    }
    return (linked ? 'linked:' : '') + from + '/' + to;
  } catch {
    return;
  }
}

/** Rename normally changes both inodes' ctime together. The CLI can hold
 * the new graph until process exit and flush it again after rename. Only
 * that same replacement can advance its write time, never the old graph. */
const matchesReplacement = (expected: string, current: string, retiredAt?: string) => {
  const [dev, ino, changed, modified, size] = current.split(',');
  if (changed === retiredAt) return matchesLinkChange(expected, current);
  const before = expected.split(',');
  // Before rename there is no retirement time. A recovery stage can
  // have been created long after the original predecessor link.
  const boundary = retiredAt ?? before[2];
  return (
    before.length === 5 &&
    before[0] === dev &&
    before[1] === ino &&
    before[4] === size &&
    changed === modified &&
    /^\d+$/.test(before[2]) &&
    /^\d+$/.test(before[3]) &&
    BigInt(before[2]) <= BigInt(boundary) &&
    BigInt(boundary) < BigInt(changed) &&
    BigInt(before[3]) < BigInt(modified)
  );
};

/** A rejected rename can also leave the CLI flushing its unpublished
 * staging file on exit. Only the original, unchanged live graph is read.
 * Writers still require exact equality before rollback. */
export function matchesPendingSwap(expected: string, current: string) {
  if (expected === current) return true;
  if (!expected.startsWith('linked:') || !current.startsWith('linked:')) return false;
  const original = expected.slice('linked:'.length).split('/');
  const [staged, live] = current.slice('linked:'.length).split('/');
  return original.length === 2 && original[1] === live && matchesReplacement(original[0], staged);
}

/** After rename the replacement occupies the live name and the old graph
 * is isolated at its one remaining link. Both complete stamps must remain
 * stable through the native probe. A missing stage alone proves nothing. */
export async function captureRetainedSwap(
  staged: string,
  live: string,
  inputs: string,
  previous = `${staged}.previous`,
) {
  if (!inputs.startsWith('linked:')) return;
  try {
    await fs.lstat(staged);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  const after = await captureSwapInputs(live, previous);
  if (!after) return;
  const original = inputs.slice('linked:'.length).split('/');
  const [replacement, retained] = after.split('/');
  if (
    original.length !== 2 ||
    !matchesReplacement(original[0], replacement, retained.split(',')[2]) ||
    !matchesLinkChange(original[1], retained)
  )
    return;
  return after;
}
