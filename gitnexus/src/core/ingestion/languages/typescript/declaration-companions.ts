import path from 'node:path';
import { JS_TO_TS, scriptExtension } from './file-candidates.js';
import type { ModuleConfig } from './module-exports.js';
import { usesPackageExports } from './module-resolution.js';
import {
  loadNodeWorkspacePackages,
  type NodeWorkspacePackage,
  type NodeWorkspacePackages,
} from './workspace-packages.js';
import {
  loadTsconfigIndex,
  selectionOf,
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
  selected?: (file: string) => boolean,
) {
  return paths?.some((file) => inventory.has(file) && (!selected || selected(file)));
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

/** A higher-priority implementation suppresses only wildcard roots in its own project. */
export function* selectProjectRoots(
  filePath: string,
  selections: ProjectSelections,
  files: { has(path: string): boolean },
) {
  // TypeScript 7 includes .d.cts beside .cts in wildcard projects. The
  // same selection suppresses .d.mts and .d.ts beside their implementations.
  const peers = filePath.endsWith('.d.cts') ? undefined : companionImplementations(filePath);
  let dir = filePath;
  do {
    dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')));
    for (const project of selections.get(dir) ?? []) {
      const selected = selectionOf(project);
      if (selected(filePath) && !hasImplementationSibling(peers, files, selected)) yield project;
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

function* packageMappings(packages?: NodeWorkspacePackages | null) {
  if (!packages) return;
  for (const imports of packages.packageImports?.values() ?? []) yield* imports;
  for (const pkg of packages.byName.values()) {
    if (!pkg.declaresExports) continue;
    yield ['.', pkg.entries] as const;
    yield* pkg.subpathExports;
  }
}

function* packageDeclarations(
  packages: NodeWorkspacePackages | null | undefined,
  suffixes: ReadonlySet<string>,
) {
  for (const [pattern, entries] of packageMappings(packages)) {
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
function directoryRoots(packages: NodeWorkspacePackages, projects: readonly TsconfigScope[]) {
  const legacy = projects.some((project) => !usesPackageExports(project));
  const roots = new Set<string>();
  for (const pkg of packages.byName.values())
    if ((pkg.dir || pkg.linkedRoot) && (legacy || !pkg.declaresExports)) roots.add(pkg.dir);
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
  projects: readonly TsconfigScope[],
  suffixes: ReadonlySet<string>,
) {
  if (!packages?.byName.size) return;
  let roots: Set<string> | undefined;
  for (const entries of [packages.directoryTypings, packages.directoryMains]) {
    for (const [dir, file] of entries ?? []) {
      if (!file?.includes('.d.')) continue;
      // The compiler's script-only retry cannot select a declaration from main.
      if (entries === packages.directoryMains && packages.directoryTypings?.has(dir)) continue;
      roots ??= directoryRoots(packages, projects);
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
  for (const target of packageDeclarations(packages, suffixes)) targets.add(target);
  for (const target of directoryDeclarations(packages, projects, suffixes)) targets.add(target);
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
