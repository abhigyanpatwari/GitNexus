/**
 * Real `tsconfig.json` loading for module resolution (#2953).
 *
 * The previous loader (`language-config.ts:loadTsconfigPaths`) was built to feed
 * a heuristic, and it shows: it reads three filenames at the repo ROOT only,
 * gives up unless `compilerOptions.paths` exists, keeps only `targets[0]` of
 * each mapping, and treats a pattern as a plain prefix. That is enough to make
 * a guess look plausible and not enough to resolve anything correctly:
 *
 *   - a monorepo has one tsconfig PER PACKAGE, and `apps/web/tsconfig.json` is
 *     what governs `apps/web/src/main.ts` — the root config governs nothing;
 *   - `extends` is how essentially every real config is written, and the
 *     `baseUrl` / `paths` almost always live in the extended base;
 *   - `baseUrl` alone (no `paths`) is a complete resolution rule on its own, and
 *     it is exactly the rule that makes `import 'src/utils/foo'` legal — the
 *     case the old suffix matcher was really standing in for;
 *   - `paths` maps a pattern to an ORDERED LIST of targets, tried in order.
 *
 * So this module answers the question TypeScript actually asks: for THIS file,
 * what are `baseUrl` and `paths`?
 */

import fs from 'fs/promises';
import path from 'path';
import { Minimatch } from 'minimatch';

import { isHardcodedIgnoredDirectoryAtPath } from '../../../../config/ignore-service.js';
import { compareCodeUnits } from '../../../../lib/utils.js';
import { logger } from '../../../logger.js';

/** One `paths` entry, pattern and targets kept in declaration order. */
export interface TsPathMapping {
  /** The pattern as written, e.g. `@/*`, `@app/*`, `exact`. */
  readonly pattern: string;
  /** Targets as written, relative to `baseUrl`. Tried in order. */
  readonly targets: readonly string[];
}

/** The resolution-relevant part of one resolved tsconfig. */
export interface TsconfigScope {
  /** Repo-relative directory the config governs (the tsconfig's own directory). */
  readonly dir: string;
  /**
   * Repo-relative `baseUrl`, or `null` when the config declares none.
   *
   * `null` is not the same as `'.'`: without `baseUrl`, TypeScript does NOT
   * resolve non-relative specifiers against the project at all (they are
   * package lookups), and `paths` targets are resolved against the tsconfig's
   * own directory instead.
   */
  readonly baseUrl: string | null;
  readonly paths: readonly TsPathMapping[];
  readonly moduleDetection?: string;
  readonly module?: string;
  readonly moduleResolution?: string;
  readonly resolvePackageJsonImports?: boolean;
  readonly resolvePackageJsonExports?: boolean;
  readonly customConditions?: readonly string[];
  readonly moduleSuffixes?: readonly string[];
  readonly allowJs?: boolean;
  readonly checkJs?: boolean;
  readonly jsx?: string;
  readonly files?: readonly string[];
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly noResolve?: boolean;
  readonly strict?: boolean;
  readonly noImplicitAny?: boolean;
  readonly strictNullChecks?: boolean;
  readonly exactOptionalPropertyTypes?: boolean;
  readonly noUncheckedIndexedAccess?: boolean;
}

/** Every tsconfig in the repo, indexed so the nearest one to a file wins. */
export interface TsconfigIndex {
  /** Deepest-first, so the first `dir` that prefixes a file path governs it. */
  readonly scopes: readonly TsconfigScope[];
  /** Configured programs, including projects reached through solution references. */
  readonly programs?: readonly TsconfigScope[];
  /** Named projects that can govern files outside a default project or solution. */
  readonly standalonePrograms?: readonly TsconfigScope[];
  /**
   * Repo-relative paths of every file this index was built from: each config
   * read, and each path tried while following `extends` (a base that is missing
   * now, or symlinked into the repo, included). Editing, adding or removing any
   * of them can change what the index resolves to.
   */
  readonly configFiles?: readonly string[];
}

/** What the loader opened or tried while following `extends`, as absolute paths. */
interface ConfigReads {
  readonly extended: Set<string>;
  readonly tried: Set<string>;
}

