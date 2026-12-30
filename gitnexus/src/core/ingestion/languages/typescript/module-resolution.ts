/**
 * TypeScript / JavaScript module resolution (#2953).
 *
 * This is the algorithm `tsc` and Node actually run, in the order they run it.
 * It replaces `utils/suffix-index.ts:suffixResolve` on the TS/JS/Vue path,
 * which answered a different question — "does any file in this repo have a path
 * ending in this specifier?" — and answered it by dropping leading segments
 * until something matched. That is why `@acme/telemetry/nest`, a registry
 * dependency, landed on the repo's only path ending in `nest/index.ts`.
 *
 * Every rule below resolves against something DECLARED: a real path, a
 * `tsconfig` mapping, or a `package.json` manifest. A specifier that matches
 * none of them is external, and external resolves to nothing. There is
 * deliberately no fallback: a guess is what this module exists to remove, and
 * an edge nobody declared is worse than a missing one precisely because it
 * cannot be told apart from a real one downstream.
 *
 * ## The order, and why it is this order
 *
 *   1. relative / absolute — a path is a path; nothing else can claim it.
 *   2. tsconfig `paths` — explicit mappings win over `baseUrl`, and the LONGEST
 *      matching pattern wins among them (tsc's rule, not first-declared).
 *   3. tsconfig `baseUrl` — the rule that makes `import 'src/utils/foo'` legal.
 *      Note it applies only when a config actually declares one; without it,
 *      TypeScript treats a non-relative specifier as a package lookup, and so
 *      does this module.
 *   4. package.json `imports` — scoped to the importing package. Node resolves
 *      `#` specifiers directly here, TypeScript first tries declared aliases.
 *   5. workspace package — the manifest map, resolved through that package's
 *      own `exports` / `main` / `module` / `types`.
 *   6. anything else — external. `null`.
 */

import type { JsFamilyScopeContextOptions } from '../js-family-scope-context.js';
import type { NodeWorkspacePackages, PackageConditions } from './workspace-packages.js';
import {
  matchSubpathMap,
  nodePackageNameOf,
  nodePackageIsEsm,
  nodePackageType,
  nodePackageImports,
  nativePackageSubpath,
  resolveNativeRequire,
  resolveNodeWorkspaceImport,
  substituteStar,
} from './workspace-packages.js';
import {
  NODE_REQUIRE_EXTENSIONS,
  NODE_TS_EXTENSIONS,
  resolveFile,
  scriptExtension,
  matchTsPath,
  type FileResolutionOptions,
} from './file-candidates.js';
import {
  includedSolutionProjects,
  selectionOf,
  tsconfigFor,
  type TsconfigIndex,
  type TsPathMapping,
  type TsconfigScope,
} from './tsconfig.js';

export interface TsModuleResolutionContext {
  /** Explicit loader syntax. Static TypeScript imports depend on the emit mode. */
  readonly loader?: 'import' | 'require';
  readonly fromFile: string;
  readonly allFilePaths: ReadonlySet<string>;
  readonly tsconfigs: TsconfigIndex | null;
  readonly workspacePackages: NodeWorkspacePackages | null;
}

const nodeModule = /^node(?:16|18|20|next)$/;

function packageMode(config: TsconfigScope | null) {
  const mode = config?.moduleResolution;
  if (mode === 'node10' || mode === 'node') return 'legacy';
  return nodeModule.test(mode ?? config?.module ?? '') ? 'node' : 'project';
}

/** Apply the same package visibility during scanning and module lookup. */
export function usesPackageExports(config: TsconfigScope | null, mode = packageMode(config)) {
  return mode === 'node' || (mode !== 'legacy' && config?.resolvePackageJsonExports !== false);
}

function packageConditions(
  ctx: TsModuleResolutionContext,
  config: TsconfigScope | null,
  typescript: boolean,
  nativeScript = false,
  redirects?: ImportRedirects,
): PackageConditions {
  const mode = typescript ? packageMode(config) : 'node';
  const node = mode === 'node';
  // TS7 defaults CommonJS to Bundler. Only an explicit legacy compiler lookup
  // disables self-references. Native scripts still use their own package scope.
  const node10 = mode === 'legacy';
  return {
    loader: ctx.loader ?? staticLoader(ctx, config, typescript, node),
    typescript,
    nativeScript,
    node,
    custom: typescript ? config?.customConditions : undefined,
    moduleSuffixes: typescript ? config?.moduleSuffixes : undefined,
    allowJs: config?.allowJs ?? config?.checkJs,
    // Node16/Next use the loader's package maps even for explicit false.
    // Bundler can disable either lookup. Node10 has neither, including self-name lookup.
    resolvePackageJsonImports: node || (!node10 && config?.resolvePackageJsonImports !== false),
    resolvePackageJsonExports: usesPackageExports(config, mode),
    selfReferenceFrom: node10 ? undefined : ctx.fromFile,
    compilerLookup: node10 || redirects ? { fromFile: ctx.fromFile, redirects } : undefined,
  };
}

