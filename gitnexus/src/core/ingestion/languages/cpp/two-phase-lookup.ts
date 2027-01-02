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
import { cppPathWithoutArguments } from './template-parameters.js';
import type { populateCppIncludedUsingClaims } from './using-bindings.js';

type BaseImports = ReturnType<typeof populateCppIncludedUsingClaims> | undefined;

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
  readonly file: string;
  readonly nsPrefix: string;
  readonly lookupScope?: ScopeId;
  readonly imported?: true;
}

// Most names identify only one definition. Build the per-namespace
// index only on a collision. A second collision on the same path needs
// file identities: only a tie within the translation unit is ambiguous.
type ByFile = Map<string, ClassEntry | null>;
type ClassGroup = ClassEntry | Map<string, ClassEntry | ByFile>;

function classAtPath(candidates: ClassGroup, path: string | null, visible?: ReadonlySet<string>) {
  if (path === null) return;
  if (!(candidates instanceof Map)) return candidates.nsPrefix === path ? candidates : undefined;
  const group = candidates.get(path);
  if (!group || !visible) return group instanceof Map ? null : group;
  if (!(group instanceof Map)) return visible.has(group.file) ? group : undefined;
  return uniqueVisibleClass(group, visible);
}

function uniqueVisibleClass(group: ByFile, visible: ReadonlySet<string>) {
  let match: ClassEntry | undefined;
  for (const file of group.size < visible.size ? group.keys() : visible) {
    if (!visible.has(file)) continue;
    const entry = group.get(file);
    if (entry === undefined) continue;
    if (!entry || match) return null;
    match = entry;
  }
  return match;
}

function importedClass(selected: ClassEntry | null | undefined, direct?: ClassEntry | null) {
  if (!selected || (direct !== undefined && direct !== selected)) return;
  return { ...selected, imported: true as const };
}

function relativePath(prefix: string, written: string) {
  if (!written) return prefix;
  return prefix ? prefix + '.' + written : written;
}

function dependentBaseMatch(
  candidates: ClassGroup,
  owner: string,
  qualifier: string,
  visible?: ReadonlySet<string>,
  importedAt?: (path: string) => string | null | undefined,
): ClassEntry | undefined {
  // Check visibility before either the qualified search or the unqualified fast path.
  const singleton = !(candidates instanceof Map);
  if (singleton && visible && !visible.has(candidates.file)) return;
  const single = !qualifier && singleton ? candidates : undefined;
  if (single && !importedAt) return single;
  const written = qualifier.replace(/^::/, '').replaceAll('::', '.');
  const findImport = qualifier ? undefined : importedAt;
  // Try the complete path relative to each enclosing namespace. A
  // leading :: bypasses all of them, including namesakes in the class.
  let prefix = qualifier.startsWith('::') ? '' : owner;
  for (;;) {
    const path = relativePath(prefix, written);
    const exact = classAtPath(candidates, path, visible);
    const imported = findImport?.(path);
    if (imported !== undefined)
      return importedClass(classAtPath(candidates, imported, visible), exact);
    if (exact !== undefined) return exact ?? undefined;
    if (!prefix) break;
    // substring clamps a missing separator to zero (the global namespace).
    prefix = prefix.substring(0, prefix.lastIndexOf('.'));
  }
  return single;
}

function dependentClassEntry(def: SymbolDefinition, parent: ScopeId | null) {
  if (def.type !== 'Class' && def.type !== 'Struct' && def.type !== 'Interface') return;
  // An injected X.X has the same ID as X and is not a child namespace.
  if (def.ownerId === def.nodeId) return;
  const qn = def.qualifiedName ?? '';
  const lastDot = qn.lastIndexOf('.');
  const simple = qn.slice(lastDot + 1);
  if (!simple) return;
  // populateOwners keeps the namespace separate from the enclosing class
  // path. NS::A::Inner has qualifiedName A.Inner and namespacePrefix NS.
  const enclosing = lastDot >= 0 ? qn.slice(0, lastDot) : '';
  const ns = def.namespacePrefix ?? '';
  const nsPrefix = ns && enclosing ? ns + '.' + enclosing : ns || enclosing;
  const lookupScope = ns && parent ? parent : undefined;
  return {
    nodeId: def.nodeId,
    file: def.filePath,
    nsPrefix,
    simple,
    path: relativePath(nsPrefix, simple),
    lookupScope,
    specialized: !!def.templateArguments,
    forward: !!def.isForwardDeclaration,
  };
}

function classEntriesById(parsedFiles: readonly ParsedFile[]) {
  const entryByNodeId = new Map<string, NonNullable<ReturnType<typeof dependentClassEntry>>>();
  for (const parsed of parsedFiles) {
    for (const scope of parsed.scopes) {
      if (scope.kind !== 'Class') continue;
      for (const def of scope.ownedDefs) {
        const entry = dependentClassEntry(def, scope.parent);
        if (entry) entryByNodeId.set(entry.nodeId, entry);
      }
    }
  }
  return entryByNodeId;
}

