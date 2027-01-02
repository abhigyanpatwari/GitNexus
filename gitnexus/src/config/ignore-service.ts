import ignore, { type Ignore } from 'ignore';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from 'fs';
import fs from 'fs/promises';
import nodePath from 'path';
import type { Path } from 'path-scurry';
import { readRepoControlFile } from './repo-control-file.js';
import { resolveGlobRoot } from '../core/ingestion/utils/glob-root.js';
import { createDeclaredSourcePaths } from './declared-source-paths.js';
import { logger } from '../core/logger.js';
import { getCoreExcludesFilePath, getGitInfoExcludePath } from '../storage/git.js';

const DEFAULT_IGNORE_LIST = new Set([
  // Version Control
  '.git',
  '.svn',
  '.hg',
  '.bzr',

  // IDEs & Editors
  '.idea',
  '.vscode',
  '.vs',
  '.eclipse',
  '.settings',
  '.DS_Store',
  'Thumbs.db',

  // Dependencies
  'node_modules',
  'bower_components',
  'jspm_packages',
  'vendor', // PHP/Go
  'third_party', // C/C++ (Google-style vendored dependencies)
  '3rdparty', // C/C++ (alternate spelling, also Qt convention)
  // 'packages' removed - commonly used for monorepo source code (lerna, pnpm, yarn workspaces)
  'venv',
  '.venv',
  '.env',
  // Bare `env/` can be application source or a Python virtual environment.
  // Path-aware rules below prune it at the root and wherever pyvenv.cfg marks
  // a virtual environment, while preserving ordinary nested source folders.
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  'site-packages',
  'dist-packages',
  '.tox',
  'eggs',
  '.eggs',
  'lib64',
  'parts',
  'sdist',
  'wheels',

  // Build Outputs
  'dist',
  'build',
  'out',
  'output',
  'bin',
  'obj',
  'target', // Java/Rust
  '.next',
  // `.next` is Next.js's build CACHE; `_next` is the EMITTED output, and the two
  // are different directories. A Capacitor/Cordova shell copies the emitted
  // bundle to `<platform>/app/src/main/assets/public/_next/static/…`, where none
  // of the path segments hit this list — so a mobile-wrapped Next.js app had its
  // shipped bundle indexed as source, and every Route node it produced pointed at
  // a webpack chunk rather than code anyone wrote (#3007).
  //
  // The name is deliberately unanchored. No `<web-root>/_next` form matches a
  // root-level `_next/static/…`, which is the shape the reported repo has, so
  // anchoring it would miss the case it was added for. The accepted cost is a
  // hand-written directory literally named `_next`; recover one with a bare
  // `!_next/` line in `.gitnexusignore`.
  '_next',
  '.nuxt',
  '.output',
  '.vercel',
  '.netlify',
  '.serverless',
  '_build',
  // `'public/build'` used to sit here. This set is tested one path SEGMENT at a
  // time, and `isHardcodedIgnoredDirectory(name)` takes a bare directory name,
  // so a slash-containing member could never match either — it was inert. Its
  // paths were never unignored though: bare `'build'` above already prunes
  // `public/build/**`, so removing the entry changes no behavior (#3007).
  // `test/unit/ignore-build-output.test.ts` keeps the next slash-bearing entry
  // in this set — or in IGNORED_FILES, ROOT_ARTIFACT_DIRECTORIES or
  // IGNORED_EXTENSIONS — from dying the same way.
  '.parcel-cache',
  '.turbo',
  '.svelte-kit',

  // Test & Coverage
  'coverage',
  '.nyc_output',
  'htmlcov',
  '.coverage',
  '__tests__', // Often just test files
  '__mocks__',
  '.jest',

  // Logs & Temp
  'logs',
  'log',
  'tmp',
  'temp',
  'cache',
  '.cache',
  '.tmp',
  '.temp',

  // Generated/Compiled
  '.generated',
  'auto-generated',
  // Bare `generated/` can contain tracked source-of-truth code. Build output
  // remains covered by .gitignore/.gitnexusignore and the unambiguous names.
  'monaco-workers', // Monaco editor web-worker bundles generated for browser runtime
  '.terraform',

  // Documentation (optional - might want to keep)
  // 'docs',
  // 'documentation',

  // Misc
  '.husky',
  '.github', // GitHub config, not code
  '.circleci',
  '.gitlab',
  'fixtures', // Test fixtures
  'snapshots', // Jest snapshots
  '__snapshots__',
]);

