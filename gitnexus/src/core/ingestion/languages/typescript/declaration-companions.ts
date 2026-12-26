import path from 'node:path';
import { JS_TO_TS, scriptExtension } from './file-candidates.js';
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

/** An explicit paths substitution can select a declaration before its sibling.
 * Preserve it for import resolution without adding it to the project roots. */
export function* mappedDeclarationTargets(project: TsconfigScope) {
  const suffixes = project.moduleSuffixes?.length ? project.moduleSuffixes : [''];
  for (const mapping of project.paths) {
    for (const target of declarationTemplates(mapping)) {
      const extension = scriptExtension(target);
      if (!extension.startsWith('.d.')) continue;
      const stem = target.slice(0, -extension.length);
      for (const suffix of suffixes) yield stem + suffix + extension;
    }
  }
}

function declarationAliases(projects: readonly TsconfigScope[]) {
  const targets = new Set<string>();
  for (const project of projects)
    for (const target of mappedDeclarationTargets(project)) targets.add(target);
  if (!targets.size) return null;
  const patterns: [string, string][] = [];
  for (const target of targets) {
    const star = target.indexOf('*');
    if (star >= 0) patterns.push([target.slice(0, star), target.slice(star + 1)]);
  }
  return (file: string) =>
    targets.has(file) ||
    patterns.some(
      ([prefix, suffix]) =>
        file.length >= prefix.length + suffix.length &&
        file.startsWith(prefix) &&
        file.endsWith(suffix),
    );
}

function companionRoots(
  omitted: Set<string>,
  files: ReadonlySet<string>,
  projects: readonly TsconfigScope[],
  mapped = declarationAliases(projects),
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
  const mapped = projects && declarationAliases(projects);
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
    companionRoots(omitted, files, programs, mapped);
  }
  if (watched) collectCompanionInputs(indexes, watched, omitted);
  return omitted;
}
