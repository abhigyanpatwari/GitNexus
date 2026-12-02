import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Whether `error` is a path under `root` that is missing or became a directory
 * while `root` itself is still a directory, so the path is the caller's rather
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