// Ambiguous names that conventionally denote generated artifacts only at the
// repository root. Nested directories with these names are frequently source
// modules (for example apps/web/src/env or packages/api/generated).
const ROOT_ARTIFACT_DIRECTORIES = new Set(['env', 'generated']);

const isRootArtifactDirectory = (relativePath: string, name: string): boolean =>
  !relativePath.includes('/') && ROOT_ARTIFACT_DIRECTORIES.has(name);

const IGNORED_EXTENSIONS = new Set([
  // Images
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.webp',
  '.bmp',
  '.tiff',
  '.tif',
  '.psd',
  '.ai',
  '.sketch',
  '.fig',
  '.xd',

  // Archives
  '.zip',
  '.tar',
  '.gz',
  '.rar',
  '.7z',
  '.bz2',
  '.xz',
  '.tgz',

  // Binary/Compiled
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.a',
  '.lib',
  '.o',
  '.obj',
  '.class',
  '.jar',
  '.war',
  '.ear',
  '.pyc',
  '.pyo',
  '.pyd',
  '.beam', // Erlang
  '.wasm', // WebAssembly - important!
  '.node', // Native Node addons

  // Documents
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.odt',
  '.ods',
  '.odp',

  // Media
  '.mp4',
  '.mp3',
  '.wav',
  '.mov',
  '.avi',
  '.mkv',
  '.flv',
  '.wmv',
  '.ogg',
  '.webm',
  '.flac',
  '.aac',
  '.m4a',

  // Fonts
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',

  // Databases
  '.db',
  '.sqlite',
  '.sqlite3',
  '.mdb',
  '.accdb',

  // Minified/Bundled files
  '.min.js',
  '.min.css',
  '.bundle.js',
  '.chunk.js',

  // Source maps (debug files, not source)
  '.map',

  // IntelliJ module, project and workspace files (the directory-based .idea
  // format is ignored with the directories above)
  '.iml',
  '.ipr',
  '.iws',

  // Lock files (handled separately, but also here)
  '.lock',
  '.lockfile', // Gradle: gradle.lockfile, buildscript-gradle.lockfile

  // Certificates & Keys (security - don't index!)
  '.pem',
  '.key',
  '.crt',
  '.cer',
  '.p12',
  '.pfx',

  // Data files (often large/binary)
  '.csv',
  '.tsv',
  '.parquet',
  '.avro',
  '.feather',
  '.npy',
  '.npz',
  '.pkl',
  '.pickle',
  '.h5',
  '.hdf5',

  // Misc binary
  '.bin',
  '.dat',
  '.data',
  '.raw',
  '.iso',
  '.img',
  '.dmg',
]);

// Files to ignore by exact name
const IGNORED_FILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'composer.lock',
  'Gemfile.lock',
  'poetry.lock',
  'Cargo.lock',
  'go.sum',
  '.gitignore',
  '.gitattributes',
  '.npmrc',
  '.yarnrc',
  '.editorconfig',
  '.prettierrc',
  '.prettierignore',
  '.eslintignore',
  '.dockerignore',
  'Thumbs.db',
  '.DS_Store',
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
  'CHANGELOG.md',
  'CHANGELOG',
  'CONTRIBUTING.md',
  'CODE_OF_CONDUCT.md',
  'SECURITY.md',
  '.env',
  '.env.local',
  '.env.development',
  '.env.production',
  '.env.test',
  '.env.example',
]);

