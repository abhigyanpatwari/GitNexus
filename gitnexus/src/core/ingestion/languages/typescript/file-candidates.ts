/**
 * Turning a resolved stem into a real file, the way TypeScript does (#2953).
 *
 * Shared by `module-resolution.ts` and the package-manifest resolver so both
 * try the same three shapes — exact path, extension, directory index — and, as
 * importantly, the same NARROW extension list. The repo-wide `EXTENSIONS` in
 * `languages/import-candidates.ts` carries ~39 entries spanning every language the
 * indexer supports; a TypeScript import cannot resolve to a `.py` or `.rb`
 * file, and letting it try was part of how the old suffix matcher found files
 * that had nothing to do with the import.
 */

/** Extension candidates, in the order TypeScript tries them. */
export const TS_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.d.ts',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.json',
] as const;

/**
 * JS-family extensions a specifier may carry for a TypeScript source file.
 *
 * TypeScript ESM requires the specifier to name the EMITTED file (`./m.js`)
 * while the file on disk is `./m.ts`, so a resolver that only tried the literal
 * extension would miss every ESM-style relative import in a modern codebase.
 */
export const JS_TO_TS: ReadonlyMap<string, readonly string[]> = new Map([
  ['.js', ['.ts', '.tsx', '.d.ts']],
  ['.jsx', ['.tsx']],
  ['.mjs', ['.mts']],
  ['.cjs', ['.cts']],
]);

const COMMON_JS_SOURCES = TS_EXTENSIONS.filter(
  (ext) => ext.endsWith('ts') || ext === '.tsx' || ext === '.jsx',
);

/** Try the file, the directory's main and its index before unbuilt sources. */
export function resolveCommonJsFile(
  stem: string,
  files: ReadonlySet<string>,
  directoryMain?: string,
): string | null {
  if (!stem) return null;
  const directoryOnly = stem.endsWith('/');
  const index = stem + (directoryOnly ? 'index' : '/index');
  const bases = directoryOnly ? [] : [stem];
  if (directoryMain) bases.push(directoryMain);
  const indexes = directoryMain ? [directoryMain + '/index', index] : [index];
  for (const base of bases) {
    if (files.has(base)) return base;
    if (files.has(base + '.js')) return base + '.js';
  }
  const runtime = indexes.find((base) => files.has(base + '.js'));
  if (runtime) return runtime + '.js';
  for (const base of bases.concat(indexes)) {
    const source = resolveSourceFile(base, files, COMMON_JS_SOURCES);
    if (source) return source;
  }
  return null;
}

/** Prefer the runtime entry before looking for an unbuilt workspace source. */
export function resolveJavaScriptFile(stem: string, allFiles: ReadonlySet<string>): string | null {
  if (!stem) return null;
  if (allFiles.has(stem)) return stem;
  for (const base of [stem, stem + '/index']) {
    for (const extension of JS_TO_TS.keys()) {
      if (allFiles.has(base + extension)) return base + extension;
    }
  }
  return resolveFile(stem, allFiles);
}

/**
 * A repo-relative stem resolved to a real indexed file, or `null`.
 *
 * Exact match, then the ESM `.js` → `.ts` rewrite, then each extension, then
 * the directory-index form. Nothing here searches: every candidate is derived
 * from the stem the caller already resolved from a declared source.
 */
export function resolveFile(stem: string, allFiles: ReadonlySet<string>): string | null {
  if (!stem) return null;
  return (
    resolveSourceFile(stem, allFiles, TS_EXTENSIONS) ??
    withExtension(stem + '/index', allFiles, TS_EXTENSIONS)
  );
}

function resolveSourceFile(
  stem: string,
  allFiles: ReadonlySet<string>,
  extensions: readonly string[],
): string | null {
  if (allFiles.has(stem)) return stem;

  const dot = stem.lastIndexOf('.');
  const ext = dot === -1 ? '' : stem.slice(dot);
  const tsEquivalents = JS_TO_TS.get(ext);
  if (tsEquivalents !== undefined) {
    const stripped = stem.slice(0, -ext.length);
    for (const candidate of tsEquivalents) {
      if (allFiles.has(stripped + candidate)) return stripped + candidate;
    }
  }

  return withExtension(stem, allFiles, extensions);
}

function withExtension(stem: string, allFiles: ReadonlySet<string>, extensions: readonly string[]) {
  for (const candidate of extensions) {
    if (allFiles.has(stem + candidate)) return stem + candidate;
  }
  return null;
}