const nearestByIndex = new WeakMap<TsconfigIndex, Map<string, TsconfigScope>>();
/** Per index: each solution-style scope and the scopes it references, in declaration order. */
const solutionMembersByIndex = new WeakMap<
  TsconfigIndex,
  ReadonlyMap<TsconfigScope, readonly TsconfigScope[]>
>();
const selectionByScope = new WeakMap<TsconfigScope, ReturnType<typeof compileFileSelection>>();

const SCAN_MAX_DIRS = 20_000;
const SCAN_MAX_DEPTH = 24;
/** Guard against an `extends` cycle or a pathological chain. */
const MAX_EXTENDS_DEPTH = 16;

/**
 * The config governing `filePath` — the nearest tsconfig at or above it.
 *
 * TypeScript resolves a file against the project that includes it; the nearest
 * enclosing tsconfig is the faithful approximation of that without evaluating
 * `include`/`exclude` globs, and it is what makes a monorepo's per-package
 * `baseUrl` apply to that package's files instead of the root's.
 */
export function tsconfigFor(index: TsconfigIndex | null, filePath: string): TsconfigScope | null {
  if (index === null) return null;
  // A single project has no competing ancestor configs to search for on each import.
  if (index.scopes.length === 1) {
    const scope = index.scopes[0];
    return scope.dir === '' || filePath.startsWith(`${scope.dir}/`) ? scope : null;
  }
  let nearest = nearestByIndex.get(index);
  if (!nearest) {
    nearest = new Map();
    for (const scope of index.scopes) if (!nearest.has(scope.dir)) nearest.set(scope.dir, scope);
    nearestByIndex.set(index, nearest);
  }
  for (
    let slash = filePath.lastIndexOf('/');
    slash > 0;
    slash = filePath.lastIndexOf('/', slash - 1)
  ) {
    const scope = nearest.get(filePath.slice(0, slash));
    if (scope) return scope;
  }
  return nearest.get('') ?? null;
}

/** Projects in an empty solution that actually include this file. */
export function includedSolutionProjects(
  index: TsconfigIndex | null,
  scope: TsconfigScope | null,
  filePath: string,
) {
  const members = scope && index ? solutionMembersByIndex.get(index)?.get(scope) : undefined;
  return members?.filter((member) => selectionOf(member)(filePath));
}

/**
 * The config whose module options apply to `filePath`: {@link tsconfigFor},
 * except that a solution-style config defers to the projects it references.
 *
 * A solution-style `tsconfig.json` (`"files": []` plus `references`, the
 * Vite/Angular default) owns no files; tsserver opens a file in the referenced
 * project that includes it. When the referenced projects sit in the solution's
 * own directory, the nearest-config rule would otherwise hand every file to the
 * solution, which declares no `baseUrl` or `paths`. Several including projects
 * must agree on the options the caller reads (`agree`, e.g.
 * {@link sameResolutionOptions}); when they do not, the solution stays in
 * charge, as it does when no referenced project includes the file.
 */
export function projectTsconfigFor(
  index: TsconfigIndex | null,
  filePath: string,
  agree: (a: TsconfigScope, b: TsconfigScope) => boolean,
): TsconfigScope | null {
  const scope = tsconfigFor(index, filePath);
  const including = includedSolutionProjects(index, scope, filePath);
  if (!including?.length) return scope;
  const [first, ...rest] = including;
  return rest.every((other) => agree(first, other)) ? first : scope;
}

/** Literal roots precede wildcard groups. A file outside the project has no rank. */
export function projectSelection(scope: TsconfigScope) {
  let selected = selectionByScope.get(scope);
  if (!selected) {
    selected = compileFileSelection(scope);
    selectionByScope.set(scope, selected);
  }
  return selected;
}

export function selectionOf(scope: TsconfigScope): (file: string) => boolean {
  return projectSelection(scope).matches;
}

/** Whether two projects resolve a bare specifier alike: same `baseUrl` and `paths`, in order. */
export function sameResolutionOptions(a: TsconfigScope, b: TsconfigScope): boolean {
  return (
    a.baseUrl === b.baseUrl &&
    a.paths.length === b.paths.length &&
    a.paths.every(
      (mapping, i) =>
        mapping.pattern === b.paths[i].pattern &&
        mapping.targets.length === b.paths[i].targets.length &&
        mapping.targets.every((target, j) => target === b.paths[i].targets[j]),
    )
  );
}