// The hardcoded DEFAULT_IGNORE_LIST is the "safety net" default: directories
// that are almost never source code (node_modules, .git, dist, __tests__,
// etc.). Users who legitimately need to index one of these can negate the
// hardcoded rule via a `!pattern` line in `.gitnexusignore` (#771) — same
// semantics as `.gitignore` negation. That override is applied in
// `createIgnoreFilter` below; `shouldIgnorePath` itself stays a pure
// hardcoded-list check so its callers (wiki generator, tests) get
// deterministic results independent of per-repo config.
export const shouldIgnorePath = (filePath: string): boolean => {
  const normalizedPath = filePath.replace(/\\/g, '/');
  const normalizedPathLower = normalizedPath.toLowerCase();
  const parts = normalizedPath.split('/');
  const fileName = parts[parts.length - 1];
  const fileNameLower = fileName.toLowerCase();

  if (parts.length > 0 && isRootArtifactDirectory(parts[0], parts[0])) {
    return true;
  }

  // Laravel compiles Blade templates into generated PHP cache files under
  // storage/framework/views.  Source templates live in resources/views and are
  // handled separately; compiled cache should not become source-of-truth. Keep
  // storage/framework/cache parseable unless a separate warning source is proven:
  // Laravel route/config cache files are ordinary generated PHP, not Blade.
  if (/(^|\/)storage\/framework\/views(\/|$)/.test(normalizedPathLower)) {
    return true;
  }

  // Check if any path segment is in the hardcoded ignore list.
  for (const part of parts) {
    if (DEFAULT_IGNORE_LIST.has(part)) {
      return true;
    }
  }

  // Check exact filename matches
  if (IGNORED_FILES.has(fileName) || IGNORED_FILES.has(fileNameLower)) {
    return true;
  }

  // Check extension
  const lastDotIndex = fileNameLower.lastIndexOf('.');
  if (lastDotIndex !== -1) {
    const ext = fileNameLower.substring(lastDotIndex);
    if (IGNORED_EXTENSIONS.has(ext)) return true;

    // Handle compound extensions like .min.js, .bundle.js
    const secondLastDot = fileNameLower.lastIndexOf('.', lastDotIndex - 1);
    if (secondLastDot !== -1) {
      const compoundExt = fileNameLower.substring(secondLastDot);
      if (IGNORED_EXTENSIONS.has(compoundExt)) return true;
    }
  }

  // Ignore files that look like generated/bundled code
  if (
    fileNameLower.includes('.bundle.') ||
    fileNameLower.includes('.chunk.') ||
    fileNameLower.includes('.generated.')
  ) {
    return true;
  }

  return false;
};

/** Check if a directory name is in the hardcoded ignore list */
export const isHardcodedIgnoredDirectory = (name: string): boolean => {
  return DEFAULT_IGNORE_LIST.has(name);
};

/** Apply directory ignore rules that depend on repository-relative depth. */
export const isHardcodedIgnoredDirectoryAtPath = (
  repoRoot: string,
  directoryPath: string,
  watchPresence?: (relativePath: string) => void,
): boolean => {
  const name = nodePath.basename(directoryPath);
  if (isHardcodedIgnoredDirectory(name)) return true;

  const relative = nodePath.relative(repoRoot, directoryPath).replace(/\\/g, '/');
  if (isRootArtifactDirectory(relative, name)) return true;

  if (name !== 'env') return false;
  watchPresence?.(relative + '/pyvenv.cfg');
  return existsSync(nodePath.join(directoryPath, 'pyvenv.cfg'));
};

/**
 * Load .gitignore and .gitnexusignore rules from the repo root.
 * Returns an `ignore` instance with all patterns, or null if no files found.
 */
export interface IgnoreOptions {
  /** Skip .gitignore parsing, only read .gitnexusignore. Defaults to GITNEXUS_NO_GITIGNORE env var. */
  noGitignore?: boolean;
  /** Skip core.excludesFile and $GIT_COMMON_DIR/info/exclude. Defaults to GITNEXUS_NO_GLOBAL_IGNORE env var. */
  noGlobalIgnore?: boolean;
  /** Fail repository-control reloads closed so long-lived watchers keep their prior predicate. */
  strictRepoControlFiles?: boolean;
  /** Use the same byte limit for declaration sources as for the enclosing scan. */
  maxFileSizeBytes?: number;
}

