import path from 'node:path';
import {
  JS_TO_TS,
  matchTsPath,
  NODE_TYPE_EXTENSIONS,
  resolveExtensionProbes,
  scriptExtension,
} from './file-candidates.js';
import type { ModuleConfig } from './module-exports.js';
import { usesPackageExports } from './module-resolution.js';
import {
  loadNodeWorkspacePackages,
  substituteStar,
  versionedDirectoryTargets,
  versionedSubpath,
  type NodeWorkspacePackage,
  type NodeWorkspacePackages,
} from './workspace-packages.js';
import {
  loadTsconfigIndex,
  projectSelection,
  type TsPathMapping,
  type TsconfigIndex,
  type TsconfigScope,
} from './tsconfig.js';

const DECLARATION_COMPANION_SUFFIXES = [
  { declaration: '.d.ts', implementations: ['.ts', '.tsx'] },
  { declaration: '.d.mts', implementations: ['.mts'] },
  { declaration: '.d.cts', implementations: ['.cts'] },
] as const;

function companionImplementations(filePath: string) {
  const companion = DECLARATION_COMPANION_SUFFIXES.find(({ declaration }) =>
    filePath.endsWith(declaration),
  );
  if (!companion) return;
  const stem = filePath.slice(0, -companion.declaration.length);
  return companion.implementations.map((suffix) => stem + suffix);
}

function hasImplementationSibling(
  paths: readonly string[] | undefined,
  inventory: { has(path: string): boolean },
) {
  return paths?.some((file) => inventory.has(file));
}

export function effectivePrograms(
  index: TsconfigIndex | null | undefined,
): readonly TsconfigScope[] {
  return index?.standalonePrograms?.length
    ? [...(index.programs ?? []), ...index.standalonePrograms]
    : (index?.programs ?? index?.scopes ?? []);
}

function includeDirectory(pattern: string): string {
  const prefix = pattern.split(/[?*]/, 1)[0];
  if (prefix.endsWith('/')) return prefix.slice(0, -1);
  if (prefix === pattern && !path.posix.extname(prefix)) return prefix;
  return prefix.slice(0, Math.max(0, prefix.lastIndexOf('/')));
}

export type ProjectSelections = Map<string, Set<TsconfigScope>>;

export function projectFileSelections(projects: readonly TsconfigScope[]) {
  const selections: ProjectSelections = new Map();
  for (const project of projects) {
    for (const pattern of project.include ?? (project.files ? [] : [project.dir])) {
      const dir = includeDirectory(pattern);
      const existing = selections.get(dir);
      if (existing) existing.add(project);
      else selections.set(dir, new Set([project]));
    }
  }
  return selections;
}

const higherExtensions = new Map<string, readonly string[]>([
  ...JS_TO_TS,
  ['.jsx', [...NODE_TYPE_EXTENSIONS, '.js']],
  ['.tsx', ['.ts']],
  ...DECLARATION_COMPANION_SUFFIXES.map(
    ({ declaration, implementations }) => [declaration, implementations] as const,
  ),
]);

/** TypeScript 7 can keep a later .d.cts or .d.mts alongside an implementation.
 * Likewise a plain script may follow a .d.ts. In the reverse order the higher
 * priority extension replaces the earlier wildcard match. */
export function projectRootRank(
  file: string,
  project: TsconfigScope,
  files: { has(path: string): boolean },
): number | undefined {
  const { rank } = projectSelection(project);
  const order = rank(file);
  if (order === undefined || order < 0) return order;
  const ext = scriptExtension(file),
    higher = higherExtensions.get(ext);
  if (!higher) return order;
  const stem = file.slice(0, -ext.length);
  for (const candidate of higher) {
    const sibling = stem + candidate;
    if (!files.has(sibling)) continue;
    // Of these peers only .js can itself have been displaced by .d.ts.
    const previous = candidate === '.js' ? projectRootRank(sibling, project, files) : rank(sibling);
    if (previous === undefined) continue;
    const coexist = ext === '.d.cts' || ext === '.d.mts' || candidate === '.d.ts';
    if (!coexist || previous > order || (previous === order && candidate > ext)) return;
  }
  return order;
}
export function* selectProjectRoots(
  filePath: string,
  selections: ProjectSelections,
  files: { has(path: string): boolean },
) {
  let dir = filePath;
  do {
    dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')));
    for (const project of selections.get(dir) ?? []) {
      if (projectRootRank(filePath, project, files) !== undefined) yield project;
    }
  } while (dir);
}