function staticLoader(
  ctx: TsModuleResolutionContext,
  config: TsconfigScope | null,
  typescript: boolean,
  node: boolean,
): 'import' | 'require' {
  if (!typescript || /\.m[jt]s$/.test(ctx.fromFile)) return 'import';
  if (/\.c[jt]s$/.test(ctx.fromFile) || config?.module === 'commonjs') return 'require';
  return node && !nodePackageIsEsm(ctx.fromFile, ctx.workspacePackages) ? 'require' : 'import';
}

function isNativeJavaScript(ctx: TsModuleResolutionContext, compilerScript: boolean): boolean {
  if (/\.[mc]js$/.test(ctx.fromFile)) return true;
  // A compiled .js file can reference the output of a .ts file, including
  // in a CommonJS package. Unmanaged require still uses Node's extension order.
  if (compilerScript || !ctx.fromFile.endsWith('.js')) return false;
  return (
    ctx.loader === 'require' || nodePackageType(ctx.fromFile, ctx.workspacePackages) !== undefined
  );
}

/**
 * Resolve one specifier to a repo file, or `null` when nothing in the repo
 * declares it.
 */
export function resolveTsModule(specifier: string, ctx: TsModuleResolutionContext): string | null {
  if (specifier === '') return null;
  const scope = tsconfigFor(ctx.tsconfigs, ctx.fromFile);
  const projects = projectsForImport(ctx.tsconfigs, scope, ctx.fromFile);
  if (!projects?.length) return resolveInProject(specifier, ctx, scope);

  // A solution owns no files. Its projects may have different options yet
  // select the same file. Never fall through to a third target on conflict.
  const target = resolveInProject(specifier, ctx, projects[0]);
  for (let i = 1; target !== null && i < projects.length; i++) {
    if (resolveInProject(specifier, ctx, projects[i]) !== target) return null;
  }
  return target;
}

function projectFileOptions(
  conditions: PackageConditions,
  config: TsconfigScope | null,
): FileResolutionOptions {
  const { typescript, node, nativeScript } = conditions;
  const native = typescript ? node : nativeScript === true;
  let extensions: readonly string[] | undefined;
  if (!typescript && native) extensions = NODE_REQUIRE_EXTENSIONS;
  else if (typescript && config !== null) extensions = NODE_TS_EXTENSIONS;
  return {
    // A mixed project may bind an emitted name to its signature, while
    // native JavaScript must still find the file the Node loader selects.
    typescript: typescript || (!native && conditions.allowJs === true),
    substituteDeclarations: typescript,
    sourceFallback: !native,
    literalFirst: !typescript,
    moduleSuffixes: conditions.moduleSuffixes,
    exact: native && conditions.loader === 'import',
    extensions,
  };
}

/** A files/include list selects roots. Their imports can pull additional
 * scripts into the same program. Both family passes share a scan, while
 * final import linking receives the config index for just that pass. */
type ScriptMembers = Map<string, readonly TsconfigScope[] | undefined>;
const importsByScan = new WeakMap<
  ReadonlySet<string>,
  {
    members: ScriptMembers;
    typedImports: Map<string, string[]>;
  }
>();
// The typed pass contains only its imported script dependencies. An unvisited
// script root can still change the compiler's declaration order.
const sourcesByProject = new WeakMap<TsconfigScope, ReadonlySet<string>>();
export function scannedProjectSources(project: TsconfigScope) {
  return sourcesByProject.get(project);
}
const importsByIndex = new WeakMap<TsconfigIndex, { members: ScriptMembers; typedPass: boolean }>();

/** An empty solution has no options of its own. A dependency outside its
 * projects' root sets inherits the importing projects, including on replay. */
function projectsForImport(index: TsconfigIndex | null, scope: TsconfigScope | null, file: string) {
  const roots = includedSolutionProjects(index, scope, file);
  const inherited = index && importsByIndex.get(index)?.members.get(file);
  if (!inherited?.length) return roots;
  return roots?.length ? [...new Set([...roots, ...inherited])] : inherited;
}