export const loadIgnoreRules = async (
  repoPath: string,
  options?: IgnoreOptions,
): Promise<Ignore | null> => {
  const ig = ignore();
  let hasRules = false;

  // Mirror git's own precedence for ignore sources (gitignore(5)): patterns
  // from core.excludesFile are consulted first (lowest precedence — git's
  // real global, all-repos file), then $GIT_COMMON_DIR/info/exclude
  // (per-repo, untracked — no write access to the repo needed), then
  // .gitignore/.gitnexusignore below. Later ig.add() calls win on
  // conflicting patterns, matching git's own last-match-wins semantics (#2606).
  const skipGlobalIgnore = options?.noGlobalIgnore ?? !!process.env.GITNEXUS_NO_GLOBAL_IGNORE;
  if (!skipGlobalIgnore) {
    const globalSources = [
      getCoreExcludesFilePath(repoPath),
      getGitInfoExcludePath(repoPath),
    ].filter((candidate): candidate is string => candidate !== null);
    for (const sourcePath of globalSources) {
      try {
        const content = await fs.readFile(sourcePath, 'utf-8');
        ig.add(content);
        hasRules = true;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          logger.warn(`  Warning: could not read ${sourcePath}: ${(err as Error).message}`);
        }
      }
    }
  }

  // Allow users to bypass .gitignore parsing (e.g. when .gitignore accidentally excludes source files)
  const skipGitignore = options?.noGitignore ?? !!process.env.GITNEXUS_NO_GITIGNORE;
  const filenames = skipGitignore ? ['.gitnexusignore'] : ['.gitignore', '.gitnexusignore'];

  for (const filename of filenames) {
    try {
      const content = options?.strictRepoControlFiles
        ? await readRepoControlFile(repoPath, filename)
        : await fs.readFile(nodePath.join(repoPath, filename), 'utf-8');
      if (content === null) continue;
      ig.add(content);
      hasRules = true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!options?.strictRepoControlFiles && code === 'ENOENT') continue;
      if (options?.strictRepoControlFiles) throw err;
      logger.warn(`  Warning: could not read ${filename}: ${(err as Error).message}`);
    }
  }

  return hasRules ? ig : null;
};

/** Return the GitNexus-specific override, or defer to the Git rules. */
const matchWatchNexusRule = (
  nexusIgnore: Ignore | null,
  rootRules: Ignore | null,
  relativePath: string,
  matchPath: string,
): boolean | undefined => {
  if (!nexusIgnore) return undefined;
  if (hasExplicitUnignore(nexusIgnore, relativePath) && !rootRules?.ignores(matchPath)) {
    return false;
  }
  if (nexusIgnore.ignores(matchPath)) return true;
  return undefined;
};

/**
 * Build a synchronous predicate for long-lived filesystem watchers.
 *
 * Unlike {@link createIgnoreFilter}, callers pass ordinary absolute or
 * repository-relative paths instead of path-scurry `Path` objects. The rule
 * precedence deliberately mirrors the scanner: explicit negations win over
 * hardcoded defaults unless a more-specific rule re-ignores the path.
 */
export const createWatchIgnorePredicate = async (repoPath: string, options?: IgnoreOptions) => {
  const repoRoot = nodePath.resolve(repoPath);
  const policy = await createPathPolicy(repoRoot, { ...options, strictRepoControlFiles: true });
  const predicate = (candidatePath: string, isDirectory = false): boolean => {
    const absolute = nodePath.resolve(repoRoot, candidatePath);
    const rel = nodePath.relative(repoRoot, absolute).replace(/\\/g, '/');
    if (!rel) return false;
    if (rel === '..' || rel.startsWith('../') || nodePath.isAbsolute(rel)) return true;
    return policy.ignored(rel, isDirectory, true);
  };
  return Object.assign(predicate, {
    declarationCoverageChanged: policy.declarationCoverageChanged,
    watchesDeclarationPresence: policy.watchesDeclarationPresence,
  });
};

