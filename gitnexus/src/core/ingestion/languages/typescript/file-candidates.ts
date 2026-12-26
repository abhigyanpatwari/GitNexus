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

/** Legacy workspace entries and unconfigured scripts can use project-specific extensions. */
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
const JS_SOURCE_EXTENSIONS = TS_EXTENSIONS.filter((extension) => extension !== '.d.ts');

/** Native extensionless lookups never infer an explicit module format. */
export const NODE_TS_EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx'] as const;
export const NODE_REQUIRE_EXTENSIONS = ['.js', '.json'] as const;

/**
 * JS-family extensions a specifier may carry for a TypeScript source file.
 *
 * TypeScript ESM requires the specifier to name the EMITTED file (`./m.js`)
 * while the file on disk is `./m.ts`, so a resolver that only tried the literal
 * extension would miss every ESM-style relative import in a modern codebase.
 */
export const JS_TO_TS: ReadonlyMap<string, readonly string[]> = new Map([
  ['.js', ['.ts', '.tsx', '.d.ts']],
  ['.jsx', ['.tsx', '.ts', '.d.ts']],
  ['.mjs', ['.mts', '.d.mts']],
  ['.cjs', ['.cts', '.d.cts']],
]);

// A typed path uses the same extension order as its emitted filename.
// Explicit TypeScript package targets instead name a literal file.
const SOURCE_SUBSTITUTIONS: ReadonlyMap<string, string> = new Map([
  ['.ts', '.js'],
  ['.tsx', '.jsx'],
  ['.mts', '.mjs'],
  ['.cts', '.cjs'],
  ['.d.ts', '.js'],
  ['.d.mts', '.mjs'],
  ['.d.cts', '.cjs'],
]);

// A JavaScript source lookup cannot assume declarations or a JSX transform.
const PROBES = new Map(
  [...JS_TO_TS].map(([js, sources]) => {
    const typed = [...sources, js];
    const script = typed.filter((extension) => !extension.startsWith('.d.'));
    if (js === '.js') typed.push('.jsx');
    if (js === '.jsx') typed.push('.js');
    return [js, { typed, script }] as const;
  }),
);

/** Substitution and suffix insertion both use the entire declaration extension. */
export function scriptExtension(file: string): string {
  const dot = file.lastIndexOf('.');
  if (dot < 0) return '';
  const extension = file.slice(dot);
  if (extension === '.ts' || extension === '.cts' || extension === '.mts') {
    return file.endsWith('.d', dot) ? file.slice(dot - 2) : extension;
  }
  return extension === '.tsx' || JS_TO_TS.has(extension) ? extension : '';
}

export interface FileResolutionOptions {
  readonly typescript: boolean;
  /** TypeScript file references can name a declaration for a source. Package URLs stay literal. */
  readonly substituteDeclarations?: boolean;
  /** A non-native JavaScript project can reference the emitted name of a TypeScript source. */
  readonly sourceFallback?: boolean;
  readonly exact?: boolean;
  readonly extensions?: readonly string[];
  readonly literalFirst?: boolean;
  readonly moduleSuffixes?: readonly string[];
}

const DEFAULT_FILE_OPTIONS: FileResolutionOptions = { typescript: true };

/** A suffix precedes the whole extension, including the `.d` of a declaration. */
function findCandidate(
  file: string,
  allFiles: ReadonlySet<string>,
  suffixes?: readonly string[],
): string | null {
  if (!suffixes?.length) return allFiles.has(file) ? file : null;
  const extension = scriptExtension(file);
  if (!extension) return allFiles.has(file) ? file : null;
  const stem = file.slice(0, -extension.length);
  for (const suffix of suffixes) {
    const candidate = stem + suffix + extension;
    if (allFiles.has(candidate)) return candidate;
  }
  return null;
}

/** The arbitrary-extension declaration keeps the original basename and suffix.
 * For ./style.css the compiler tries style.d.css.ts before style.css.ts.
 * A dot in a directory name is never a file extension. */
function arbitraryExtensionDeclaration(
  stem: string,
  allFiles: ReadonlySet<string>,
  options: FileResolutionOptions,
) {
  if (!options.typescript || options.literalFirst) return null;
  const dot = stem.lastIndexOf('.');
  if (dot < 0 || dot < stem.lastIndexOf('/')) return null;
  return findCandidate(
    stem.slice(0, dot) + '.d' + stem.slice(dot) + '.ts',
    allFiles,
    options.moduleSuffixes,
  );
}

function resolveSubstitutedFile(
  stem: string,
  ext: string,
  allFiles: ReadonlySet<string>,
  {
    typescript,
    literalFirst = !typescript,
    substituteDeclarations,
    sourceFallback,
    moduleSuffixes,
  }: FileResolutionOptions,
) {
  const emitted = substituteDeclarations ? (SOURCE_SUBSTITUTIONS.get(ext) ?? ext) : ext;
  const candidates = PROBES.get(emitted);
  const probes = typescript ? candidates?.typed : sourceFallback && candidates?.script;
  // A real JavaScript file and a literal paths substitution take precedence.
  if (literalFirst || !probes) {
    const direct = findCandidate(stem, allFiles, moduleSuffixes);
    if (direct !== null) return direct;
  }
  if (!probes) return null;
  const stripped = stem.slice(0, -ext.length);
  for (const candidate of probes) {
    if (literalFirst && candidate === ext) continue;
    const hit = findCandidate(
      candidate === ext ? stem : stripped + candidate,
      allFiles,
      moduleSuffixes,
    );
    if (hit !== null) return hit;
  }
  return null;
}

function resolveExtensionProbes(
  stem: string,
  extensions: readonly string[],
  allFiles: ReadonlySet<string>,
  suffixes: readonly string[] | undefined,
) {
  for (const extension of extensions) {
    const hit = findCandidate(stem + extension, allFiles, suffixes);
    if (hit !== null) return hit;
  }
  return null;
}

/**
 * A repo-relative stem resolved to a real indexed file, or `null`.
 *
 * TypeScript tries source and declaration substitutions before the emitted file.
 * Node resolves declared package URLs and ESM paths without adding extensions.
 * A JavaScript source fallback without compiler evidence excludes declarations.
 */
export function resolveFile(
  stem: string,
  allFiles: ReadonlySet<string>,
  options: FileResolutionOptions = DEFAULT_FILE_OPTIONS,
): string | null {
  if (stem === '') return null;
  const ext = scriptExtension(stem);
  const resolved = ext
    ? resolveSubstitutedFile(stem, ext, allFiles, options)
    : (arbitraryExtensionDeclaration(stem, allFiles, options) ??
      findCandidate(stem, allFiles, options.moduleSuffixes));
  if (resolved !== null) return resolved;
  const {
    typescript,
    substituteDeclarations,
    exact,
    extensions = typescript ? TS_EXTENSIONS : JS_SOURCE_EXTENSIONS,
    moduleSuffixes,
  } = options;
  // CommonJS also tries the full name as a stem or directory, even for
  // require('./view.js'). ESM and package map targets remain exact.
  const probeFullStem = substituteDeclarations || extensions === NODE_REQUIRE_EXTENSIONS;
  if (exact || (!probeFullStem && JS_TO_TS.has(ext))) return null;

  return (
    resolveExtensionProbes(stem, extensions, allFiles, moduleSuffixes) ??
    resolveExtensionProbes(stem + '/index', extensions, allFiles, moduleSuffixes)
  );
}
