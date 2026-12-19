import { directoryOf } from '../../scope-resolution/utils/name-fallback-visibility.js';

/** Find the nearest application containing a repository-relative file.
 * Cache directory decisions for this scan, including paths outside any app. */
export function applicationRootResolver(isRoot: (dir: string) => boolean) {
  const cache = new Map<string, string | null>();
  function rootOf(dir: string): string | null {
    const cached = cache.get(dir);
    if (cached !== undefined) return cached;
    let root: string | null = dir;
    if (!isRoot(dir)) root = dir === '' ? null : rootOf(directoryOf(dir));
    cache.set(dir, root);
    return root;
  }
  return (filePath: string) => rootOf(directoryOf(filePath));
}