/** Scanner policy for walkers that supply repository-relative paths instead of glob entries. */
export async function createScanIgnorePredicate(repoPath: string, options?: IgnoreOptions) {
  const policy = await createPathPolicy(repoPath, options);
  return (relative: string, directory = false) =>
    policy.ignored(relative.replaceAll('\\', '/'), directory);
}

async function createPathPolicy(givenPath: string, options?: IgnoreOptions) {
  // Declared-source checks reject linked directories, but the root may be one.
  const repoPath = await resolveGlobRoot(givenPath);
  const ig = await loadIgnoreRules(repoPath, options);
  const skipGitignore = options?.noGitignore ?? !!process.env.GITNEXUS_NO_GITIGNORE;
  const nestedIgnores = skipGitignore ? null : createNestedGitignoreMatcher(repoPath, ig);
  const nexusIgnore = nestedIgnores
    ? await loadIgnoreRules(repoPath, { ...options, noGitignore: true, noGlobalIgnore: true })
    : null;
  const userRule = (rel: string, isDirectory: boolean): boolean | undefined => {
    const matchPath = isDirectory ? rel + '/' : rel;
    const override = matchWatchNexusRule(nexusIgnore, ig, rel, matchPath);
    if (override !== undefined) return override;
    const nested = nestedIgnores?.(rel, isDirectory);
    if (nested === true) return true;
    if (ig && hasExplicitUnignore(ig, rel) && !ig.ignores(matchPath)) return false;
    if (nested !== false && ig?.ignores(matchPath)) return true;
    return undefined;
  };
  const { declaredSourceDirectories } =
    await import('../core/ingestion/languages/declared-source-directories.js');
  const declarations = createDeclaredSourcePaths(
    repoPath,
    declaredSourceDirectories,
    (rel, dir, defaultPath, watchPresence) => {
      const decided = userRule(rel, dir);
      if (decided !== undefined) return decided;
      // The provider's directory has already been removed from defaultPath.
      // An ignored ancestor still excludes the source of a declaration.
      return dir
        ? isHardcodedIgnoredDirectoryAtPath(repoPath, nodePath.join(repoPath, rel), watchPresence)
        : shouldIgnorePath(defaultPath ?? rel);
    },
    shouldIgnorePath,
    options?.maxFileSizeBytes,
  );
  return {
    declarationCoverageChanged: declarations.coverageChanged,
    watchesDeclarationPresence: declarations.watchesPresence,
    ignored(rel: string, directory: boolean, watching = false): boolean {
      if (!rel) return false;
      const decision = userRule(rel, directory);
      if (decision !== undefined) return decision;
      const pathIgnored = shouldIgnorePath(rel);
      if (pathIgnored) {
        const admitted = declarations.allows(rel, directory, watching);
        if (admitted !== undefined) return !admitted;
      }
      if (!directory || (watching && pathIgnored)) return pathIgnored;
      return isHardcodedIgnoredDirectoryAtPath(repoPath, nodePath.join(repoPath, rel));
    },
  };
}

/**
 * Walk ancestor segments of `rel` and check whether `.gitnexusignore`
 * (or `.gitignore`) contains an explicit `!pattern` negation that
 * applies. Returns true as soon as any segment — or the path itself —
 * is matched by a negation rule.
 *
 * Why this exists (#771): the hardcoded DEFAULT_IGNORE_LIST would
 * otherwise block indexing of directories like `__tests__/` even when
 * the user has an explicit `!__tests__/` line in `.gitnexusignore`.
 * Mirroring `.gitignore` negation semantics: a user's explicit
 * unignore of a parent directory implicitly unignores everything
 * underneath, so we walk the ancestor chain rather than only testing
 * the leaf.
 *
 * The `ignore` package's `test(path)` returns `{ignored, unignored}`;
 * `unignored: true` is the "a negation rule matched this path"
 * signal. Children of a negated directory return
 * `{ignored: false, unignored: false}` on a direct test, which is why
 * we also walk the ancestors here.
 */