/** Whether two projects compile a file to the same `module` kind. */
export function sameModuleKind(a: TsconfigScope, b: TsconfigScope): boolean {
  return a.module === b.module;
}

/** Whether a repo-relative path is one of the files a config's `files`/`include`/`exclude` select. */
export function fileSelection(scope: TsconfigScope) {
  return compileFileSelection(scope).matches;
}

function compileFileSelection(scope: TsconfigScope) {
  const descendants = (dir: string) => (dir ? `${dir}/**/*` : '**/*');
  const compile = (pattern: string, exclude: boolean) => {
    // TypeScript treats brackets, braces and parentheses literally. Only *, ** and ? are wildcards.
    // Only a final segment with no dots or wildcards implies a directory.
    // Like tsc, treat src/v1.0 literally. Use src/v1.0/**/* for its descendants.
    const tail = pattern.slice(pattern.lastIndexOf('/') + 1);
    const glob = /[.*?]/.test(tail) ? pattern : descendants(pattern);
    return new Minimatch(glob.replace(/[[\]\\]/g, String.raw`\$&`), {
      nobrace: true,
      noext: true,
      nonegate: true,
      nocomment: true,
      platform: 'linux',
      nocase: process.platform === 'win32',
      dot: exclude,
    });
  };
  const files = new Set(scope.files);
  // The default is recursive even when the project directory contains a dot.
  const patterns = scope.include ?? (scope.files ? [] : [descendants(scope.dir)]);
  const include = patterns.map((p) => compile(p, false));
  const exclude = scope.exclude?.map((p) => compile(p, true)) ?? [];
  const allowJs = scope.allowJs ?? scope.checkJs;
  const rank = (file: string) => {
    if (files.has(file)) return -1;
    if (!allowJs && /\.[cm]?jsx?$/i.test(file)) return;
    const group = include.findIndex((pattern) => pattern.match(file));
    if (group < 0) return;
    // An exclude matching a directory also excludes every descendant.
    for (
      let part = file;
      part && exclude.length;
      part = part.slice(0, Math.max(0, part.lastIndexOf('/')))
    ) {
      if (exclude.some((pattern) => pattern.match(part))) return;
    }
    return group;
  };
  return { rank, matches: (file: string) => rank(file) !== undefined };
}

// Read lazily: a project can append previously unseen references to this same set.
async function* readProjectConfigs(paths: ReadonlySet<string>, reads: ConfigReads) {
  for (const absPath of paths)
    yield readCompilerOptions(absPath, 0, reads).then((options) => ({ absPath, options }));
}

function repoRelativeFileSelection(
  repoRoot: string,
  { outDir, declarationDir, ...options }: ResolvedOptions,
) {
  // Apply implicit exclusions only after merging the entire extends chain.
  // An explicit exclude, even [], replaces them. Explicit files still win.
  const outputs = [outDir, declarationDir].filter((dir) => dir !== undefined);
  if (outputs.length) options.exclude ??= outputs;
  for (const key of ['files', 'include', 'exclude'] as const) {
    if (options[key]) options[key] = options[key].map((entry) => repoRelative(repoRoot, entry));
  }
  return options;
}

