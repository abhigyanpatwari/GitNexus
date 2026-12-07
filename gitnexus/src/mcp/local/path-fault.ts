import fs from 'node:fs/promises';
import path from 'node:path';
import { markFault, markPathFault } from '../../core/fault-class.js';

const MISSING_PATH_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

/** `error[key]`, or undefined when reading it throws (a getter or proxy trap). */
function fieldOf(error: unknown, key: 'code' | 'path'): unknown {
  try {
    return (error as Record<string, unknown> | null | undefined)?.[key];
  } catch {
    return undefined;
  }
}

/** Whether `failedPath` is `root` itself, lies under it, or lies outside it. */
function placeOf(failedPath: string, root: string): 'root' | 'under' | 'outside' {
  const relative = path.relative(path.resolve(root), path.resolve(failedPath));
  if (!relative) return 'root';
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    ? 'outside'
    : 'under';
}

/**
 * Where `failedPath` lies relative to `root`, by its spelling or else by the
 * root's real path while the root resolves: a root registered through a
 * symlink still contains the real paths that reads under it report.
 */
async function placeUnderRoot(
  failedPath: string,
  root: string,
): Promise<'root' | 'under' | 'outside'> {
  const spelled = placeOf(failedPath, root);
  if (spelled !== 'outside') return spelled;
  const real = await fs.realpath(root).catch(() => undefined);
  return real === undefined || real === path.resolve(root) ? spelled : placeOf(failedPath, real);
}

async function isLiveDirectory(root: string): Promise<boolean> {
  const stat = await fs.stat(root).catch(() => undefined);
  return stat?.isDirectory() === true;
}

/**
 * Whether `error` is a path under `root` that is missing, became a directory,
 * or sits under an ancestor that is no longer a directory (`ENOTDIR`), while
 * `root` itself is still a directory, so the path is the caller's rather
 * than a checkout that is gone or no longer a directory. Callers pass only
 * errors from their own reads under `root`, so an error that names no path is
 * taken to come from one; an error that names a path outside `root`, or `root`
 * itself, is not. A path counts as under `root` when it is spelled under it or
 * under the real path `root` resolves to.
 */
export async function missingUnderLiveRoot(error: unknown, root: string): Promise<boolean> {
  const code = fieldOf(error, 'code');
  if (typeof code !== 'string' || !MISSING_PATH_CODES.has(code)) return false;
  const failedPath = fieldOf(error, 'path');
  if (typeof failedPath === 'string' && (await placeUnderRoot(failedPath, root)) !== 'under')
    return false;
  return isLiveDirectory(root);
}

/**
 * Mark an error from a read under `root`, whether it resolves a path or reads
 * one that resolved. A missing path is the caller's only while `root` is still
 * a directory, and so is an `EISDIR` naming `root` itself, which proves `root`
 * is a directory the caller named. Any other path code (a symlink swapped for
 * a loop, a rejected name) is classed by `markPathFault` by code; I/O and
 * permission errors stay unmarked.
 */
export async function markResolvedReadFault<T>(error: T, root: string): Promise<T> {
  const code = fieldOf(error, 'code');
  if (typeof code !== 'string' || !MISSING_PATH_CODES.has(code)) return markPathFault(error);
  const failedPath = fieldOf(error, 'path');
  const namesRoot =
    code === 'EISDIR' &&
    typeof failedPath === 'string' &&
    (await placeUnderRoot(failedPath, root)) === 'root';
  const callers = namesRoot ? await isLiveDirectory(root) : await missingUnderLiveRoot(error, root);
  return callers ? markFault(error, 'client') : error;
}

/**
 * Rethrow a source read error marked as `markResolvedReadFault` marks it: a
 * source that vanished, became a directory, lost a directory ancestor or was
 * swapped for a symlink loop since it was read is the caller's, since the
 * working copy changed and a fresh preview resolves it. A missing source under
 * a root that is gone or no longer a directory is the server's, whichever read
 * failed first.
 */
export const rethrowVanishedSource =
  (root: string) =>
  async (error: unknown): Promise<never> => {
    throw await markResolvedReadFault(error, root);
  };