const scriptFile = /\.[cm]?jsx?$/i;

function followsImports(scope: TsconfigScope | null): scope is TsconfigScope {
  return (
    scope !== null &&
    !scope.noResolve &&
    (scope.allowJs ?? scope.checkJs) === true &&
    !!(scope.files || scope.include || scope.exclude)
  );
}

/** A second project can reach a file after its first visit. Revisit its
 * resolved dependencies only when a new owner joins, including in cycles. */
function addScriptOwner(members: ScriptMembers, file: string, projects?: readonly TsconfigScope[]) {
  const prior = members.get(file);
  if (!members.has(file)) members.set(file, projects);
  else if (prior && projects?.some((project) => !prior.includes(project)))
    members.set(file, [...new Set([...prior, ...projects])]);
  else return false;
  return true;
}

export function scriptProjectWorklist(
  options: Pick<
    JsFamilyScopeContextOptions,
    'resolutionConfig' | 'allScannedPaths' | 'primaryFilePaths'
  >,
  typedPass: boolean,
) {
  const { resolutionConfig: config, allScannedPaths: scan, primaryFilePaths: paths } = options;
  const index = (config as { tsconfigs?: TsconfigIndex } | undefined)?.tsconfigs;
  if (index?.scopes.length === 1) sourcesByProject.set(index.scopes[0], scan);
  const programs = index?.scopes.filter(followsImports);
  if (!programs?.length) return;
  const competing = programs.length > 1;
  const state = importsByScan.get(scan) ?? {
    members: new Map<string, readonly TsconfigScope[] | undefined>(),
    typedImports: new Map<string, string[]>(),
  };
  const { members, typedImports } = state;
  importsByScan.set(scan, state);
  importsByIndex.set(index, { members, typedPass });

  const queue: string[] = [];
  const deferred = new Set<string>();
  const included = (project: TsconfigScope, file: string) =>
    members.has(file) || selectionOf(project)(file);
  for (const file of paths) {
    const scope = tsconfigFor(index, file);
    if (!members.has(file)) {
      // A solution can declare allowJs while delegating all of its roots.
      const projects = includedSolutionProjects(index, scope, file);
      const selected = projects
        ? projects.length > 0
        : !followsImports(scope) || selectionOf(scope)(file);
      if (!selected) {
        deferred.add(file);
        continue;
      }
      if (!projects && followsImports(scope)) members.set(file, undefined);
    }
    queue.push(file);
  }
  const include = (target: string, projects?: readonly TsconfigScope[]) => {
    const work = [target];
    for (const file of work) {
      if (!addScriptOwner(members, file, projects)) continue;
      if (deferred.delete(file)) queue.push(file);
      const dependencies = typedImports.get(file);
      if (!dependencies) continue;
      if (!projects || !competing) typedImports.delete(file);
      for (const path of dependencies) work.push(path);
    }
  };
  return {
    queue,
    deferred,
    follow(from: string, target: string) {
      if (members.has(target) && !members.get(target)) return;
      const scope = tsconfigFor(index, from);
      if (scope === null || tsconfigFor(index, target) !== scope) return;
      const projects = projectsForImport(index, scope, from)?.filter(followsImports);
      if (!projects && !followsImports(scope)) return;
      if (!projects && included(scope, from)) return include(target);
      // A referenced project can arrive through a longer path. Keep just
      // the resolved paths needed to propagate that ownership without reparsing.
      if (
        (projects?.length && competing) ||
        (!projects?.length && typedPass && !scriptFile.test(from))
      ) {
        const edges = typedImports.get(from);
        if (edges) edges.push(target);
        else typedImports.set(from, [target]);
      }
      if (projects?.length) include(target, projects);
    },
  };
}

interface ImportRedirects {
  readonly active: Set<string>;
  attempts: number;
  incomplete: boolean;
}