/** A typed wildcard can supply the entire ".d" in "*.ts", or just the
 * missing part of "lib.*.ts" or "lib.d*.ts", before suffix insertion. */
function* declarationTemplates({ pattern, targets }: TsPathMapping) {
  for (const pathTemplate of targets) {
    // An emitted path such as "*.js" may expand to "lib.d.js" and then
    // resolve to "lib.d.ts" before looking for any sibling of "lib".
    const extension = scriptExtension(pathTemplate);
    const source = JS_TO_TS.get(extension)?.find((candidate) => candidate.endsWith('ts'));
    const target = source ? pathTemplate.slice(0, -extension.length) + source : pathTemplate;
    if (!target.includes('*')) {
      yield target;
      continue;
    }
    if (!pattern.includes('*')) continue;
    yield target.replace(/\*d?(\.[cm]?ts)$/, '*.d$1');
    const exact = target.replace(/\.(?:\*d?|d\*)(\.[cm]?ts)$/, '.d$1');
    if (exact !== target) yield exact;
  }
}

function* declarationCandidates(mapping: TsPathMapping, suffixes: Iterable<string>) {
  for (const target of declarationTemplates(mapping)) {
    const extension = scriptExtension(target);
    if (!extension.startsWith('.d.')) continue;
    const stem = target.slice(0, -extension.length);
    for (const suffix of suffixes) yield stem + suffix + extension;
  }
}

/** Explicit mappings can select a declaration before its sibling. Preserve
 * candidates for import resolution without adding them to the project roots. */
export function* mappedDeclarationTargets(project: TsconfigScope) {
  const suffixes = project.moduleSuffixes?.length ? project.moduleSuffixes : [''];
  for (const mapping of project.paths) yield* declarationCandidates(mapping, suffixes);
}

/** The loader chooses the active branch at each use, after the scan. */
function* packageFiles(entry: NodeWorkspacePackage['entries'][number]): Generator<string> {
  if (!entry) return;
  if (typeof entry === 'string') yield entry;
  else if ('literal' in entry) yield entry.literal;
  else if ('conditions' in entry)
    for (const [, child] of entry.conditions) yield* packageFiles(child);
  else if ('alternatives' in entry)
    for (const child of entry.alternatives) yield* packageFiles(child);
}

const parentSegments = /^(?:\.\.\/)+/u;

function* versionedDeclarations(mapping: TsPathMapping, dir: string) {
  for (const target of mapping.targets) {
    const direct = versionedSubpath(target, null, dir);
    if (direct) yield direct;
    const star = target.indexOf('*');
    if (star < 0 || direct?.includes('*')) continue;
    // A parent segment can consume the wildcard for a single-component
    // import. A longer capture still has a directory before that suffix.
    const tail = path.posix.normalize(target.slice(star + 1).replace(/^\/+/u, ''));
    const rest = tail.replace(parentSegments, '');
    if (rest === tail) continue;
    const nested = versionedSubpath(target.slice(0, star + 1) + '/' + rest, null, dir);
    if (nested) yield nested;
  }
}

// The subpath directory is unknown until import resolution. A parent
// segment may reach the package root or leave a deeper directory prefix.
// Normalizing a synthetic "*/.." here would keep only the root case.
function* versionedIndexDeclarations(paths: readonly TsPathMapping[], dir: string) {
  const match = matchTsPath('index', paths);
  if (!match) return;
  for (const target of match.targets) {
    const entry = path.posix.normalize(
      match.stem === null ? target : substituteStar(target, match.stem),
    );
    if (entry.includes('*')) continue;
    const suffix = entry.replace(parentSegments, '');
    if (suffix !== entry) yield path.posix.join(dir, suffix);
    yield path.posix.join(dir, '*', suffix);
  }
}

// A link visible to just one consumer can still select a root declaration.
// A sibling file alone does not expose the package directory.
function exposesPackageDirectory(pkg: NodeWorkspacePackage) {
  if (pkg.dir || pkg.linkedRoot) return true;
  for (const entry of pkg.installations?.values() ?? []) if (entry.workspace) return true;
  return false;
}