/** Load every tsconfig in the repo, resolving `extends` chains. */
export async function loadTsconfigIndex(repoRoot: string): Promise<TsconfigIndex | null> {
  const files = await findTsconfigFiles(repoRoot);
  if (files.length === 0) return null;

  const ranked: { scope: TsconfigScope; rank: number; path: string }[] = [];
  const references = new Map<string, string[]>();
  const reads: ConfigReads = { extended: new Set(), tried: new Set() };
  const pathsToRead = new Set(files);
  for await (const { absPath, options } of readProjectConfigs(pathsToRead, reads)) {
    if (options === null) continue;
    // `readCompilerOptions` resolves both to ABSOLUTE paths against whichever
    // config in the `extends` chain declared them, which is the only way the
    // chain stays unambiguous. Rebasing to repo-relative happens once, here.
    const baseUrl = options.baseUrl === undefined ? null : repoRelative(repoRoot, options.baseUrl);
    const paths = (options.paths ?? []).map((mapping) => ({
      pattern: mapping.pattern,
      targets: mapping.targets.map((t) => rebaseTarget(repoRoot, t)),
    }));
    // A config declaring NEITHER is kept, not skipped. Dropping it let
    // `tsconfigFor` fall through to an enclosing config, so a package whose own
    // tsconfig declares no `baseUrl` — meaning its non-relative specifiers are
    // package lookups — silently inherited the repo root's aliases instead.
    // An empty scope is the accurate answer for such a file, and only a scope
    // can express it.
    const { references: declared = [], ...compilerOptions } = repoRelativeFileSelection(
      repoRoot,
      options,
    );
    const targets = declared.filter((target) => {
      const relative = path.relative(repoRoot, target);
      return (
        relative &&
        !path.isAbsolute(relative) &&
        relative.split(path.sep)[0] !== '..' &&
        !relative.split(path.sep).includes('node_modules')
      );
    });
    references.set(absPath, targets);
    for (const target of targets) pathsToRead.add(target);
    ranked.push({
      scope: {
        ...compilerOptions,
        dir: repoRelative(repoRoot, path.dirname(absPath)),
        baseUrl,
        paths,
      },
      rank: configRank(path.basename(absPath)),
      path: absPath,
    });
  }
  if (ranked.length === 0) return null;

  // Deepest first, because `tsconfigFor` takes the first match and it must be
  // the most specific config rather than whichever the walk reached first.
  //
  // Then by filename rank WITHIN a directory, which is the half that is easy to
  // miss: `tsconfig.json` and `tsconfig.base.json` routinely sit side by side,
  // and the base exists to be extended, not to govern. Reading whichever the
  // directory listing returned first made a config's own `paths` invisible
  // whenever its base happened to be listed earlier.
  ranked.sort((a, b) => b.scope.dir.length - a.scope.dir.length || a.rank - b.rank);
  const programs = new Set(ranked.filter((entry) => entry.rank < 2).map((entry) => entry.path));
  for (const program of programs)
    for (const target of references.get(program) ?? []) programs.add(target);
  const scopes = ranked.map((entry) => entry.scope);
  const standalone = ranked.filter(
    (entry) => !programs.has(entry.path) && !reads.extended.has(entry.path),
  );
  const index: TsconfigIndex = {
    configFiles: repoFiles(await rootsOf(repoRoot), [...pathsToRead, ...reads.tried]),
    scopes,
    programs: ranked.filter((entry) => programs.has(entry.path)).map((entry) => entry.scope),
    standalonePrograms: standalone.map((entry) => entry.scope),
  };
  registerSolutionProjects(index, ranked, references);
  return index;
}

/** An empty solution delegates selection to its referenced projects. */
function registerSolutionProjects(
  index: TsconfigIndex,
  ranked: readonly { path: string; scope: TsconfigScope }[],
  references: ReadonlyMap<string, readonly string[]>,
): void {
  const scopeByPath = new Map(ranked.map((entry) => [entry.path, entry.scope]));
  const solutionMembers = new Map<TsconfigScope, readonly TsconfigScope[]>();
  for (const entry of ranked) {
    const { files, include } = entry.scope;
    // Omitting both selects **/*. An explicit empty list disables that default.
    if ((!files && !include) || files?.length || include?.length) continue;
    const members = (references.get(entry.path) ?? []).flatMap((target) => {
      const member = scopeByPath.get(target);
      return member && member !== entry.scope ? [member] : [];
    });
    if (members.length > 0) solutionMembers.set(entry.scope, members);
  }
  if (solutionMembers.size > 0) solutionMembersByIndex.set(index, solutionMembers);
}

/** Keep solution membership and program precedence without serializing full
 * copies of every referenced scope. Positions follow the resolver's own order. */
