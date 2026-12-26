import type { ParsedFile, Scope, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { perFileSet } from '../../utils/per-file-set.js';
import { enclosingNamespaces, isCppInlineNamespaceScope } from './inline-namespaces.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';

/**
 * Per-file set of symbol names with file-local linkage.
 * In C++ there are two sources of file-local linkage:
 *   1. `static` storage class (same as C)
 *   2. Anonymous namespace (`namespace { ... }`)
 *
 * Populated during `emitCppScopeCaptures` and consumed by
 * `expandCppWildcardNames` to exclude file-local symbols from
 * cross-file wildcard import visibility.
 *
 * NOTE: module-level state, single-process-single-repo use only.
 * Call `clearFileLocalNames()` at the start of each resolution pass.
 *
 * Key: filePath, Value: Set of file-local symbol names.
 */
const fileLocalNames = new Map<string, Set<string>>();

/**
 * Per-file set of `SymbolDefinition.nodeId`s that are NOT visible by
 * unqualified lookup from outside the file — class-owned methods/fields
 * and namespace-nested symbols. Populated by `populateCppNonGloballyVisible`
 * during the per-file `populateOwners` hook; consumed by
 * `isCppDefGloballyVisible` from both `expandCppWildcardNames` (wildcard
 * propagation) and the global free-call fallback's `isFileLocalDef` hook.
 *
 * Tracked per filePath rather than as a single global set so cross-file
 * lookup correctly compares the candidate's owning file's non-visible
 * set without leaking across pipeline invocations (the global free-call
 * fallback checks `def.filePath !== callerFilePath` and then asks "is
 * this def visible from outside its own file?" — that's exactly what
 * this set encodes).
 */
const nonGloballyVisibleNodeIds = new Map<string, Set<string>>();
// An inline namespace injects names into its parent, which can itself
// be a named namespace. Retain only scope IDs across the lookup pass.
const inlineBindingOwners = new Map<string, ScopeId>();

/**
 * Per-file set of source-range keys identifying `namespace { ... }` blocks.
 * Resolved to `ScopeId`s in `populateCppAnonymousNamespaceScopes` and
 * consumed via `isCppAnonymousNamespaceScope`.
 *
 * Anonymous namespaces have file-local linkage but, unlike `static`, their
 * members propagate to any TU that `#include`s the declaring file — each
 * including TU gets its own internal-linkage copy. So for wildcard import
 * expansion (`expandCppWildcardNames`) we treat anonymous-namespace owned
 * defs as if declared at the enclosing scope. Cross-file unqualified
 * lookup that does NOT go through `#include` is still blocked by the
 * `isFileLocal` mark recorded on the def's name.
 */
const anonymousNamespaceRangesByFile = new Map<string, Set<string>>();
const anonymousNamespaceScopeIds = new Set<ScopeId>();

interface RangeKeyShape {
  readonly startLine: number;
  readonly startCol: number;
  readonly endLine: number;
  readonly endCol: number;
}

function rangeKey(r: RangeKeyShape): string {
  return `${r.startLine}:${r.startCol}:${r.endLine}:${r.endCol}`;
}

/** Record a symbol name as file-local (static or anonymous namespace). */
export function markFileLocal(filePath: string, name: string): void {
  let names = fileLocalNames.get(filePath);
  if (names === undefined) {
    names = new Set<string>();
    fileLocalNames.set(filePath, names);
  }
  names.add(name);
}

/** Check whether a symbol name has file-local linkage in the given file. */
export function isFileLocal(filePath: string, name: string): boolean {
  return fileLocalNames.get(filePath)?.has(name) ?? false;
}

/** Capture-time: record an anonymous `namespace_definition` source range. */
export function markCppAnonymousNamespaceRange(filePath: string, range: RangeKeyShape): void {
  let set = anonymousNamespaceRangesByFile.get(filePath);
  if (set === undefined) {
    set = new Set();
    anonymousNamespaceRangesByFile.set(filePath, set);
  }
  set.add(rangeKey(range));
}

/** Predicate consumed by `populateCppNonGloballyVisible` and
 *  `expandCppWildcardNames` to exempt anonymous-namespace scopes from
 *  the cross-file unqualified-lookup exclusion that applies to ordinary
 *  named namespaces. */
export function isCppAnonymousNamespaceScope(scopeId: ScopeId): boolean {
  return anonymousNamespaceScopeIds.has(scopeId);
}

/**
 * Plain-data, JSON-serializable snapshot of the per-file capture-time
 * file-local-linkage state. Carried on `ParsedFile.captureSideChannel` across
 * the worker→main boundary (#1983). The derived sets (`nonGloballyVisibleNodeIds`,
 * `anonymousNamespaceScopeIds`) are recomputed by `populateCppNonGloballyVisible`
 * / `populateCppAnonymousNamespaceScopes` during `populateOwners`, so only the
 * two capture-time maps cross the boundary.
 */
export interface CppFileLocalSideChannel {
  /** File-local symbol names (static / anonymous-namespace) in this file. */
  readonly fileLocalNames: readonly string[];
  /** Anonymous-namespace source-range keys recorded for this file. */
  readonly anonymousNamespaceRanges: readonly string[];
}

/** Snapshot this file's file-local-linkage capture state for the side-channel. */
export function collectCppFileLocalSideChannel(filePath: string): CppFileLocalSideChannel {
  const names = fileLocalNames.get(filePath);
  const anon = anonymousNamespaceRangesByFile.get(filePath);
  return {
    fileLocalNames: names === undefined ? [] : [...names],
    anonymousNamespaceRanges: anon === undefined ? [] : [...anon],
  };
}

/** Restore this file's file-local-linkage capture state from the side-channel. */
export function applyCppFileLocalSideChannel(
  filePath: string,
  data: CppFileLocalSideChannel,
): void {
  for (const name of data.fileLocalNames) markFileLocal(filePath, name);
  if (data.anonymousNamespaceRanges.length > 0) {
    let set = anonymousNamespaceRangesByFile.get(filePath);
    if (set === undefined) {
      set = new Set();
      anonymousNamespaceRangesByFile.set(filePath, set);
    }
    for (const r of data.anonymousNamespaceRanges) set.add(r);
  }
}

/** Clear tracked file-local names (call at start of each resolution pass). */
export function clearFileLocalNames(): void {
  fileLocalNames.clear();
  nonGloballyVisibleNodeIds.clear();
  inlineBindingOwners.clear();
  anonymousNamespaceRangesByFile.clear();
  anonymousNamespaceScopeIds.clear();
}

/** Resolve recorded anonymous-namespace source ranges to `ScopeId`s.
 *  Must run inside `populateOwners` BEFORE `populateCppNonGloballyVisible`
 *  consults the resolved set. */
export function populateCppAnonymousNamespaceScopes(parsed: {
  readonly filePath: string;
  readonly scopes: readonly {
    readonly id: ScopeId;
    readonly kind: string;
    readonly range: RangeKeyShape;
  }[];
}): void {
  const ranges = anonymousNamespaceRangesByFile.get(parsed.filePath);
  if (ranges === undefined || ranges.size === 0) return;
  for (const scope of parsed.scopes) {
    if (scope.kind !== 'Namespace') continue;
    if (ranges.has(rangeKey(scope.range))) {
      anonymousNamespaceScopeIds.add(scope.id);
    }
  }
}

interface CppVisibilityScope {
  readonly id: ScopeId;
  readonly kind: string;
  readonly ownedDefs: readonly { readonly nodeId: string }[];
  readonly bindings?: ReadonlyMap<string, readonly { readonly def: { readonly nodeId: string } }[]>;
}

/** A function owns its own body. Its lexical binding determines the
 * namespace where its name is visible. Inline members also participate in
 * the enclosing namespace's lookup (C++ [namespace.def]). */
function recordBindingVisibility(scope: CppVisibilityScope, hidden: Set<string>): void {
  const inline = scope.kind === 'Namespace' && isCppInlineNamespaceScope(scope.id);
  if (!scope.bindings) {
    // Compatibility for manually constructed records without binding facts.
    if (!inline) for (const def of scope.ownedDefs) hidden.add(def.nodeId);
    return;
  }
  for (const refs of scope.bindings.values()) {
    for (const { def } of refs) {
      if (inline) inlineBindingOwners.set(def.nodeId, scope.id);
      else hidden.add(def.nodeId);
    }
  }
}

/**
 * Populate per-file "not globally visible" nodeIds by walking the parsed
 * file's scopes. Run as part of the `populateOwners` hook so every C++
 * scope is reflected before any cross-file resolution pass consults the
 * set.
 *
 * A def is "not globally visible" when its nearest lexical binding
 * scope is a `Namespace` or `Class` — those require qualification
 * (`ns::name`, `Class::method`) for cross-file unqualified lookup.
 * Module-scoped defs remain globally visible.
 */
export function populateCppNonGloballyVisible(parsed: {
  readonly filePath: string;
  readonly scopes: readonly CppVisibilityScope[];
}): void {
  let set = nonGloballyVisibleNodeIds.get(parsed.filePath);
  if (set === undefined) {
    set = new Set<string>();
    nonGloballyVisibleNodeIds.set(parsed.filePath, set);
  }
  for (const scope of parsed.scopes) {
    if (scope.kind !== 'Namespace' && scope.kind !== 'Class') continue;
    // Anonymous namespaces give internal linkage but their contents are
    // visible at the enclosing scope within the same TU and propagate to
    // any TU that `#include`s the declaring file. The `isFileLocal` mark
    // (recorded on the def's name in this file) still blocks cross-file
    // unqualified lookup that does not go through #include, so dropping
    // the structural visibility exclusion here is safe.
    if (scope.kind === 'Namespace' && anonymousNamespaceScopeIds.has(scope.id)) continue;
    recordBindingVisibility(scope, set);
  }
}

/**
 * Check whether a def is visible by unqualified lookup from outside its
 * own file. Returns `false` for class-owned and namespace-nested defs.
 *
 * Used by the global free-call fallback's `isFileLocalDef` hook (which
 * historically meant "static / anonymous-namespace" but semantically
 * stands for "logically invisible cross-file"). Including class methods
 * and namespace members under the same negative answer fixes the leak
 * where unqualified `save()` resolved to `User::save` through a shared
 * workspace registry walk.
 */
export function isCppDefGloballyVisible(filePath: string, nodeId: string): boolean {
  return nonGloballyVisibleNodeIds.get(filePath)?.has(nodeId) !== true;
}

export function cppCallableNamespace(def: SymbolDefinition, scopes: ScopeResolutionIndexes) {
  const owner = inlineBindingOwners.get(def.nodeId);
  return owner ? enclosingNamespaces(scopes, owner, 'transparent').join('.') : def.namespacePrefix;
}

/** A file-wide name index also contains namespace functions. A bare name
 * can find one in an enclosing (possibly reopened) namespace. Using
 * declarations and argument-dependent lookup have their own evidence. */
export function cppUnqualifiedFunctionVisible(
  def: SymbolDefinition,
  caller: ScopeId | undefined,
  scopes: ScopeResolutionIndexes | undefined,
): boolean {
  if (!caller || !scopes || def.type !== 'Function') return true;
  const owner = cppCallableNamespace(def, scopes);
  if (!owner) return true;
  // A header needs an actual include before the call, checked by
  // ordinary namespace lookup. A global name match cannot prove that.
  if (scopes.scopeTree.getScope(caller)?.filePath !== def.filePath) return false;
  const path = enclosingNamespaces(scopes, caller, 'callable').join('.');
  return path === owner || path.startsWith(owner + '.');
}

/**
 * Return the names visible through a C++ header include.
 *
 * ## Contract
 *
 * C++ unqualified name lookup only sees names at the importer's enclosing
 * scope. Class members and namespace-nested symbols are NOT visible by
 * unqualified lookup from a free function in an including TU — they must
 * be reached via `Class::method`, `ns::name`, or a working `using`
 * declaration. The filter below enforces that contract for header
 * propagation: only defs whose nearest enclosing scope is the header's
 * `Module` scope are emitted as wildcard-binding names.
 *
 * ## Why scope-aware and not predicate-on-qualifiedName
 *
 * A naive `def.qualifiedName.indexOf('.') === -1` check is unreliable
 * because `populateClassOwnedMembers`
 * (`gitnexus/src/core/ingestion/scope-resolution/scope/walkers.ts`)
 * only dot-qualifies `qualifiedName` for `Class` scopes. Namespace-nested
 * defs (`namespace ns { void foo(); }`) arrive in `localDefs` with
 * `qualifiedName === 'foo'` and `ownerId === undefined`, indistinguishable
 * from a top-level free function. `Scope.bindings` records lexical ownership;
 * a function's own body scope structurally owns its definition. Prefer the
 * binding owner and retain ownedDefs for older records without binding facts.
 *
 * ## `localDefs` consumer survey (recorded for future maintainers)
 *
 * Other consumers of `ParsedFile.localDefs` were audited at the time
 * this filter was introduced (see PR #1520 / plan
 * `docs/plans/2026-05-12-002-fix-cpp-resolver-followups-plan.md`):
 *
 *   - `finalize-orchestrator.ts:113,163` — flattens defs into a workspace
 *     registry keyed by `ownerId` + `qualifiedName`; class-owned and
 *     namespace-owned symbols are registered under their owner, not as
 *     unqualified names. Not a leak surface.
 *   - `csharp/namespace-siblings.ts:307`, `go/expand-wildcards.ts:86`,
 *     `php/scope-resolver.ts:141,151`, `c/static-linkage.ts:51` — other
 *     languages' own wildcard / sibling expansions. Each owns its own
 *     visibility contract.
 *   - `receiver-bound-calls.ts:99`, `reconcile-ownership.ts:66,119`,
 *     `mro.ts:61` — keyed by `ownerId` for member lookup, never used
 *     as unqualified bindings.
 *   - `go/interface-impls.ts:40,53`, `go/package-siblings.ts:41` — Go-
 *     specific, sibling-package scoped.
 *
 * No other consumer treats `localDefs` as a flat unqualified-binding
 * set the way this function did before the fix. If a future consumer
 * does, mirror this filter or harden registration so class/namespace
 * members never enter `localDefs` unqualified.
 */
/**
 * Per-pass memo: `moduleScope` → owning `ParsedFile`, keyed on the
 * `parsedFiles` array identity. The shared finalize Phase-4 loop calls
 * `expandsWildcardTo` (→ this) ONCE PER RESOLVED `#include` edge with the same
 * `parsedFiles` reference; the old `parsedFiles.find(...)` was therefore O(F)
 * per edge → O(R·F) overall (at kernel scale the ~25–30k `.h` headers are
 * classified C++, so this fires hard — the C twin in `c/static-linkage.ts`).
 * Building the lookup once collapses it to O(R+F). `perFileSet` keys on the
 * array identity so it is reclaimed with the pass (no cross-pass staleness;
 * mirrors {@link clearFileLocalNames}).
 */
const moduleScopeIndex = perFileSet(
  (parsedFiles: readonly ParsedFile[]): Map<ScopeId, ParsedFile> => {
    const index = new Map<ScopeId, ParsedFile>();
    // First-wins to preserve `Array.find` semantics (returns the first match).
    for (const p of parsedFiles) {
      if (!index.has(p.moduleScope)) index.set(p.moduleScope, p);
    }
    return index;
  },
);

export function expandCppWildcardNames(
  targetModuleScope: ScopeId,
  parsedFiles: readonly ParsedFile[],
): readonly string[] {
  const target = moduleScopeIndex(parsedFiles).get(targetModuleScope);
  if (target === undefined) return [];

  // Build nodeId → owning Scope, retaining structural facts as a fallback
  // before lexical binding ownership refines the definition's visibility.
  const ownerScopeByNodeId = new Map<string, Scope>();
  for (const scope of target.scopes) {
    for (const ownedDef of scope.ownedDefs) {
      ownerScopeByNodeId.set(ownedDef.nodeId, scope);
    }
  }
  // Prefer lexical ownership over a definition's own body scope. A function
  // inside a namespace has an owning Function scope and a Namespace binding.
  for (const scope of target.scopes) {
    for (const bindings of scope.bindings?.values() ?? []) {
      for (const binding of bindings) ownerScopeByNodeId.set(binding.def.nodeId, scope);
    }
  }

  const seen = new Set<string>();
  const names: string[] = [];
  for (const def of target.localDefs) {
    // Defense-in-depth: class methods carry a non-undefined ownerId after
    // `populateClassOwnedMembers` runs. Skip them outright.
    if (def.ownerId !== undefined) continue;

    // Structural visibility check: exclude defs whose owning scope is a
    // Namespace or Class — these require qualification (`ns::name`,
    // `Class::method`) and are NOT reachable by unqualified lookup in an
    // including TU. When the owning scope is unknown we default to
    // include (preserves prior behavior for any def whose structural
    // ownership wasn't recorded in `Scope.ownedDefs`).
    //
    // Anonymous namespaces are exempt: their members propagate to the
    // enclosing scope of any TU that #includes the declaring file (each
    // including TU gets its own internal-linkage copy per ISO C++).
    const ownerScope = ownerScopeByNodeId.get(def.nodeId);
    const ownerIsAnonymousNamespace =
      ownerScope !== undefined &&
      ownerScope.kind === 'Namespace' &&
      anonymousNamespaceScopeIds.has(ownerScope.id);
    if (
      ownerScope !== undefined &&
      !ownerIsAnonymousNamespace &&
      (ownerScope.kind === 'Namespace' || ownerScope.kind === 'Class')
    ) {
      continue;
    }

    const name = simpleName(def);
    if (name === '') continue;
    // Same exemption for the `isFileLocal` mark — anonymous-namespace
    // names are recorded as file-local to suppress the global free-call
    // fallback's cross-file leak, but they MUST still propagate through
    // wildcard import expansion to including TUs.
    if (!ownerIsAnonymousNamespace && isFileLocal(target.filePath, name)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function simpleName(def: SymbolDefinition): string {
  return def.qualifiedName?.split('.').pop() ?? def.qualifiedName ?? '';
}