function* versionedMappings(pkg: NodeWorkspacePackage, legacy: boolean) {
  if (!pkg.typesVersions || (pkg.declaresExports && !legacy) || !exposesPackageDirectory(pkg))
    return;
  for (const mapping of pkg.typesVersions)
    yield [mapping.pattern, versionedDeclarations(mapping, pkg.dir)] as const;
  yield ['*', versionedIndexDeclarations(pkg.typesVersions, pkg.dir)] as const;
  const declared = pkg.typings ?? pkg.nodeMain;
  if (declared?.includes('.d.')) {
    for (const { entry } of versionedDirectoryTargets(pkg, pkg.dir, declared))
      yield ['.', [entry]] as const;
  }
}

function* packageMappings(packages: NodeWorkspacePackages | null | undefined, legacy: boolean) {
  if (!packages) return;
  for (const imports of packages.packageImports?.values() ?? []) yield* imports;
  for (const pkg of packages.byName.values()) {
    if (pkg.typesVersions?.length) yield* versionedMappings(pkg, legacy);
    if (!pkg.declaresExports) continue;
    yield ['.', pkg.entries] as const;
    yield* pkg.subpathExports;
  }
}

// A file link can name a declaration directly even when a same-stem
// implementation lives beside its physical target. Probe the installed
// filenames before deciding whether to keep that target in the scan.
function* installedDeclarations(
  pkg: NodeWorkspacePackage,
  consumers: readonly (TsconfigScope | null)[],
) {
  for (const entry of pkg.installations?.values() ?? []) {
    if (entry.workspace === false || !entry.files.size) continue;
    const mapped = entry.workspace && pkg.declaresExports;
    for (const project of consumers) {
      if (mapped && usesPackageExports(project)) continue;
      const probe = resolveExtensionProbes(
        '',
        NODE_TYPE_EXTENSIONS,
        entry.files,
        project?.moduleSuffixes,
      );
      const target = probe && entry.files.get(probe)?.source;
      if (target && scriptExtension(target).startsWith('.d.')) yield target;
    }
  }
}

function* packageDeclarations(
  packages: NodeWorkspacePackages | null | undefined,
  suffixes: ReadonlySet<string>,
  legacy: boolean,
  projects: readonly TsconfigScope[],
) {
  const consumers = projects.length ? projects : [null];
  for (const pkg of packages?.byName.values() ?? [])
    if (pkg.installations) yield* installedDeclarations(pkg, consumers);
  for (const [pattern, entries] of packageMappings(packages, legacy)) {
    for (const entry of entries) {
      for (const file of packageFiles(entry)) {
        if (file.includes('.d.') || file.includes('*'))
          yield* declarationCandidates({ pattern, targets: [file] }, suffixes);
      }
    }
  }
}

/** Each star in a package target repeats the same captured text. */
function wildcardDeclaration(target: string) {
  const parts = target.split('*');
  const prefix = parts[0];
  const suffix = parts.at(-1) ?? '';
  const stars = parts.length - 1;
  const fixed = target.length - stars;
  return (file: string) => {
    if (file.length < fixed || !file.startsWith(prefix) || !file.endsWith(suffix)) return false;
    if (stars === 1) return true;
    const width = (file.length - fixed) / stars;
    if (!Number.isInteger(width)) return false;
    const stem = file.slice(prefix.length, prefix.length + width);
    return file === target.replaceAll('*', () => stem);
  };
}

/** Only a linked package can expose an unexported directory entry. A
 * workspace need not admit the nested package itself as a bare name. */
function directoryRoots(packages: NodeWorkspacePackages, legacy: boolean) {
  const roots = new Set<string>();
  for (const pkg of packages.byName.values())
    if ((legacy || !pkg.declaresExports) && exposesPackageDirectory(pkg)) roots.add(pkg.dir);
  return roots;
}

function linkedDeclaration(dir: string, file: string, roots: ReadonlySet<string>) {
  while (dir) {
    if (roots.has(dir) && file.startsWith(dir + '/')) return true;
    dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')));
  }
  return roots.has('');
}