export function tsconfigResolutionSettings(index: TsconfigIndex) {
  const positions = new Map(index.scopes.map((scope, position) => [scope, position]));
  const positionOf = (scope: TsconfigScope) => positions.get(scope);
  const solutions = solutionMembersByIndex.get(index);
  return {
    scopes: index.scopes,
    programs: index.programs?.map(positionOf),
    standalone: index.standalonePrograms?.map(positionOf),
    references: index.scopes.map((scope) => solutions?.get(scope)?.map(positionOf)),
  };
}

/**
 * Precedence among configs sharing a directory: the project config governs, and
 * everything else is a base or a variant that exists to be extended.
 */
function configRank(fileName: string): number {
  if (fileName === 'tsconfig.json') return 0;
  if (fileName === 'jsconfig.json') return 1;
  return 2;
}

/** Resolved compiler options, rebased to repo-relative paths. */
interface ResolvedOptions {
  strict?: boolean;
  noImplicitAny?: boolean;
  strictNullChecks?: boolean;
  exactOptionalPropertyTypes?: boolean;
  noUncheckedIndexedAccess?: boolean;
  noResolve?: boolean;
  references?: string[];
  baseUrl?: string;
  outDir?: string;
  declarationDir?: string;
  paths?: TsPathMapping[];
  moduleDetection?: string;
  module?: string;
  moduleResolution?: string;
  resolvePackageJsonImports?: boolean;
  resolvePackageJsonExports?: boolean;
  customConditions?: string[];
  moduleSuffixes?: string[];
  allowJs?: boolean;
  checkJs?: boolean;
  jsx?: string;
  files?: string[];
  include?: string[];
  exclude?: string[];
}

/**
 * Read one tsconfig and merge in whatever it `extends`.
 *
 * Rebasing happens per FILE, before merging, because `extends` does not rebase
 * `baseUrl`: a base config at `configs/tsconfig.base.json` declaring
 * `"baseUrl": "."` means `configs/`, even when extended from `apps/web`. Doing
 * the rebase at read time is what keeps that true through the chain.
 */
async function readCompilerOptions(
  absPath: string,
  depth: number,
  reads: ConfigReads,
): Promise<ResolvedOptions | null> {
  if (depth > MAX_EXTENDS_DEPTH) {
    logger.warn(`[typescript] tsconfig extends chain too deep at ${absPath}; ignoring the rest`);
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonc(await fs.readFile(absPath, 'utf-8'));
  } catch {
    return null;
  }

  const dir = path.dirname(absPath);
  // Read what this config extends FIRST: `paths` targets resolve against the
  // EFFECTIVE `baseUrl`, which a config declaring `paths` alone inherits from
  // its base. Resolving them against this config's own directory instead would
  // load the right alias pattern and point every target at the wrong place.
  const inherited = await readExtended(parsed.extends, dir, depth, reads);

  // tsc --showConfig treats the jsconfig default as a local option. Even
  // an inherited allowJs: false yields to it. An explicit local false wins.
  const own: ResolvedOptions = path.basename(absPath) === 'jsconfig.json' ? { allowJs: true } : {};
  for (const key of ['files', 'include', 'exclude'] as const) {
    const list = parsed[key];
    if (Array.isArray(list)) {
      own[key] = list
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => path.resolve(dir, entry));
    }
  }
  const compilerOptions = parsed.compilerOptions;
  if (compilerOptions !== null && typeof compilerOptions === 'object') {
    const opts = compilerOptions as Record<string, unknown>;
    for (const key of [
      'allowJs',
      'checkJs',
      'resolvePackageJsonImports',
      'resolvePackageJsonExports',
      'noResolve',
      'strict',
      'noImplicitAny',
      'strictNullChecks',
      'exactOptionalPropertyTypes',
      'noUncheckedIndexedAccess',
    ] as const) {
      if (typeof opts[key] === 'boolean') own[key] = opts[key];
    }
    for (const key of ['moduleDetection', 'module', 'moduleResolution', 'jsx'] as const) {
      if (typeof opts[key] === 'string') own[key] = opts[key].toLowerCase();
    }
    for (const key of ['customConditions', 'moduleSuffixes'] as const) {
      const values = opts[key];
      if (Array.isArray(values)) {
        own[key] = values.filter((value): value is string => typeof value === 'string');
      }
    }
    for (const key of ['baseUrl', 'outDir', 'declarationDir'] as const) {
      if (typeof opts[key] === 'string') own[key] = path.resolve(dir, opts[key]);
    }
    if (opts.paths !== null && typeof opts.paths === 'object' && !Array.isArray(opts.paths)) {
      // tsc resolves `paths` targets against the effective `baseUrl` — this
      // config's own if it declares one, otherwise the inherited one — and
      // against the config's own directory only when neither exists. Doing it
      // here, per file, is what keeps an `extends` chain unambiguous: by the
      // time these merge, every target is already absolute.
      const pathsBase = own.baseUrl ?? inherited?.baseUrl ?? dir;
      own.paths = [];
      for (const [pattern, targets] of Object.entries(opts.paths as Record<string, unknown>)) {
        if (!Array.isArray(targets)) continue;
        const asStrings = targets
          .filter((t): t is string => typeof t === 'string')
          .map((t) => path.resolve(pathsBase, t));
        if (asStrings.length > 0) own.paths.push({ pattern, targets: asStrings });
      }
    }
  }

  // Own options win over inherited ones — that is what `extends` means. `paths`
  // is replaced wholesale rather than merged, matching tsc.
  return {
    ...(inherited ?? {}),
    ...own,
    // Project references belong to this configuration and are never inherited.
    references: Array.isArray(parsed.references)
      ? parsed.references.flatMap((reference: unknown) => {
          if (
            !reference ||
            typeof reference !== 'object' ||
            !('path' in reference) ||
            typeof reference.path !== 'string'
          )
            return [];
          const target = path.resolve(dir, reference.path);
          return [path.extname(target) === '.json' ? target : path.join(target, 'tsconfig.json')];
        })
      : undefined,
  };
}