function addClassAtPath(prior: ClassEntry | ByFile | undefined, entry: ClassEntry) {
  if (!prior) return entry;
  const files: ByFile = prior instanceof Map ? prior : new Map([[prior.file, prior]]);
  files.set(entry.file, files.has(entry.file) ? null : entry);
  return files;
}

function indexDependentClasses(parsedFiles: readonly ParsedFile[], imports: BaseImports) {
  const classesBySimpleName = new Map<string, ClassGroup>();
  const entryByNodeId = classEntriesById(parsedFiles);
  const defined = new Set<string>();
  for (const { path, specialized, forward } of entryByNodeId.values())
    if (!specialized && !forward) defined.add(path);
  for (const entry of entryByNodeId.values()) {
    // A specialization can have its own dependent bases. Keep it as an
    // owner, but only the primary participates in lookup of the template name.
    if (entry.specialized || (entry.forward && defined.has(entry.path))) continue;
    const other = classesBySimpleName.get(entry.simple);
    if (!other) {
      classesBySimpleName.set(entry.simple, entry);
      continue;
    }
    const group =
      other instanceof Map
        ? other
        : new Map<string, ClassEntry | ByFile>([[other.nsPrefix, other]]);
    group.set(entry.nsPrefix, addClassAtPath(group.get(entry.nsPrefix), entry));
    classesBySimpleName.set(entry.simple, group);
  }
  return { classesBySimpleName, entryByNodeId, imports };
}

function baseReferenceKey(name: string, qualifier: string, group: ClassGroup, entry: ClassEntry) {
  if (entry.imported) return name;
  if (qualifier && qualifier !== '::' && group instanceof Map) return qualifier + '::' + name;
}

function resolveDependentBases(
  owner: ClassEntry,
  recorded: ReadonlyMap<string, Set<string>> | undefined,
  classes: ReadonlyMap<string, ClassGroup>,
  bases: Set<string>,
  visibleAt: () => ReadonlySet<string> | undefined,
  importedAt?: (path: string, name: string) => string | null | undefined,
) {
  if (!recorded) return;
  let qualified: Map<string, ClassEntry> | undefined;
  let visible: ReadonlySet<string> | undefined;
  for (const [baseName, qualifiers] of recorded) {
    const candidates = classes.get(baseName);
    if (!candidates) continue;
    // A unique workspace name still needs a declaration in this translation
    // unit. Keep a local singleton off the include-closure path.
    if (candidates instanceof Map || candidates.file !== owner.file) visible ??= visibleAt();
    for (const qualifier of qualifiers) {
      const match = dependentBaseMatch(
        candidates,
        owner.nsPrefix,
        qualifier,
        visible,
        importedAt && ((path) => importedAt(path, baseName)),
      );
      if (!match) continue;
      bases.add(match.nodeId);
      const key = baseReferenceKey(baseName, qualifier, candidates, match);
      if (!key) continue;
      qualified ??= new Map();
      qualified.set(key, match);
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
  { classesBySimpleName, entryByNodeId, imports }: ReturnType<typeof indexDependentClasses>,
) {
  const perFile = dependentBasesByFile.get(filePath);
  const packs = dependentPackBaseClassesByFile.get(filePath);
  if (!perFile && !packs) return;
  let paths: Map<ScopeId, Map<string, ClassEntry>> | undefined;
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
    const importedAt = imports?.importedAt;
    const replacements = resolveDependentBases(
      owner,
      recorded,
      classesBySimpleName,
      bases,
      () => imports?.visibleAt(filePath, scope.range),
      importedAt && ((path, name) => importedAt(filePath, path, name, scope.range)),
    );
    if (replacements) {
      paths ??= new Map();
      paths.set(scope.id, replacements);
    }
  }
  return paths;
}

/** Keep inheritance and two-phase lookup on the same declaration.
 * Replace only affected sites so cached extraction results stay reusable. */
export function populateCppDependentBases(parsedFiles: ParsedFile[], imports?: BaseImports): void {
  if (dependentBasesByFile.size === 0 && dependentPackBaseClassesByFile.size === 0) return;

  const index = indexDependentClasses(parsedFiles, imports);
  for (const [i, file] of parsedFiles.entries()) {
    const paths = bindDependentOwners(file, index);
    if (!paths) continue;
    const referenceSites = file.referenceSites.map((site) => {
      if (site.kind !== 'inherits') return site;
      const spelling = site.rawQualifiedName ?? site.name;
      const written = cppPathWithoutArguments(spelling);
      const match = paths.get(site.inScope)?.get(written);
      if (!match) return site;
      // Bind an imported or nested base in its declaration scope. Preserve
      // the derived class as the structural owner of the EXTENDS edge.
      const path = '::' + match.nsPrefix.replaceAll('.', '::') + '::' + site.name;
      // The arguments of Outer<int>::Base select a specialization of Outer.
      const outer = written.startsWith('::') ? '' : path.slice(0, -written.length);
      const isSuffix = outer + written === path && /^$|::$/.test(outer);
      const rawQualifiedName = isSuffix ? outer + spelling : path;
      return { ...site, rawQualifiedName, lookupScope: match.lookupScope ?? site.lookupScope };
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