function* directoryDeclarations(
  packages: NodeWorkspacePackages | null | undefined,
  legacy: boolean,
  suffixes: ReadonlySet<string>,
) {
  if (!packages?.byName.size) return;
  let roots: Set<string> | undefined;
  for (const entries of [packages.directoryTypings, packages.directoryMains]) {
    for (const [dir, file] of entries ?? []) {
      if (!file?.includes('.d.')) continue;
      // The compiler's script-only retry cannot select a declaration from main.
      if (entries === packages.directoryMains && packages.directoryTypings?.has(dir)) continue;
      roots ??= directoryRoots(packages, legacy);
      if (linkedDeclaration(dir, file, roots))
        yield* declarationCandidates({ pattern: '.', targets: [file] }, suffixes);
    }
  }
}

function declarationAliases(
  projects: readonly TsconfigScope[],
  packages?: NodeWorkspacePackages | null,
) {
  const targets = new Set<string>();
  const suffixes = new Set<string>();
  for (const project of projects) {
    for (const target of mappedDeclarationTargets(project)) targets.add(target);
    for (const suffix of project.moduleSuffixes?.length ? project.moduleSuffixes : [''])
      suffixes.add(suffix);
  }
  if (!projects.length) suffixes.add('');
  const legacy = projects.some((project) => !usesPackageExports(project));
  for (const target of packageDeclarations(packages, suffixes, legacy, projects))
    targets.add(target);
  for (const target of directoryDeclarations(packages, legacy, suffixes)) targets.add(target);
  if (!targets.size) return null;
  const patterns: Array<(file: string) => boolean> = [];
  for (const target of targets)
    if (target.includes('*')) patterns.push(wildcardDeclaration(target));
  return (file: string) => targets.has(file) || patterns.some((matches) => matches(file));
}

function companionRoots(
  omitted: Set<string>,
  files: ReadonlySet<string>,
  projects: readonly TsconfigScope[],
  mapped: ReturnType<typeof declarationAliases>,
) {
  for (const project of projects) {
    for (const file of project.files ?? []) omitted.delete(file);
  }
  if (!omitted.size) return;
  const selections = projectFileSelections(projects);
  for (const file of omitted) {
    if (mapped?.(file) || !selectProjectRoots(file, selections, files).next().done)
      omitted.delete(file);
  }
}

// An implementation can change the wildcard roots while an alias or another
// project keeps the declaration in the scan.
const watchedCompanions = new WeakMap<TsconfigIndex, readonly string[]>();

/** A retained declaration is a candidate for imports, not automatically a global root. */
export function hasRetainedCompanions(index?: TsconfigIndex | null) {
  return !!index && !!watchedCompanions.get(index)?.length;
}

export function companionInputFiles(index: TsconfigIndex | null) {
  const files = index?.configFiles ?? [];
  const siblings = index && watchedCompanions.get(index);
  return siblings?.length ? [...files, ...siblings] : files;
}

function collectCompanionInputs(
  indexes: readonly (TsconfigIndex | null)[],
  declarations: ReadonlyMap<string, readonly string[]>,
  omitted: ReadonlySet<string>,
) {
  const inputs: string[] = [];
  for (const [file, peers] of declarations) if (!omitted.has(file)) inputs.push(...peers);
  for (const index of indexes) if (index) watchedCompanions.set(index, inputs);
}

/** Reuse the scan snapshots. Unconfigured walks load only for surviving pairs. */
export async function ignoredCompanions(
  root: string,
  files: ReadonlySet<string>,
  loaded: readonly unknown[],
) {
  const configs = loaded as readonly ModuleConfig[];
  const indexes = configs.map((config) => config?.tsconfigs ?? null);
  const projects = indexes.length ? effectivePrograms(indexes[0]) : undefined;
  const mapped = projects ? declarationAliases(projects, configs[0]?.nodeWorkspacePackages) : null;
  const competing = projects && projects.length > 1;
  const watched = competing || mapped ? new Map<string, readonly string[]>() : undefined;
  const omitted = new Set<string>();
  for (const file of files) {
    const peers = companionImplementations(file);
    if (!peers) continue;
    if (hasImplementationSibling(peers, files)) omitted.add(file);
    if (competing || mapped?.(file)) watched?.set(file, peers);
  }

  if (omitted.size) {
    const programs = projects ?? effectivePrograms(await loadTsconfigIndex(root));
    const aliases = projects
      ? mapped
      : declarationAliases(
          programs,
          await loadNodeWorkspacePackages(root, { fresh: true, filePaths: [...files] }),
        );
    companionRoots(omitted, files, programs, aliases);
  }
  if (watched) collectCompanionInputs(indexes, watched, omitted);
  return omitted;
}
