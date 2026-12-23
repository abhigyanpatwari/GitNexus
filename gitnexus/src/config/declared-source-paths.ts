import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readlinkSync,
  type BigIntStats,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import type { DeclaredSourceDirectory } from '../core/ingestion/language-provider.js';
import { getMaxFileSizeBytes } from '../core/ingestion/utils/max-file-size.js';

type IgnoreRule = (relativePath: string, isDirectory: boolean) => boolean;

function isRepoRelative(relative: string): boolean {
  return (
    relative !== '' && !path.win32.isAbsolute(relative) && !relative.split(/[\\/]/).includes('..')
  );
}

interface DeclarationSource {
  readonly path: string;
  readonly entry: BigIntStats;
  readonly target: string;
}

function watchableTarget(relative: string, ignored: IgnoreRule): boolean {
  if (ignored(relative, false)) return false;
  for (let dir = path.posix.dirname(relative); dir !== '.'; dir = path.posix.dirname(dir)) {
    if (ignored(dir, true)) return false;
  }
  return true;
}

/** Follow a single owner-file link to an independently visible regular file.
 * Both paths are watched; neither path may traverse a directory symlink. */
function declarationSource(
  repoRoot: string,
  relative: string,
  allowLink: boolean,
  ignored: IgnoreRule,
  observe: (relativePath: string) => void,
): DeclarationSource | undefined {
  const root = realpathSync(repoRoot);
  const file = path.join(root, relative);
  const parent = path.dirname(file);
  if (realpathSync(parent) !== parent) return undefined;
  const entry = lstatSync(file, { bigint: true });
  if (entry.isFile()) return { path: file, entry, target: file };
  if (!allowLink || !entry.isSymbolicLink()) return undefined;
  const target = path.resolve(parent, readlinkSync(file));
  const rel = path.relative(root, target).split(path.sep).join('/');
  if (!isRepoRelative(rel) || rel.split('/').some((part) => part.startsWith('.'))) return undefined;
  const targetDir = path.dirname(target);
  if (realpathSync(targetDir) !== targetDir || !watchableTarget(rel, ignored)) return undefined;
  observe(rel);
  return { path: file, entry, target };
}

function sameFileState(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs
  );
}

function sourceStillMatches(source: DeclarationSource, opened: BigIntStats): boolean {
  const current = lstatSync(source.path, { bigint: true });
  const target = lstatSync(source.target, { bigint: true });
  return (
    target.isFile() &&
    sameFileState(opened, target) &&
    sameFileState(source.entry, current) &&
    realpathSync(path.dirname(source.path)) === path.dirname(source.path) &&
    realpathSync(source.path) === source.target
  );
}

/** Glob and watch callbacks are synchronous. Validate the opened target and
 * the declaration path before and after the bounded read. */
function readOwner(source: DeclarationSource): string | undefined {
  const fd = openSync(
    source.target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.size > BigInt(getMaxFileSizeBytes()) ||
      !sourceStillMatches(source, stat)
    )
      return undefined;
    const size = Number(stat.size);
    const bytes = Buffer.alloc(size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    return length === size && sourceStillMatches(source, stat)
      ? bytes.toString('utf8', 0, length)
      : undefined;
  } finally {
    closeSync(fd);
  }
}

interface DeclaredPaths {
  readonly files: Map<string, readonly string[]>;
  readonly directories: Set<string>;
}

/** True when `relative` is one of the files allowed to declare a normally ignored directory. */
export function isDeclaredOwnerPath(
  relative: string,
  rules: readonly DeclaredSourceDirectory[],
): boolean {
  const components = relative.split('/');
  for (const [index, name] of components.entries()) {
    const rule = rules.find((candidate) => candidate.directoryName === name);
    if (!rule) continue;
    const directory = components.slice(0, index + 1).join('/');
    const owner = rule.ownerFile(directory);
    if (owner === undefined) continue;
    if (ownerCandidates(rule, directory, owner).includes(relative)) return true;
  }
  return false;
}

