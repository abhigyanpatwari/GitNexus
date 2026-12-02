import fs from 'node:fs/promises';
import path from 'node:path';
import { markFault } from '../../core/fault-class.js';

/**
 * Whether `error` is a path under `root` that is missing, became a directory,
 * or sits under an ancestor that is no longer a directory (`ENOTDIR`), while
 * `root` itself is still a directory, so the path is the caller's rather
 * than a checkout that is gone or no longer a directory. Callers pass only
 * errors from their own reads under `root`, so an error that names no path is
 * taken to come from one; an error that names a path outside `root`, or `root`
 * itself, is not.
 */
export async function missingUnderLiveRoot(error: unknown, root: string): Promise<boolean> {
  const { code, path: failedPath } = (error ?? {}) as NodeJS.ErrnoException;
  if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EISDIR') return false;
  if (typeof failedPath === 'string') {
    const relative = path.relative(path.resolve(root), path.resolve(failedPath));
    const outside =
      !relative ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative);
    if (outside) return false;
  }
  const stat = await fs.stat(root).catch(() => undefined);
  return stat?.isDirectory() === true;
}

/**
 * Rethrow a source read error, marked client when the source vanished, became
 * a directory or lost a directory ancestor since it was read while the
 * repository root is still a directory: the working copy changed, which a
 * fresh preview resolves. A root that is gone or no longer a directory is the
 * server's, whichever read failed first.
 */
export const rethrowVanishedSource =
  (root: string) =>
  async (error: unknown): Promise<never> => {
    if (await missingUnderLiveRoot(error, root)) markFault(error, 'client');
    throw error;
  };
