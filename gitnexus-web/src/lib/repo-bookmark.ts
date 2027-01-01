// Registry selectors on Windows may differ in spelling between the picker,
// an installed bookmark and a subsequent publication.
const windowsPath = /^(?:[a-z]:[/\\]|\\\\)/i;
export const localPathKey = (path: string) => {
  const windows = windowsPath.test(path);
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
  return parts.join('/');
};

export const repoPathKey = (path: string) => (windowsPath.test(path) ? localPathKey(path) : path);

export const sameRepoPath = (path: string, selector?: string) =>
  path === selector || (!!selector && repoPathKey(path) === repoPathKey(selector));

/** A browser can reject a history update even though the graph is available. */
export function replaceRepoBookmark(url: URL): void {
  try {
    window.history.replaceState(window.history.state, '', url.toString());
  } catch (error) {
    console.warn('Could not update the repository bookmark:', error);
  }
}