async function* extendedTargets(value: unknown, fromDir: string, tried: Set<string>) {
  const specs = Array.isArray(value) ? value : [value];
  for (const spec of specs) {
    if (typeof spec === 'string') yield resolveExtendsTarget(spec, fromDir, tried);
  }
}

/** Follow `extends`, which may be a string or (TS 5+) an array, base-first. */
async function readExtended(
  value: unknown,
  fromDir: string,
  depth: number,
  reads: ConfigReads,
): Promise<ResolvedOptions | null> {
  let merged: ResolvedOptions | null = null;
  for await (const resolved of extendedTargets(value, fromDir, reads.tried)) {
    if (resolved === null) continue;
    reads.extended.add(resolved);
    const options = await readCompilerOptions(resolved, depth + 1, reads);
    if (options === null) continue;
    // Later entries win over earlier ones, per tsc's array semantics.
    merged = { ...(merged ?? {}), ...options };
  }
  return merged;
}

/**
 * An `extends` value is either a path or a package name.
 *
 * The package form (`"extends": "@tsconfig/node20/tsconfig.json"`,
 * `"@acme/tsconfig"`) lives in `node_modules`, which this tool deliberately
 * does NOT index — it is dependency code, not the repository's own. But not
 * indexing it is different from not READING it, and the distinction matters
 * here: a shared internal base config is exactly where a monorepo puts the
 * `paths` its packages import through, so refusing to open it loses aliases
 * that the repository genuinely declares.
 *
 * So the file is read from disk when it is there, walking `node_modules` up
 * from the extending config the way Node does. When it is absent — an
 * un-installed checkout, which is a shape a static analyser must expect and a
 * compiler may refuse — the answer is `null`, and the caller keeps whatever the
 * extending config declared itself. That degrades to fewer resolutions, never
 * to invented ones.
 */
async function resolveExtendsTarget(
  spec: string,
  fromDir: string,
  tried: Set<string>,
): Promise<string | null> {
  if (spec.startsWith('.') || path.isAbsolute(spec)) {
    const base = path.resolve(fromDir, spec);
    return firstReadableConfig([base, ...impliedSpellings(base)], tried);
  }
  for (const modulesDir of nodeModulesChain(fromDir)) {
    const found = await firstReadableConfig(packageSpellings(path.join(modulesDir, spec)), tried);
    if (found !== null) return found;
  }
  return null;
}