const hasExplicitUnignore = (ig: Ignore, rel: string): boolean => {
  // Direct match on the path (as a file).
  if (ig.test(rel).unignored) return true;
  // Direct match on the path treated as a directory — `!dir/` matches
  // here when rel is the directory itself.
  if (ig.test(rel + '/').unignored) return true;
  // Walk ancestor segments. `!parent/` should propagate to every
  // descendant the same way `.gitignore` negation propagates.
  const parts = rel.split('/');
  for (let i = parts.length - 1; i > 0; i--) {
    const ancestor = parts.slice(0, i).join('/') + '/';
    if (ig.test(ancestor).unignored) return true;
  }
  return false;
};

/**
 * Read a nested `.gitignore` only if it is a regular file, not a symlink.
 *
 * git does not follow a symlinked `.gitignore` in the working tree, and
 * reading one could pull rules from outside the repository. Where the
 * platform supports it, the file is opened with O_NOFOLLOW (a symlink fails
 * with ELOOP). Windows has no O_NOFOLLOW, so there the path is lstat'ed after
 * opening and must be the same regular file as the open descriptor. Either
 * way the content is read through the descriptor that was checked, never by
 * path, so the file cannot be swapped between the check and the read.
 *
 * The open also passes O_NONBLOCK where it exists. Opening a FIFO for reading
 * blocks in open(2) until a writer appears, so a `.gitignore` that is a FIFO
 * would hang the scan before the isFile() check could reject it (glob's
 * ignore callback is synchronous). The flag makes that open return at once
 * and changes nothing for a regular file. Same reasoning as readBoundedFile
 * in src/core/ingestion/asyncapi/document.ts.
 */
