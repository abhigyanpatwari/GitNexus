/**
 * C++ two-phase template lookup support.
 *
 * Inside a class template body, names from a dependent base class are NOT
 * found by ordinary unqualified lookup. The standard requires the
 * `this->name` or `Base<T>::name` forms to make the lookup dependent.
 * GitNexus's global free-call fallback otherwise binds such names to the
 * dependent base's members, producing CALLS edges the compiler would
 * reject.
 *
 * This module records — during `emitCppScopeCaptures` — which template
 * class declarations have which dependent base class names (per file).
 * `populateCppDependentBases` then resolves those names to class nodeIds
 * using a workspace-wide registry, building the per-class set the
 * `isCppDependentBaseMember` predicate consumes.
 *
 * Cross-file resolution: `Base<T>` may be declared in a different header
 * than `Derived<T>`. `populateCppDependentBases` therefore runs as a
 * workspace-wide pass (`populateWorkspaceReferences` hook) after every file
 * has had `populateOwners` applied, so all class defs are reachable.
 *
 * Search a relative path from the enclosing namespace outwards. A
 * global qualifier starts at the root. An unqualified base can also
 * use a unique simple name to accommodate imported declarations.
 *
 * NOTE: module-level state, single-process-single-repo use only.
 * `clearFileLocalNames()` clears this state alongside file-local linkage
 * (see `file-local-linkage.ts`).
 */

import type { ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findEnclosingClassDef } from '../../scope-resolution/scope/walkers.js';

/**
 * Capture-time record: for each template class declaration in a file,
 * the simple names of its dependent base classes and their syntactic
 * qualifiers (e.g., `detail` for `detail::Inner<T>`).
 *
 * Key: filePath
 * Value: Map<declaration key, Map<baseName, Set<qualifier>>>
 *   qualifier is '' when the base was unqualified.
 */
const dependentBasesByFile = new Map<string, Map<string, Map<string, Set<string>>>>();

/**
 * Class templates with pack-expanded bases (`struct Mix : Bases...`) have
 * an unknown set of base classes. Unqualified member lookup inside the class
 * cannot safely bind to class-owned methods outside the current class.
 */
const dependentPackBaseClassesByFile = new Map<string, Set<string>>();

/**
 * Post-`populateOwners` resolution: per-class-nodeId, the set of
 * dependent-base-class nodeIds. Built by `populateCppDependentBases`
 * from `dependentBasesByFile` + the workspace registry.
 */
const dependentBaseNodeIds = new Map<string, Set<string>>();

// Captures and definitions share the class specifier's start, even before
// the registry assigns node IDs. A simple name can repeat within one file.
export function cppDependentClassKey(line: number, column: number) {
  return line + ':' + column;
}

function dependentOwner(def: SymbolDefinition, simple: string) {
  const at = def.declarationRange;
  return at ? cppDependentClassKey(at.startLine, at.startCol) : simple;
}

/**
 * Record a dependent-base relationship discovered during scope-capture
 * emission. `className` identifies the declaring class in this file;
 * `baseName` is the simple name of the dependent base class.
 * `qualifier` is the syntactic namespace qualifier (e.g. `detail` for
 * `detail::Inner<T>`), or '' for unqualified bases.
 */
export function markCppDependentBase(
  filePath: string,
  className: string,
  baseName: string,
  qualifier = '',
): void {
  let perFile = dependentBasesByFile.get(filePath);
  if (perFile === undefined) {
    perFile = new Map();
    dependentBasesByFile.set(filePath, perFile);
  }
  let bases = perFile.get(className);
  if (bases === undefined) {
    bases = new Map();
    perFile.set(className, bases);
  }
  let quals = bases.get(baseName);
  if (quals === undefined) {
    quals = new Set();
    bases.set(baseName, quals);
  }
  quals.add(qualifier);
}

