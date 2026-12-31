import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readSync,
  readlinkSync,
  type BigIntStats,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import type { DeclaredSourceDirectory } from '../core/ingestion/language-provider.js';
import {
  getMaxFileSizeBytes,
  MAX_FILE_SIZE_UPPER_BOUND_BYTES,
} from '../core/ingestion/utils/max-file-size.js';

type IgnoreRule = (
  relativePath: string,
  isDirectory: boolean,
  defaultPath?: string,
  watchPresence?: (relativePath: string) => void,
) => boolean;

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
  const root = realpathSync.native(repoRoot);
  const file = path.join(root, relative);
  const parent = path.dirname(file);
  if (realpathSync.native(parent) !== parent) return undefined;
  const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!entry) return undefined;
  if (entry.isFile()) return { path: file, entry, target: file };
  if (!allowLink || !entry.isSymbolicLink()) return undefined;
  const target = path.resolve(parent, readlinkSync(file));
  const rel = path.relative(root, target).split(path.sep).join('/');
  if (!isRepoRelative(rel) || rel.split('/').some((part) => part.startsWith('.'))) return undefined;
  const targetDir = path.dirname(target);
  if (realpathSync.native(targetDir) !== targetDir || !watchableTarget(rel, ignored))
    return undefined;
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
  const target =
    source.target === source.path ? current : lstatSync(source.target, { bigint: true });
  return (
    target.isFile() &&
    sameFileState(opened, target) &&
    sameFileState(source.entry, current) &&
    realpathSync.native(path.dirname(source.path)) === path.dirname(source.path) &&
    realpathSync.native(source.path) === source.target
  );
}

/** Glob and watch callbacks are synchronous. Validate the opened target and
 * the declaration path before and after the bounded read. */
function readOwner(source: DeclarationSource, maxBytes: number): string | undefined {
  const fd = openSync(
    source.target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(maxBytes) || !sourceStillMatches(source, stat))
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
  /** A file can be selected directly and still compete in another declaration. */
  readonly competitors: Set<string>;
  /** True when the subtree contains a competing spelling of a declared file. */
  readonly directories: Map<string, boolean>;
}

/** Apply default ignores outside the one directory admitted by this rule.
 * User rules always see the original repository path. */
function defaultCandidatePath(directory: string, member: string): string {
  return path.posix.join(path.posix.dirname(directory), member);
}

function declaredPaths(
  directory: string,
  alternatives: readonly (readonly string[])[],
  defaultIgnores: (relativePath: string) => boolean,
  ignoredAncestor: (relativePath: string) => boolean,
): DeclaredPaths {
  const files = new Map<string, readonly string[]>();
  const competitors = new Set<string>();
  const directories = new Map<string, boolean>();
  for (const group of alternatives) {
    const candidates = group
      .filter((member) => !defaultIgnores(defaultCandidatePath(directory, member)))
      .map((member) => path.posix.join(directory, member))
      .filter((file) => file.startsWith(directory + '/'));
    // A hidden alternative can still make a visible declaration ambiguous.
    // Keep its presence observable without admitting its source.
    if (candidates.every(ignoredAncestor)) continue;
    for (const file of candidates) {
      if (candidates.length > 1) competitors.add(file);
      if (!ignoredAncestor(file) && files.get(file)?.length !== 1) files.set(file, candidates);
      for (
        let dir = path.posix.dirname(file);
        dir.length >= directory.length;
        dir = path.posix.dirname(dir)
      ) {
        directories.set(dir, candidates.length > 1 || directories.get(dir) === true);
      }
    }
  }
  return { files, directories, competitors };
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
      return realpathSync.native(file) === path.join(realpathSync.native(repoRoot), relative);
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
        realpathSync.native(file) !== path.join(realpathSync.native(repoRoot), relative))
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