const readNestedGitignore = (filePath: string): string | null => {
  const noFollow = fsConstants.O_NOFOLLOW;
  const nonBlock = fsConstants.O_NONBLOCK;
  const fd = openSync(filePath, fsConstants.O_RDONLY | (noFollow ?? 0) | (nonBlock ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    if (noFollow === undefined) {
      const link = lstatSync(filePath);
      if (!link.isFile() || link.ino !== stat.ino || link.dev !== stat.dev) return null;
    }
    return readFileSync(fd, 'utf-8');
  } finally {
    closeSync(fd);
  }
};

/**
 * Resolve `.gitignore` files below the repository root (#2675).
 *
 * `loadIgnoreRules` only reads the root `.gitignore`, so a monorepo package
 * or checked-out submodule with its own `.gitignore` had its generated
 * output indexed anyway. Each nested file is read lazily (glob's filter is
 * synchronous) and cached per directory, and its patterns are matched
 * against the path relative to that directory, like git does.
 *
 * Returns the effective decision when nested rules affect the path or an
 * ancestor, and `undefined` otherwise. Root rules participate so a directory
 * negation does not erase independent root exclusions for its children.
 * The caller still gives `.gitnexusignore` its higher precedence.
 */
const createNestedGitignoreMatcher = (
  repoPath: string,
  rootRules: Ignore | null,
): ((rel: string, isDirectory: boolean) => boolean | undefined) => {
  const rulesFor = (dirRel: string): Ignore | null => {
    let rules: Ignore | null = null;
    const filePath = nodePath.join(repoPath, dirRel, '.gitignore');
    try {
      const content = readNestedGitignore(filePath);
      if (content !== null) rules = ignore().add(content);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
        logger.warn(`  Warning: could not read ${filePath}: ${(err as Error).message}`);
      }
    }
    return rules;
  };

  interface Scope {
    base: string;
    rules: Ignore;
  }
  interface DirectoryContext {
    scopes: Scope[];
    ignored: boolean;
    nested: boolean;
  }

  const relativeTo = (base: string, rel: string): string =>
    base ? rel.slice(base.length + 1) : rel;
  const match = (scopes: Scope[], rel: string, isDirectory: boolean) => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const { base, rules } = scopes[i];
      const sub = relativeTo(base, rel);
      const result = rules.test(isDirectory ? `${sub}/` : sub);
      if (result.ignored || result.unignored) {
        return { ignored: result.ignored, nested: base !== '' };
      }
    }
    return undefined;
  };

  const contexts = new Map<string, DirectoryContext>([
    [
      '',
      {
        scopes: rootRules ? [{ base: '', rules: rootRules }] : [],
        ignored: false,
        nested: false,
      },
    ],
  ]);

  const contextFor = (dir: string): DirectoryContext => {
    const cached = contexts.get(dir);
    if (cached) return cached;
    const parentDir = nodePath.posix.dirname(dir);
    const parent = contextFor(parentDir === '.' ? '' : parentDir);
    // A .gitignore inside an excluded directory cannot bring that directory
    // back. Do not read rules below a parent that traversal would prune.
    if (parent.ignored) {
      contexts.set(dir, parent);
      return parent;
    }

    const result = match(parent.scopes, dir, true);
    const context: DirectoryContext = {
      scopes: parent.scopes,
      ignored: result?.ignored ?? false,
      nested: parent.nested || (result?.nested ?? false),
    };
    if (!context.ignored) {
      context.scopes = parent.scopes.map(({ base, rules }) => {
        const sub = relativeTo(base, dir);
        if (!rules.test(`${sub}/`).ignored) return { base, rules };
        // A deeper rule let us enter this directory. Clear only its inherited
        // exclusion in the shallower layer; child rules must still be tested.
        // Keep patterns in their original scope, and escape this literal path.
        const literal = sub.replace(/[\\*?\[\]]/g, '\\$&');
        return {
          base,
          rules: ignore()
            .add(rules)
            .add({ pattern: `!/${literal}/` }),
        };
      });
      const rules = rulesFor(dir);
      if (rules) context.scopes.push({ base: dir, rules });
    }
    contexts.set(dir, context);
    return context;
  };

  return (rel: string, isDirectory: boolean): boolean | undefined => {
    const parentDir = nodePath.posix.dirname(rel);
    const parent = contextFor(parentDir === '.' ? '' : parentDir);
    if (parent.ignored) return parent.nested ? true : undefined;
    const result = match(parent.scopes, rel, isDirectory);
    if (parent.nested || result?.nested) return result?.ignored ?? false;
    return undefined;
  };
};

/**
 * Create a glob-compatible ignore filter combining:
 * - .gitignore / .gitnexusignore patterns (via `ignore` package)
 * - nested .gitignore files, scoped to their own directory (#2675)
 * - Hardcoded DEFAULT_IGNORE_LIST, IGNORED_EXTENSIONS, IGNORED_FILES
 *
 * Returns an IgnoreLike object for glob's `ignore` option,
 * enabling directory-level pruning during traversal.
 *
 * Precedence (#771): user's `.gitnexusignore` negation patterns take
 * priority over the hardcoded list, matching `.gitignore` semantics.
 * An explicit `!pattern` rule unignores descendants even when they
 * would otherwise be blocked by DEFAULT_IGNORE_LIST — UNLESS a more
 * specific rule in the same file re-ignores a subset (e.g.
 * `!__tests__/` paired with `__tests__/generated/` blocks the child
 * while leaving the parent negated). Last-match-wins is enforced by
 * consulting `ig.ignores(rel)` after `hasExplicitUnignore`.
 */
export const createIgnoreFilter = async (repoPath: string, options?: IgnoreOptions) => {
  const policy = await createPathPolicy(repoPath, options);
  return {
    ignored(p: Path): boolean {
      return policy.ignored(p.relative().replaceAll('\\', '/'), false);
    },
    childrenIgnored(p: Path): boolean {
      return policy.ignored(p.relative().replaceAll('\\', '/'), true);
    },
  };
};