export function markCppDependentPackBase(filePath: string, className: string): void {
  let perFile = dependentPackBaseClassesByFile.get(filePath);
  if (perFile === undefined) {
    perFile = new Set();
    dependentPackBaseClassesByFile.set(filePath, perFile);
  }
  perFile.add(className);
}

/**
 * Plain-data, JSON-serializable snapshot of the per-file capture-time
 * two-phase-lookup state. Carried on `ParsedFile.captureSideChannel` across the
 * worker→main boundary (#1983). The resolved `dependentBaseNodeIds` index is
 * rebuilt by `populateCppDependentBases` (workspace pass) after all files have
 * their `populateOwners` applied, so only the two capture-time maps cross.
 *
 * Nested `Map`/`Set` are flattened to arrays here so the snapshot stays plain
 * JSON (avoids relying on the parsedfile-store's Map/Set replacer for nested
 * structures): `dependentBases` is `[className, [baseName, qualifiers[]][]][]`.
 */
export interface CppTwoPhaseSideChannel {
  readonly dependentBases: readonly [string, readonly [string, readonly string[]][]][];
  readonly dependentPackBaseClasses: readonly string[];
}

/** Snapshot this file's two-phase-lookup capture state for the side-channel. */
export function collectCppTwoPhaseSideChannel(filePath: string): CppTwoPhaseSideChannel {
  const perFile = dependentBasesByFile.get(filePath);
  const dependentBases: [string, [string, string[]][]][] = [];
  if (perFile !== undefined) {
    for (const [className, bases] of perFile) {
      const baseEntries: [string, string[]][] = [];
      for (const [baseName, quals] of bases) {
        baseEntries.push([baseName, [...quals]]);
      }
      dependentBases.push([className, baseEntries]);
    }
  }
  const pack = dependentPackBaseClassesByFile.get(filePath);
  return {
    dependentBases,
    dependentPackBaseClasses: pack === undefined ? [] : [...pack],
  };
}

/** Restore this file's two-phase-lookup capture state from the side-channel. */
export function applyCppTwoPhaseSideChannel(filePath: string, data: CppTwoPhaseSideChannel): void {
  for (const [className, baseEntries] of data.dependentBases) {
    for (const [baseName, quals] of baseEntries) {
      for (const qualifier of quals) {
        markCppDependentBase(filePath, className, baseName, qualifier);
      }
    }
  }
  for (const className of data.dependentPackBaseClasses) {
    markCppDependentPackBase(filePath, className);
  }
}

/** Clear two-phase-lookup state. Called from `clearFileLocalNames`. */
export function clearCppDependentBases(): void {
  dependentBasesByFile.clear();
  dependentPackBaseClassesByFile.clear();
  dependentBaseNodeIds.clear();
}

interface ClassEntry {
  readonly nodeId: string;
  readonly nsPrefix: string;
}

// Most names identify only one definition. Build the per-namespace
// index only on a collision. A null entry records a tie in one scope.
type ClassGroup = ClassEntry | Map<string, ClassEntry | null>;

function classAtPath(candidates: ClassGroup, path: string) {
  if (candidates instanceof Map) return candidates.get(path);
  return candidates.nsPrefix === path ? candidates : undefined;
}

function dependentBaseMatch(
  candidates: ClassGroup,
  owner: string,
  qualifier: string,
): ClassEntry | undefined {
  if (!qualifier && !(candidates instanceof Map)) return candidates;
  const absolute = qualifier.startsWith('::');
  const written = (absolute ? qualifier.slice(2) : qualifier).replaceAll('::', '.');
  // Try the complete path relative to each enclosing namespace. A
  // leading :: bypasses all of them, including namesakes in the class.
  let prefix = absolute ? '' : owner;
  for (;;) {
    const path = prefix && written ? prefix + '.' + written : prefix || written;
    const exact = classAtPath(candidates, path);
    if (exact !== undefined) return exact ?? undefined;
    if (!prefix) return;
    const dot = prefix.lastIndexOf('.');
    prefix = dot < 0 ? '' : prefix.slice(0, dot);
  }
}