/** Never enumerate through an ignored directory or a directory link. */
function* childNames(repoRoot: string, relative: string): Generator<string> {
  // Optional target directories are often absent. Avoid two realpath
  // calls and an exception on each miss. Check ancestors before opening.
  if (!lstatSync(path.join(repoRoot, relative), { throwIfNoEntry: false })?.isDirectory()) return;
  const root = realpathSync.native(repoRoot);
  const directory = path.join(root, relative);
  if (realpathSync.native(directory) !== directory) return;
  const entries = opendirSync(directory);
  try {
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
      if (entry.isDirectory()) yield entry.name + '/';
      else if (entry.isFile()) yield entry.name;
    }
  } finally {
    entries.closeSync();
  }
}

interface SourceRule {
  readonly rule: DeclaredSourceDirectory;
  readonly directory: string;
}

interface SourceEvidence {
  readonly paths: DeclaredPaths;
  readonly watched: Set<string>;
  readonly presence: ReadonlySet<string>;
  readonly admittedOwner: string | undefined;
}

function gatherDeclarations(
  repoRoot: string,
  { rule, directory }: SourceRule,
  ownerIgnored: IgnoreRule,
  defaultIgnores: (relativePath: string) => boolean,
  maxBytes: number,
  observe: (relativePath: string) => void,
): SourceEvidence {
  const watched = new Set<string>();
  const presence = new Set<string>();
  // These inputs can change admission, but must never admit a file. Track
  // the directories needed to reach them even when a marker already exists.
  const watchPresence = (relative: string) => {
    if (!isRepoRelative(relative)) return;
    observe(relative);
    presence.add(relative);
    for (let dir = path.posix.dirname(relative); dir !== '.'; dir = path.posix.dirname(dir)) {
      if (presence.has(dir + '/')) break;
      presence.add(dir + '/');
      observe(dir);
    }
  };
  let admittedOwner: string | undefined;
  // A path-based ignore can depend on a marker in the original directory.
  // Check each ancestor once per snapshot, exempting only the provider's directory.
  const ignoredDirectories = new Map<string, boolean>();
  const ignoredAncestor = (relative: string) => {
    for (let dir = path.posix.dirname(relative); dir !== '.'; dir = path.posix.dirname(dir)) {
      if (dir === directory) continue;
      let ignored = ignoredDirectories.get(dir);
      if (ignored === undefined) {
        ignored = ownerIgnored(dir, true, undefined, watchPresence);
        ignoredDirectories.set(dir, ignored);
      }
      if (ignored) return true;
    }
    return false;
  };
  const readSource = (relative: string) => {
    if (!isRepoRelative(relative)) return undefined;
    observe(relative);
    const owner = rule.directoryFor(relative) === directory;
    const inDirectory = relative.startsWith(directory + '/');
    const defaultPath = inDirectory
      ? defaultCandidatePath(directory, relative.slice(directory.length + 1))
      : relative;
    if (ownerIgnored(relative, false, defaultPath) || ignoredAncestor(relative)) return undefined;
    if (owner && inDirectory) watched.add(relative);
    try {
      const source = declarationSource(repoRoot, relative, owner, ownerIgnored, observe);
      if (!source) return undefined;
      const text = readOwner(source, maxBytes);
      if (owner && inDirectory && text !== undefined) admittedOwner = relative;
      return text;
    } catch {
      return undefined;
    }
  };
  // A probe and multiple declarations can check the same pair of paths.
  // Share only this snapshot's I/O. A later watch event gathers fresh evidence.
  const checked = new Map<string, boolean>();
  const exists = (relative: string, mode?: 'probe') => {
    if (!isRepoRelative(relative))
      throw new Error('Expected a repository-relative declaration path');
    observe(relative);
    if (mode !== 'probe' && rule.directoryFor(relative) === directory) watched.add(relative);
    const cached = checked.get(relative);
    if (cached !== undefined) return cached;
    const parent = path.posix.dirname(relative);
    const parentPath = path.join(repoRoot, parent);
    const entry = lstatSync(parentPath, { throwIfNoEntry: false });
    if (
      entry &&
      (!entry.isDirectory() ||
        realpathSync.native(parentPath) !== path.join(realpathSync.native(repoRoot), parent))
    ) {
      return true;
    }
    const present =
      lstatSync(path.join(repoRoot, relative), { throwIfNoEntry: false }) !== undefined;
    checked.set(relative, present);
    return present;
  };
  function* readDirectory(relative: string) {
    if (
      !isRepoRelative(relative) ||
      ownerIgnored(relative, true, undefined, watchPresence) ||
      ignoredAncestor(relative)
    )
      return;
    // A new entry can provide a declaration even when no file in this
    // directory existed in the previous snapshot.
    observe(relative);
    observe(relative + '/');
    try {
      for (const name of childNames(repoRoot, relative)) {
        if (
          name.endsWith('/') &&
          ownerIgnored(relative + '/' + name.slice(0, -1), true, undefined, watchPresence)
        )
          continue;
        yield name;
      }
    } catch {
      // An absent or unreadable directory contributes no new candidates.
    }
  }
  let alternatives: readonly (readonly string[])[] = [];
  try {
    alternatives = rule.fileCandidates({
      directory,
      readSource,
      readDirectory,
      exists,
      watchPresence,
    });
  } catch {
    // An unavailable parser or incomplete source does not establish membership.
    admittedOwner = undefined;
  }
  const paths = declaredPaths(directory, alternatives, defaultIgnores, ignoredAncestor);
  // The owner lives under the ignored directory, so ordinary scanning never
  // reaches it. User ignore rules already blocked the read above.
  if (admittedOwner !== undefined) {
    paths.files.set(admittedOwner, [admittedOwner]);
    if (!paths.directories.has(directory)) paths.directories.set(directory, false);
  }
  return { paths, watched, presence, admittedOwner };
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

/** An ignored child matters only if its presence can exclude another
 * candidate. A single explicitly selected file has no such competitor. */
function watchesCompetitor(
  { watched, paths }: SourceEvidence,
  relative: string,
  directory: string,
  isDirectory?: boolean,
): boolean {
  if (isDirectory !== true && (watched.has(relative) || paths.competitors.has(relative)))
    return true;
  if (isDirectory === false) return false;
  if (paths.directories.get(relative)) return true;
  return (
    relative === directory && [...watched].some((file) => path.posix.dirname(file) === relative)
  );
}

export function createDeclaredSourcePaths(
  repoRoot: string,
  rules: readonly DeclaredSourceDirectory[],
  ownerIgnored: IgnoreRule,
  defaultIgnores: (relativePath: string) => boolean,
  maxFileSizeBytes = getMaxFileSizeBytes(),
) {
  const maxBytes = Math.min(maxFileSizeBytes, MAX_FILE_SIZE_UPPER_BOUND_BYTES);
  const byName = new Map(rules.map((rule) => [rule.directoryName, rule]));
  const cache = new Map<
    string,
    { source: SourceRule; evidence: SourceEvidence; inputs: Set<string> }
  >();
  const dependents = new Map<string, Set<string>>();
  let hasDirectoryInputs = false;
  const gather = (source: SourceRule) => {
    const inputs = new Set<string>();
    const evidence = gatherDeclarations(
      repoRoot,
      source,
      ownerIgnored,
      defaultIgnores,
      maxBytes,
      (path) => {
        inputs.add(path);
        if (path.endsWith('/')) hasDirectoryInputs = true;
        let owners = dependents.get(path);
        if (!owners) {
          owners = new Set();
          dependents.set(path, owners);
        }
        owners.add(source.directory);
      },
    );
    // Discard obsolete edges when a declaration or its link target changes.
    for (const input of cache.get(source.directory)?.inputs ?? []) {
      if (inputs.has(input)) continue;
      const owners = dependents.get(input);
      owners?.delete(source.directory);
      if (owners?.size === 0) dependents.delete(input);
    }
    const entry = { source, evidence, inputs };
    cache.set(source.directory, entry);
    return entry;
  };
  const enclosing = (relative: string, watching = false) => {
    // This runs for every ignored output. Slice the original prefix only
    // at a matching component, without splitting and joining the full path.
    for (let start = 0; start < relative.length; ) {
      const slash = relative.indexOf('/', start);
      const end = slash === -1 ? relative.length : slash;
      const rule = byName.get(relative.slice(start, end));
      start = end + 1;
      if (!rule) continue;
      const directory = relative.slice(0, end);
      const cached = cache.get(directory);
      if (cached) return cached;
      if (rule.directoryFor(directory, watching) === directory && isRepoRelative(directory))
        return gather({ rule, directory });
    }
    return undefined;
  };
  return {
    /** Undefined leaves the ordinary default ignore decision in charge. */
    allows(relative: string, isDirectory: boolean, watching: boolean): boolean | undefined {
      const entry = enclosing(relative);
      if (!entry) return undefined;
      const { source, evidence } = entry;
      if (watching && watchesSource(evidence, relative, source.directory, isDirectory)) return true;
      if (!isDirectory && evidence.admittedOwner === relative)
        return admitsOwnerFile(repoRoot, relative, ownerIgnored, watching);
      return admitsCandidate(repoRoot, evidence.paths, relative, isDirectory, watching);
    },
    /** Chokidar can encounter an ignored competing file or its parent first.
     * Keep only the path to that file observable, pruning adjacent output. */
    watchesPresence(relative: string, isDirectory?: boolean): boolean {
      const entry = enclosing(relative, true);
      for (const owner of dependents.get(relative) ?? []) {
        const presence = cache.get(owner)?.evidence.presence;
        if (isDirectory !== true && presence?.has(relative)) return true;
        if (isDirectory !== false && presence?.has(relative + '/')) return true;
      }
      if (entry)
        return watchesCompetitor(entry.evidence, relative, entry.source.directory, isDirectory);
      // The competing owner may be a sibling of the ignored directory.
      if (isDirectory === true) return false;
      for (const rule of rules) {
        const directory = rule.directoryFor(relative);
        if (directory === undefined || !isRepoRelative(directory)) continue;
        const { evidence } = cache.get(directory) ?? gather({ rule, directory });
        if (evidence.watched.has(relative)) return true;
      }
      return false;
    },
    coverageChanged(relative: string): boolean {
      let changed = false;
      const exact = dependents.get(relative);
      if (!exact && !hasDirectoryInputs) return false;
      const affected = new Set(exact);
      for (
        let slash = hasDirectoryInputs ? relative.indexOf('/') : -1;
        slash >= 0;
        slash = relative.indexOf('/', slash + 1)
      ) {
        const owners = dependents.get(relative.slice(0, slash + 1));
        if (owners) for (const owner of owners) affected.add(owner);
      }
      for (const owner of affected) {
        const { source, evidence } = cache.get(owner)!;
        const next = gather(source).evidence;
        if (
          evidence.admittedOwner !== next.admittedOwner ||
          !sameCandidates(evidence.paths.files, next.paths.files) ||
          !sameMembers(evidence.paths.competitors, next.paths.competitors) ||
          !sameMembers(evidence.presence, next.presence) ||
          !sameMembers(evidence.watched, next.watched)
        )
          changed = true;
      }
      return changed;
    },
  };
}

/** Two explicit paths can become alternatives without changing either filename. */
function sameCandidates(a: DeclaredPaths['files'], b: DeclaredPaths['files']): boolean {
  if (a.size !== b.size) return false;
  for (const [file, group] of a) {
    const other = b.get(file);
    if (other?.length !== group.length || group.some((entry, i) => entry !== other[i]))
      return false;
  }
  return true;
}

function sameMembers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((key) => b.has(key));
}