/** `<dir>/node_modules`, then each ancestor's, the way Node resolves. */
function* nodeModulesChain(fromDir: string): Generator<string> {
  let dir = fromDir;
  for (;;) {
    if (path.basename(dir) !== 'node_modules') yield path.join(dir, 'node_modules');
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

const impliedSpellings = (base: string): string[] => [
  `${base}.json`,
  path.join(base, 'tsconfig.json'),
];

/**
 * The spellings tsc looks at for a base named through a package. The name as written is one
 * only when it ends in `.json`: `"extends": "pkg/cfg"` beside a file `pkg/cfg` is TS6053.
 */
function packageSpellings(base: string): string[] {
  return base.endsWith('.json') ? [base, ...impliedSpellings(base)] : impliedSpellings(base);
}

/**
 * The first of `spellings` that is a readable file. Every spelling looked at
 * is recorded in `tried`, and so is the real path of what is there (the file
 * found, or a directory in its place), or the one a missing spelling would have:
 * a package linked from `node_modules` is a file of this repository under another name.
 */
async function firstReadableConfig(
  spellings: readonly string[],
  tried: Set<string>,
): Promise<string | null> {
  const missing: string[] = [];
  const found = await firstFileAmong(spellings, tried, missing);
  // The file a link would lead to is the repository file whose creation or
  // deletion changes this resolution, also when a later spelling was found.
  const wouldBe = await Promise.all(
    missing.map((candidate) => realPathBelowMissingTail(candidate)),
  );
  for (const target of wouldBe) tried.add(target);
  return found;
}

/** The first candidate that is a file; spellings that are not there go to `missing`. */
async function firstFileAmong(
  candidates: readonly string[],
  tried: Set<string>,
  missing: string[],
): Promise<string | null> {
  for (const candidate of candidates) {
    tried.add(candidate);
    try {
      const stat = await fs.stat(candidate);
      // A directory counts as looked at too: a file that was there before is one this read lost.
      tried.add(await fs.realpath(candidate));
      if (stat.isFile()) return candidate;
    } catch {
      missing.push(candidate); // not there (yet, or any more)
    }
  }
  return null;
}

// A chain of links longer than this is treated as a loop.
const MAX_LINK_HOPS = 16;

/**
 * `target` with its existing part resolved through links and the missing tail
 * appended. A link that is itself there while what it points to is gone (a
 * workspace package that was deleted) is followed by its text.
 */
async function realPathBelowMissingTail(target: string, hops = 0): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    const linked = hops < MAX_LINK_HOPS ? await danglingLinkTarget(target) : undefined;
    if (linked !== undefined) return realPathBelowMissingTail(linked, hops + 1);
    const parent = path.dirname(target);
    if (parent === target) return target;
    return path.join(await realPathBelowMissingTail(parent, hops), path.basename(target));
  }
}

/** Where a symbolic link points; undefined when `link` is not a link or is not there. */
async function danglingLinkTarget(link: string): Promise<string | undefined> {
  try {
    return path.resolve(path.dirname(link), await fs.readlink(link));
  } catch {
    return undefined;
  }
}

/**
 * The paths inside the repository that its scan can see: no `node_modules`, nothing outside.
 * `repoRoots` is the root as the caller named it and its real path: a checkout reached
 * through a link has its followed files under the second.
 */
function repoFiles(repoRoots: readonly string[], absolutePaths: Iterable<string>): string[] {
  const inside = new Set<string>();
  for (const absolute of absolutePaths) {
    for (const root of repoRoots) {
      const relative = repoPathBelow(root, absolute);
      if (relative === undefined) continue;
      inside.add(relative);
      break;
    }
  }
  return [...inside].sort(compareCodeUnits);
}

/** `absolute` as a path below `root`, or undefined when it is outside or under `node_modules`. */
function repoPathBelow(root: string, absolute: string): string | undefined {
  const relative = path.relative(root, absolute);
  if (!relative || path.isAbsolute(relative)) return undefined;
  const segments = relative.split(path.sep);
  if (segments[0] === '..' || segments.includes('node_modules')) return undefined;
  return segments.join('/');
}