function resolveInProject(
  specifier: string,
  ctx: TsModuleResolutionContext,
  config: TsconfigScope | null,
  redirects?: ImportRedirects,
): string | null {
  const script = scriptFile.test(ctx.fromFile);
  if (script && config) {
    const program = ctx.tsconfigs && importsByIndex.get(ctx.tsconfigs);
    const selected =
      (config.allowJs ?? config.checkJs) === true &&
      (program?.members.has(ctx.fromFile) || selectionOf(config)(ctx.fromFile));
    if (!selected) {
      const runtime = resolveWithOptions(specifier, ctx, null, true, redirects);
      // A context script may still be imported by a JavaScript root. Leave
      // conflicting choices to its own pass until membership is established.
      if (
        runtime &&
        program?.typedPass &&
        followsImports(config) &&
        resolveWithOptions(specifier, ctx, config, true, redirects) !== runtime
      )
        return null;
      return runtime;
    }
  }
  return resolveWithOptions(specifier, ctx, config, script, redirects);
}

// Compilation order follows the project's resolution mode even when the
// native loader for this source would select a different runtime module.
export function resolveProgramImport(
  specifier: string,
  ctx: TsModuleResolutionContext,
  config: TsconfigScope,
) {
  return resolveWithOptions(specifier, ctx, config, false);
}

function resolveWithOptions(
  specifier: string,
  ctx: TsModuleResolutionContext,
  project: TsconfigScope | null,
  script: boolean,
  redirects?: ImportRedirects,
): string | null {
  const compilerScript = script && project !== null;
  // Explicit Node launchers retain their loader's conditions and extensions.
  const nativeScript = script && isNativeJavaScript(ctx, compilerScript);
  const typescript = !script || (compilerScript && !nativeScript);
  const conditions = packageConditions(ctx, project, typescript, nativeScript, redirects);
  const files = projectFileOptions(conditions, project);

  // 1. A path specifier.
  if (specifier.startsWith('/') || specifier.startsWith('.'))
    return resolvePathSpecifier(specifier, ctx, conditions, files);

  const internal = specifier.startsWith('#');

  if (project) {
    const alias = resolveCompilerAlias(specifier, ctx, project, files, nativeScript);
    if (alias !== null) return alias;
  }

  if (!ctx.workspacePackages) return null;
  if (internal) return resolveSubpathImport(specifier, ctx, conditions, project, files, redirects);
  return resolveNodeWorkspaceImport(
    specifier,
    ctx.workspacePackages,
    ctx.allFilePaths,
    conditions,
    files,
  );
}

/** Direct require() looks up a literal path. Native import uses a file URL. */
function resolvePathSpecifier(
  specifier: string,
  ctx: TsModuleResolutionContext,
  conditions: PackageConditions,
  files: FileResolutionOptions,
) {
  if (conditions.nativeScript && conditions.loader === 'import') {
    const path = nativePackageSubpath(specifier, 'import', ctx.fromFile);
    return path && ctx.allFilePaths.has(path) ? path : null;
  }
  const joined = specifier.startsWith('/') ? specifier.slice(1) : joinFrom(ctx.fromFile, specifier);
  if (joined === null) return null;
  if (conditions.nativeScript && conditions.loader === 'require' && specifier.startsWith('.'))
    return resolveNativeRequire(joined, specifier, ctx.workspacePackages, ctx.allFilePaths);
  return resolveFile(joined, ctx.allFilePaths, files);
}

function resolveCompilerAlias(
  specifier: string,
  ctx: TsModuleResolutionContext,
  config: TsconfigScope,
  files: FileResolutionOptions,
  nativeScript: boolean,
) {
  if (!config.paths.length && config.baseUrl === null) return null;
  let aliases = files;
  if (nativeScript) {
    const { node, loader } = packageConditions(ctx, config, true);
    aliases = {
      typescript: true,
      substituteDeclarations: true,
      moduleSuffixes: config.moduleSuffixes,
      extensions: NODE_TS_EXTENSIONS,
      exact: node && loader === 'import',
    };
  }
  const mapped = resolveViaPaths(specifier, config.paths, ctx.allFilePaths, aliases);
  if (mapped !== null || config.baseUrl === null) return mapped;
  return resolveFile(joinRepo(config.baseUrl, specifier), ctx.allFilePaths, aliases);
}

/**
 * Apply `paths` the way tsc does: the pattern with the longest literal prefix
 * before `*` wins, and its targets are tried in declaration order.
 *
 * The old loader kept `targets[0]` and treated the pattern as a plain prefix,
 * which silently mis-resolves the common `"@/*": ["./src/*", "./generated/*"]`
 * shape — the second target is where half of a generated-code monorepo lives.
 */
