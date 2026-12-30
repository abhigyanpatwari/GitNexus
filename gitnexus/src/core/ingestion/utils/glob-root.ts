import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * The directory to start a `**` glob from. glob does not walk `**` into a
 * symbolic link, and a Windows directory junction or a symlinked repository
 * root is one, so a glob started at such a root lists nothing (#4851).
 *
 * Only a root that is itself a link is resolved; any other path is returned
 * unchanged. The real path is the same directory, so paths relative to it do
 * not change. A link that cannot be resolved throws: globbing the link instead
 * would report an empty repository.
 */
export async function resolveGlobRoot(repoPath: string): Promise<string> {
  const root = path.resolve(repoPath);
  try {
    if (!(await fs.lstat(root)).isSymbolicLink()) return repoPath;
  } catch (error) {
    // A missing root has nothing to resolve. Callers report it themselves.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return repoPath;
    throw error;
  }
  return fs.realpath(root);
}