function ownerCandidates(
  rule: DeclaredSourceDirectory,
  directory: string,
  owner: string,
): string[] {
  const owners = [owner];
  for (const alternate of rule.alternateOwnerFiles?.(directory) ?? []) {
    if (!isRepoRelative(alternate) || owners.includes(alternate)) continue;
    owners.push(alternate);
  }
  return owners;
}

function pathPresent(repoRoot: string, relative: string): boolean {
  try {
    return lstatSync(path.join(repoRoot, relative), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

function declaredPaths(
  directory: string,
  alternatives: readonly (readonly string[])[],
  defaultIgnores: (relativePath: string) => boolean,
): DeclaredPaths {
  const files = new Map<string, readonly string[]>();
  const directories = new Set<string>();
  for (const group of alternatives) {
    const candidates = group
      .filter((member) => !defaultIgnores(path.posix.join(path.posix.dirname(directory), member)))
      .map((member) => path.posix.join(directory, member))
      .filter((file) => file.startsWith(directory + '/'));
    for (const file of candidates) {
      files.set(file, candidates);
      for (
        let dir = path.posix.dirname(file);
        dir.length >= directory.length;
        dir = path.posix.dirname(dir)
      ) {
        directories.add(dir);
      }
    }
  }
  return { files, directories };
}

function admitsOwnerFile(
  repoRoot: string,
  relative: string,
  ownerIgnored: IgnoreRule,
  watching: boolean,
): boolean {
  try {
    const file = path.join(repoRoot, relative);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return watching;
    if (entry.isFile()) {
      return realpathSync(file) === path.join(realpathSync(repoRoot), relative);
    }
    if (!entry.isSymbolicLink()) return false;
    return declarationSource(repoRoot, relative, true, ownerIgnored, () => undefined) !== undefined;
  } catch {
    return false;
  }
}

function admitsCandidate(
  repoRoot: string,
  paths: DeclaredPaths,
  relative: string,
  directory: boolean,
  watching: boolean,
): boolean {
  const group = paths.files.get(relative);
  if (directory ? !paths.directories.has(relative) : group === undefined) return false;
  try {
    const file = path.join(repoRoot, relative);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (
      entry &&
      ((directory ? !entry.isDirectory() : !entry.isFile()) ||
        realpathSync(file) !== path.join(realpathSync(repoRoot), relative))
    )
      return false;
    // Watch both written alternatives. Moving between them changes which file
    // the next scan can select, and creating both makes the declaration ambiguous.
    if (directory || watching || !entry) return true;
    return !group!.some(
      (candidate) =>
        candidate !== relative &&
        lstatSync(path.join(repoRoot, candidate), { throwIfNoEntry: false }),
    );
  } catch {
    return false;
  }
}

interface SourceRule {
  readonly rule: DeclaredSourceDirectory;
  readonly directory: string;
  readonly owner: string;
  readonly owners: readonly string[];
}

interface SourceEvidence {
  readonly paths: DeclaredPaths;
  readonly watched: Set<string>;
  readonly admittedOwner: string | undefined;
}

function gatherDeclarations(
  repoRoot: string,
  { rule, directory, owners }: SourceRule,
  ownerIgnored: IgnoreRule,
  defaultIgnores: (relativePath: string) => boolean,
  observe: (relativePath: string) => void,
): SourceEvidence {
  const watched = new Set<string>();
  const ownerSet = new Set(owners);
  const readSource = (relative: string) => {
    if (!isRepoRelative(relative)) return undefined;
    observe(relative);
    if (ownerIgnored(relative, false)) return undefined;
    try {
      const source = declarationSource(
        repoRoot,
        relative,
        ownerSet.has(relative),
        ownerIgnored,
        observe,
      );
      return source === undefined ? undefined : readOwner(source);
    } catch {
      return undefined;
    }
  };
  const exists = (relative: string) => {
    if (!isRepoRelative(relative))
      throw new Error('Expected a repository-relative declaration path');
    observe(relative);
    watched.add(relative);
    const parent = path.posix.dirname(relative);
    const directory = path.join(repoRoot, parent);
    const entry = lstatSync(directory, { throwIfNoEntry: false });
    if (
      entry &&
      (!entry.isDirectory() ||
        realpathSync(directory) !== path.join(realpathSync(repoRoot), parent))
    ) {
      return true;
    }
    return lstatSync(path.join(repoRoot, relative), { throwIfNoEntry: false }) !== undefined;
  };
  for (const candidate of owners) {
    observe(candidate);
    watched.add(candidate);
  }
  const present = owners.filter((candidate) => pathPresent(repoRoot, candidate));
  const context = { directory, readSource, exists };
  let declared = false;
  try {
    declared = rule.directoryDeclared?.(context) === true;
  } catch {
    declared = false;
  }
  let alternatives: readonly (readonly string[])[] = [];
  let admittedOwner: string | undefined;
  const selected = present.length === 1 ? present[0] : undefined;
  if (selected !== undefined) {
    const source = readSource(selected);
    if (source !== undefined) {
      try {
        alternatives = rule.fileCandidates(source, context);
      } catch {
        // An unavailable parser or incomplete source does not establish membership.
      }
      if (declared && selected.startsWith(directory + '/')) admittedOwner = selected;
    }
  }
  const paths = declaredPaths(directory, alternatives, defaultIgnores);
  // The owner lives under the ignored directory, so ordinary scanning never
  // reaches it. User ignore rules already blocked the read above.
  if (admittedOwner !== undefined) {
    paths.files.set(admittedOwner, [admittedOwner]);
    paths.directories.add(directory);
  }
  return { paths, watched, admittedOwner };
}

function watchesSource(
  evidence: SourceEvidence,
  relative: string,
  directory: string,
  isDirectory: boolean,
): boolean {
  if (evidence.watched.size === 0) return false;
  return isDirectory ? relative === directory : evidence.watched.has(relative);
}

export function createDeclaredSourcePaths(
  repoRoot: string,
  rules: readonly DeclaredSourceDirectory[],
  ownerIgnored: IgnoreRule,
  defaultIgnores: (relativePath: string) => boolean,
) {
  const byName = new Map(rules.map((rule) => [rule.directoryName, rule]));
  const cache = new Map<string, { source: SourceRule; evidence: SourceEvidence }>();
  const dependents = new Map<string, Set<string>>();
  const gather = (source: SourceRule) => {
    const evidence = gatherDeclarations(repoRoot, source, ownerIgnored, defaultIgnores, (path) => {
      let owners = dependents.get(path);
      if (!owners) {
        owners = new Set();
        dependents.set(path, owners);
      }
      owners.add(source.owner);
    });
    cache.set(source.owner, { source, evidence });
    return evidence;
  };
  return {
    /** Undefined leaves the ordinary default ignore decision in charge. */
    allows(relative: string, isDirectory: boolean, watching: boolean): boolean | undefined {
      const components = relative.split('/');
      for (const [index, name] of components.entries()) {
        const rule = byName.get(name);
        if (!rule) continue;
        const directory = components.slice(0, index + 1).join('/');
        const owner = rule.ownerFile(directory);
        if (owner === undefined) continue;
        const owners = ownerCandidates(rule, directory, owner);
        const evidence = cache.get(owner)?.evidence ?? gather({ rule, directory, owner, owners });
        if (watching && watchesSource(evidence, relative, directory, isDirectory)) return true;
        if (!isDirectory && evidence.admittedOwner === relative) {
          return admitsOwnerFile(repoRoot, relative, ownerIgnored, watching);
        }
        return admitsCandidate(repoRoot, evidence.paths, relative, isDirectory, watching);
      }
      return undefined;
    },
    coverageChanged(relative: string): boolean {
      let changed = false;
      for (const owner of dependents.get(relative) ?? []) {
        const { source, evidence } = cache.get(owner)!;
        const next = gather(source);
        if (
          evidence.admittedOwner !== next.admittedOwner ||
          !sameMembers(evidence.paths.files, next.paths.files) ||
          !sameMembers(evidence.watched, next.watched)
        )
          changed = true;
      }
      return changed;
    },
  };
}

function sameMembers(
  a: ReadonlyMap<string, unknown> | ReadonlySet<string>,
  b: ReadonlyMap<string, unknown> | ReadonlySet<string>,
): boolean {
  return a.size === b.size && [...a.keys()].every((key) => b.has(key));
}