function dependentClassEntry(def: SymbolDefinition) {
  if (def.type !== 'Class' && def.type !== 'Struct' && def.type !== 'Interface') return;
  // An injected X.X has the same ID as X and is not a child namespace.
  if (def.ownerId === def.nodeId) return;
  const qn = def.qualifiedName ?? '';
  const lastDot = qn.lastIndexOf('.');
  const simple = qn.slice(lastDot + 1);
  if (!simple) return;
  const nsPrefix = lastDot >= 0 ? qn.slice(0, lastDot) : (def.namespacePrefix ?? '');
  return { nodeId: def.nodeId, nsPrefix, simple };
}

function indexDependentClasses(parsedFiles: readonly ParsedFile[]) {
  const classesBySimpleName = new Map<string, ClassGroup>();
  const entryByNodeId = new Map<string, ClassEntry & { simple: string }>();
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) {
      const entry = dependentClassEntry(def);
      if (entry) entryByNodeId.set(entry.nodeId, entry);
    }
  }
  for (const entry of entryByNodeId.values()) {
    const other = classesBySimpleName.get(entry.simple);
    if (!other) {
      classesBySimpleName.set(entry.simple, entry);
      continue;
    }
    const group = other instanceof Map ? other : new Map([[other.nsPrefix, other]]);
    group.set(entry.nsPrefix, group.has(entry.nsPrefix) ? null : entry);
    classesBySimpleName.set(entry.simple, group);
  }
  return { classesBySimpleName, entryByNodeId };
}

function resolveDependentBases(
  owner: ClassEntry,
  recorded: ReadonlyMap<string, Set<string>> | undefined,
  classes: ReadonlyMap<string, ClassGroup>,
  bases: Set<string>,
) {
  if (!recorded) return;
  let qualified: Map<string, string> | undefined;
  for (const [baseName, qualifiers] of recorded) {
    const candidates = classes.get(baseName);
    if (!candidates) continue;
    for (const qualifier of qualifiers) {
      const match = dependentBaseMatch(candidates, owner.nsPrefix, qualifier);
      if (!match) continue;
      bases.add(match.nodeId);
      if (!qualifier || qualifier.startsWith('::') || !(candidates instanceof Map)) continue;
      qualified ??= new Map();
      qualified.set(
        qualifier + '::' + baseName,
        '::' + match.nsPrefix.replaceAll('.', '::') + '::' + baseName,
      );
    }
  }
  return qualified;
}

function dependentOwnerEntry(
  defs: readonly SymbolDefinition[],
  entries: ReadonlyMap<string, ClassEntry>,
) {
  for (const def of defs) {
    if (def.ownerId === def.nodeId) continue;
    const owner = entries.get(def.nodeId);
    if (owner) return owner;
  }
}

function bindDependentOwners(
  { filePath, scopes }: ParsedFile,
  { classesBySimpleName, entryByNodeId }: ReturnType<typeof indexDependentClasses>,
) {
  const perFile = dependentBasesByFile.get(filePath);
  const packs = dependentPackBaseClassesByFile.get(filePath);
  if (!perFile && !packs) return;
  let paths: Map<ScopeId, Map<string, string>> | undefined;
  for (const scope of scopes) {
    if (scope.kind !== 'Class') continue;
    const key = cppDependentClassKey(scope.range.startLine, scope.range.startCol);
    const recorded = perFile?.get(key);
    const pack = packs?.has(key);
    if (!recorded && !pack) continue;
    const owner = dependentOwnerEntry(scope.ownedDefs, entryByNodeId);
    if (!owner) continue;
    const bases = new Set<string>(pack ? ['*pack-expansion*'] : undefined);
    dependentBaseNodeIds.set(owner.nodeId, bases);
    const replacements = resolveDependentBases(owner, recorded, classesBySimpleName, bases);
    if (replacements) {
      paths ??= new Map();
      paths.set(scope.id, replacements);
    }
  }
  return paths;
}