/** `repoRoot` and, when it differs, the directory it really is. */
async function rootsOf(repoRoot: string): Promise<string[]> {
  try {
    const real = await fs.realpath(repoRoot);
    return real === repoRoot ? [repoRoot] : [repoRoot, real];
  } catch {
    return [repoRoot];
  }
}

async function findTsconfigFiles(repoRoot: string): Promise<string[]> {
  const found: string[] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: repoRoot, depth: 0 }];
  let queueHead = 0;
  let dirsScanned = 0;

  while (queueHead < queue.length && dirsScanned < SCAN_MAX_DIRS) {
    const { dir, depth } = queue[queueHead++]!;
    dirsScanned++;
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const childDir = path.join(dir, entry.name);
        if (isHardcodedIgnoredDirectoryAtPath(repoRoot, childDir)) continue;
        if (depth < SCAN_MAX_DEPTH) queue.push({ dir: childDir, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      // `tsconfig.json`, `tsconfig.app.json`, `jsconfig.json`, … — any of them
      // can carry the `baseUrl`/`paths` that governs its directory.
      if (/^(ts|js)config(\..+)?\.json$/.test(entry.name)) {
        found.push(path.join(dir, entry.name));
      }
    }
  }
  return found;
}

/** Strip comments and trailing commas — tsconfig is JSONC, not JSON. */
function parseJsonc(raw: string): Record<string, unknown> {
  const withoutComments = raw
    .replace(/\\"|"(?:\\"|[^"])*"|(\/\/.*$)|(\/\*[\s\S]*?\*\/)/gm, (match, line, block) =>
      line !== undefined || block !== undefined ? '' : match,
    )
    .replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(withoutComments) as Record<string, unknown>;
}

function repoRelative(repoRoot: string, absDir: string, pathApi: typeof path = path): string {
  const rel = pathApi.relative(repoRoot, absDir).split(pathApi.sep).join('/');
  return rel === '.' || rel === '' ? '' : rel;
}

/**
 * A `paths` target rebased to repo-relative, keeping any trailing `*`.
 *
 * `path.resolve` swallows the wildcard into a path segment, so it is stripped
 * before resolving and re-appended after — the `*` is a substitution marker,
 * not a directory named `*`.
 *
 * `pathApi` is injectable so the win32 separator branch is unit-testable from a
 * POSIX runner; production callers always use the platform-bound `path`.
 */
function rebaseTarget(repoRoot: string, absTarget: string, pathApi: typeof path = path): string {
  // `/repo/src/*` must come back as `src/*`, not `src*`: stripping only the
  // star leaves a trailing slash that `path.relative` then eats.
  //
  // The target arrives from `path.resolve`, so on Windows it is `C:\repo\src\*`
  // and an `endsWith('/*')` check never matches. It fell through to the bare
  // `*` branch, `path.relative` ate the trailing backslash, and every alias
  // target came back as `src*` — which `substituteStar` turns into `srclib/x`,
  // so nothing an alias reached was ever resolved on Windows. Normalise the
  // separator before looking at the suffix.
  const normalized = absTarget.split(pathApi.sep).join('/');
  const suffix = normalized.endsWith('/*') ? '/*' : normalized.endsWith('*') ? '*' : '';
  const base = suffix === '' ? normalized : normalized.slice(0, -suffix.length);
  const prefix = repoRelative(repoRoot, base, pathApi);
  // A target naming the repo ROOT (`"*": ["./*"]` under `baseUrl: "."`) leaves
  // an empty prefix, and `${''}${'/*'}` is `/*`. `substituteStar` turns that
  // into `/lib/date`, but `resolveFile` matches repo-relative keys and never
  // strips a leading slash, so `lib/date.ts` misses and the alias goes
  // external. The bare `*` is the encoding that substitutes correctly — and it
  // is what the pre-#3203 Windows path emitted by accident, so this keeps the
  // separator fix from narrowing what already resolved there.
  if (prefix === '' && suffix === '/*') return '*';
  return `${prefix}${suffix}`;
}

/** Test seam for {@link rebaseTarget} (see `test/unit/tsconfig-rebase-target.test.ts`). */
export const _rebaseTargetForTests = rebaseTarget;
