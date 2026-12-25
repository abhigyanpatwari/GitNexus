import path from 'node:path';
import {
  loadTsconfigIndex,
  selectionOf,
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
  const peers = companionImplementations(filePath);
  let dir = filePath;
  do {
    dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')));
    for (const project of selections.get(dir) ?? []) {
      const selected = selectionOf(project);
      if (selected(filePath) && !hasImplementationSibling(peers, files, selected)) yield project;
    }
  } while (dir);
}

function companionRoots(
  omitted: Set<string>,
  files: ReadonlySet<string>,
  projects: readonly TsconfigScope[],
) {
  for (const project of projects) {
    for (const file of project.files ?? []) omitted.delete(file);
  }
  if (!omitted.size) return;
  const selections = projectFileSelections(projects);
  for (const file of omitted) {
    if (!selectProjectRoots(file, selections, files).next().done) omitted.delete(file);
  }
}

// In competing projects an added or removed implementation can change one
// program's roots while another program keeps the declaration in the scan.
const watchedCompanions = new WeakMap<TsconfigIndex, readonly string[]>();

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
  const indexes = loaded.map(
    (config) => (config as { tsconfigs: TsconfigIndex | null })?.tsconfigs,
  );
  const projects = indexes.length ? effectivePrograms(indexes[0]) : undefined;
  const watched =
    projects && projects.length > 1 ? new Map<string, readonly string[]>() : undefined;
  const omitted = new Set<string>();
  for (const file of files) {
    const peers = companionImplementations(file);
    if (!peers) continue;
    if (hasImplementationSibling(peers, files)) omitted.add(file);
    watched?.set(file, peers);
  }

  if (omitted.size)
    companionRoots(omitted, files, projects ?? effectivePrograms(await loadTsconfigIndex(root)));
  if (watched) collectCompanionInputs(indexes, watched, omitted);
  return omitted;
}