/** Keep inheritance and two-phase lookup on the same declaration.
 * Replace only affected sites so cached extraction results stay reusable. */
export function populateCppDependentBases(parsedFiles: ParsedFile[]): void {
  if (dependentBasesByFile.size === 0 && dependentPackBaseClassesByFile.size === 0) return;

  const index = indexDependentClasses(parsedFiles);
  for (const [i, file] of parsedFiles.entries()) {
    const paths = bindDependentOwners(file, index);
    if (!paths) continue;
    const referenceSites = file.referenceSites.map((site) => {
      if (site.kind !== 'inherits' || !site.rawQualifiedName) return site;
      const rawQualifiedName = paths.get(site.inScope)?.get(site.rawQualifiedName);
      return rawQualifiedName ? { ...site, rawQualifiedName } : site;
    });
    parsedFiles[i] = { ...file, referenceSites };
  }
}

/** A qualified dependent base can have a structural EXTENDS edge even
 * when two-phase lookup could not disambiguate the captured qualifier. */
export function cppUnresolvedQualifiedBase(
  owner: SymbolDefinition,
  baseName: string,
  baseId: string,
): boolean {
  const name = getQualifiedSimpleName(owner.qualifiedName);
  if (!name || dependentBaseNodeIds.get(owner.nodeId)?.has(baseId)) return false;
  const qualifiers = dependentBasesByFile
    .get(owner.filePath)
    ?.get(dependentOwner(owner, name))
    ?.get(baseName);
  return !!qualifiers?.size && !qualifiers.has('');
}

/**
 * Two-phase lookup predicate: is the candidate def a member of a
 * dependent base of the caller's enclosing template class?
 *
 * Used as an additional reject-filter in `pickUniqueGlobalCallable` and
 * the receiver-bound member chain walk. ONLY apply for unqualified
 * call forms — `this->name` and `Base<T>::name` are dependent lookup
 * forms that the standard allows.
 *
 * Conservative bias: when the caller's enclosing class can't be
 * identified, return `false` (let normal resolution proceed). Over-
 * rejection is acceptable for the template case because the standard
 * itself requires `this->` or qualified forms for dependent base
 * access; missing edges here match the compiler's diagnostic shape.
 */
export function isCppDependentBaseMember(
  callerScopeId: ScopeId,
  candidateDef: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): boolean {
  const enclosing = findEnclosingClassDef(callerScopeId, scopes);
  if (enclosing === undefined) return false;
  const bases = dependentBaseNodeIds.get(enclosing.nodeId);
  if (bases === undefined) return false;
  if (bases.has('*pack-expansion*')) {
    if (candidateDef.ownerId !== undefined) return candidateDef.ownerId !== enclosing.nodeId;
    if (candidateDef.type !== 'Method' && candidateDef.type !== 'Constructor') return false;
    const ownerName = getQualifiedParentName(candidateDef.qualifiedName);
    const enclosingName = getQualifiedSimpleName(enclosing.qualifiedName);
    return ownerName !== undefined && ownerName !== enclosingName;
  }
  if (candidateDef.ownerId === undefined) return false;
  return bases.has(candidateDef.ownerId);
}

function getQualifiedParentName(qualifiedName: string | undefined): string | undefined {
  if (qualifiedName === undefined) return undefined;
  const lastDot = qualifiedName.lastIndexOf('.');
  if (lastDot < 0) return undefined;
  const parent = qualifiedName.slice(0, lastDot);
  return getQualifiedSimpleName(parent);
}

function getQualifiedSimpleName(qualifiedName: string | undefined): string | undefined {
  if (qualifiedName === undefined) return undefined;
  const lastDot = qualifiedName.lastIndexOf('.');
  return lastDot >= 0 ? qualifiedName.slice(lastDot + 1) : qualifiedName;
}
