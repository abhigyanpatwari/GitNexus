// Registry selectors on Windows may differ in spelling between the picker,
// an installed bookmark and a subsequent publication.
const windowsPath = /^(?:[a-z]:[/\\]|\\\\[^/\\])/i;
export const localPathKey = (path: string, compareUnc = false) => {
  // "//host/share" can also be a case-sensitive POSIX path. Only fold it
  // when the other selector establishes that we're comparing UNC paths.
  const windows = windowsPath.test(path) || (compareUnc && /^\/\/[^/\\]/.test(path));
  // Match the registry's long-path comparison for drive and UNC roots.
  const normalized = windows
    ? path
        .toLowerCase()
        .replaceAll('\\', '/')
        .replace(/^\/\/\?\/unc\/(?=[^/])/, '//')
        .replace(/^\/\/\?\/(?=[a-z]:\/)/, '')
    : path;
  // The registry resolves absolute paths lexically before following links.
  let root = 0;
  if (windows) root = normalized.startsWith('//') ? 2 : 1;
  const parts: string[] = [];
  for (const part of normalized.split('/')) {
    if (part === '..') {
      if (parts.length > root) parts.pop();
    } else if (part && part !== '.') {
      parts.push(part);
    }
  }
  // Keep network shares distinct from local roots and relative selectors.
  const key = parts.join('/');
  if (root === 2) return '\\\\' + key;
  return normalized.startsWith('/') ? '/' + key : key;
};

export const sameLocalPath = (path: string, other: string) => {
  const compareUnc = path.startsWith('\\\\') || other.startsWith('\\\\');
  return localPathKey(path, compareUnc) === localPathKey(other, compareUnc);
};

export const sameRepoPath = (path: string, selector?: string) =>
  path === selector ||
  (!!selector &&
    (windowsPath.test(path) || windowsPath.test(selector)) &&
    sameLocalPath(path, selector));

// A forward-slash UNC alias is ambiguous until paired with its registry
// spelling. Resolve against existing entries for reads, writes and removals.
export function repoPathKey(path: string, entries?: ReadonlyMap<string, number>) {
  const key = windowsPath.test(path) ? localPathKey(path) : path;
  if (!entries || entries.has(key) || !(key.startsWith('//') || key.startsWith('\\\\'))) return key;
  for (const candidate of entries.keys()) {
    if (sameRepoPath(path, candidate)) return candidate;
  }
  return key;
}

/** A browser can reject a history update even though the graph is available. */
export function replaceRepoBookmark(url: URL): void {
  try {
    window.history.replaceState(window.history.state, '', url.toString());
  } catch (error) {
    console.warn('Could not update the repository bookmark:', error);
  }
}