function resolveViaPaths(
  specifier: string,
  paths: readonly TsPathMapping[],
  allFiles: ReadonlySet<string>,
  options: FileResolutionOptions,
): string | null {
  const match = matchTsPath(specifier, paths);
  // Only targets from the winning pattern participate, even if every target misses.
  if (!match) return null;
  const { targets, stem } = match;
  for (const target of targets) {
    const candidate = stem === null ? target : substituteStar(target, stem);
    const resolved = resolveFile(candidate, allFiles, {
      ...options,
      literalFirst: options.literalFirst || scriptExtension(target) !== '',
    });
    if (resolved !== null) return resolved;
  }
  return null;
}

function stopCompilerRedirect(redirects?: ImportRedirects) {
  if (redirects) redirects.incomplete = true;
  return null;
}

/** The compiler looks up non-relative imports targets again, including paths.
 * A wildcard may grow on every expansion without repeating an exact name. */
function resolveCompilerRedirect(
  target: string,
  ctx: TsModuleResolutionContext,
  config: TsconfigScope | null,
  redirects: ImportRedirects,
): string | null {
  if (!target.startsWith('#') && nodePackageNameOf(target) === null) return null;
  if (redirects.active.has(target) || redirects.attempts >= 64 || target.length > 4096)
    return stopCompilerRedirect(redirects);
  redirects.attempts++;
  redirects.active.add(target);
  const resolved = resolveInProject(target, ctx, config, redirects);
  redirects.active.delete(target);
  return resolved;
}

/** Bundler and NodeNext support slash-prefixed private names in the compiler. */
function validPrivateName(
  specifier: string,
  config: TsconfigScope | null,
  { typescript, node }: PackageConditions,
) {
  if (specifier === '#') return false;
  if (!specifier.startsWith('#/')) return true;
  return typescript && (!node || (config?.moduleResolution ?? config?.module) === 'nodenext');
}

/** Resolve `#name` against the importing file's own package manifest. */
function resolveSubpathImport(
  specifier: string,
  ctx: TsModuleResolutionContext,
  conditions: PackageConditions,
  config: TsconfigScope | null,
  files: FileResolutionOptions,
  redirects?: ImportRedirects,
): string | null {
  const packages = ctx.workspacePackages;
  if (
    packages === null ||
    conditions.resolvePackageJsonImports === false ||
    !validPrivateName(specifier, config, conditions)
  )
    return null;
  const imports = nodePackageImports(ctx.fromFile, packages);
  if (!imports) return null;
  // `imports` takes pattern keys (`"#internal/*"`) exactly like `exports`, so
  // it gets the same matcher rather than an exact lookup.
  for (const stem of matchSubpathMap(imports, specifier, conditions) ?? []) {
    if (stem === null) return null;
    let resolved: string | null;
    if (typeof stem === 'string') {
      resolved = resolveFile(stem, ctx.allFilePaths, {
        typescript: conditions.typescript,
        moduleSuffixes: conditions.moduleSuffixes,
        sourceFallback: files.sourceFallback,
        exact: packages.packageImports !== undefined,
      });
    } else if ('incomplete' in stem) {
      return stopCompilerRedirect(redirects);
    } else if (conditions.typescript) {
      redirects ??= { active: new Set([specifier]), attempts: 0, incomplete: false };
      resolved = resolveCompilerRedirect(stem.package, ctx, config, redirects);
      // An incomplete walk gives no evidence that a later alternative is reachable.
      if (redirects.incomplete) return null;
    } else {
      resolved = resolveNodeWorkspaceImport(
        stem.package,
        packages,
        ctx.allFilePaths,
        conditions,
        files,
      );
    }
    if (resolved !== null) return resolved;
  }
  return null;
}

/**
 * Resolve a relative specifier against the importing file's directory, or
 * `null` when it climbs out of the repository.
 *
 * Popping an empty segment list would silently CLAMP at the root, so
 * `../../../secret` from `src/main.ts` became `secret` and could resolve a
 * repo-root file the specifier never named. Outside the repo there is nothing
 * indexed to resolve to, so the honest answer is nothing.
 */
function joinFrom(fromFile: string, specifier: string): string | null {
  const segments = fromFile.split('/').slice(0, -1);
  for (const part of specifier.split('/')) {
    if (part === '.' || part === '') continue;
    if (part === '..') {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.join('/');
}

function joinRepo(dir: string, rest: string): string {
  return dir === '' ? rest : `${dir}/${rest}`;
}

/** Whether a specifier names a package rather than a path — used by callers
 *  that want to report an unresolved import as external rather than missing. */
export function isPackageSpecifier(specifier: string): boolean {
  return nodePackageNameOf(specifier) !== null;
}
