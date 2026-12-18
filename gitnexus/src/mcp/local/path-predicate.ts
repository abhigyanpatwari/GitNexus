import path from 'node:path';

/**
 * Anchoring for matching a graph row's `filePath` against a path a caller
 * supplied.
 *
 * `filePath` is stored repo-relative, and callers arrive with a path that may be
 * rooted differently — a diff reports `lib/a.ts` for a file the index stored as
 * `src/lib/a.ts` — so the match has to allow a trailing run of path SEGMENTS.
 * The obvious `ENDS WITH $p` is a plain STRING suffix, so it also matched an
 * indexed `src/mylib/a.ts` (#2915 review): a file the caller never named.
 * Prefixing the separator anchors the suffix on a segment boundary.
 *
 * The anchored form alone cannot match a row whose stored path IS the caller's
 * path (nothing precedes it), so a match is the pair — `n.filePath = $path OR
 * n.filePath ENDS WITH $suffix`. Both values are BOUND, not spliced into the
 * query text, which is why this returns the string and not a clause: the caller
 * that needs it hands the graph an `UNWIND` of `{path, suffix}` structs whose
 * query text is the same length for one changed file as for a thousand (#2915).
 */
export function pathSuffixOf(filePath: string): string {
  return `/${filePath}`;
}

/**
 * How a `file_path` hint is matched against the stored `filePath`: the whole
 * path (an absolute hint inside the repository), the path or a trailing run of
 * its segments (a hint written from a directory, `./src/a.ts`), or a part of it
 * (any other hint, as the resolver always matched it).
 */
export type FileHintMatch = 'exact' | 'suffix' | 'part';

/**
 * A `file_path` hint in the form the index stores paths: repo-relative and
 * `/`-separated. An agent names a file the way it read it: by its absolute
 * path, as `./src/a.ts`, or with `\` on Windows. Matched as a part of the
 * stored path, none of those found the file. They also say where the path
 * starts, so they keep that anchor instead of becoming a bare part (`./a.ts`
 * must not find `src/data.ts`). `insideRepo` gives an absolute hint's path
 * relative to the repository, or undefined when the file is outside it; such a
 * hint is matched as a part of the path, and a blank one stays as written.
 */
export function repoRelativeHint(
  hint: string,
  insideRepo: (absolutePath: string) => string | undefined,
): { path: string; match: FileHintMatch } {
  const written = hint.trim();
  if (!written) return { path: hint, match: 'part' };
  const slashed = written.replaceAll('\\', '/');
  if (path.isAbsolute(written)) {
    const inside = insideRepo(written);
    if (inside === undefined) return { path: slashed, match: 'part' };
    return { path: inside.replaceAll('\\', '/'), match: 'exact' };
  }
  if (!slashed.startsWith('./')) return { path: slashed, match: 'part' };
  const relative = path.posix.normalize(slashed);
  if (relative === '.' || relative === './') return { path: hint, match: 'part' };
  return { path: relative, match: 'suffix' };
}

/** `target` relative to `root` when it is a path inside `root`, else undefined. */
export function pathInside(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`)) return undefined;
  if (path.isAbsolute(relative)) return undefined;
  return relative;
}
