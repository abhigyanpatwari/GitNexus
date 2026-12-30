/**
 * C++ inline namespace support (U5 of plan 2026-05-13-001).
 *
 * `inline namespace v1 { void foo(); }` has two ISO C++ semantics that
 * GitNexus must model:
 *
 *   1. **Transitive unqualified visibility.** Names declared in an inline
 *      namespace are reachable by unqualified lookup from the enclosing
 *      namespace's scope, as if they were declared directly there.
 *      `populateCppNonGloballyVisible` (file-local-linkage.ts) treats
 *      inline-namespace members as globally visible for cross-file
 *      unqualified lookup.
 *
 *   2. **Transitive qualified visibility.** `outer::foo()` resolves to
 *      `outer::v1::foo()` when `v1` is inline. The qualified-namespace
 *      receiver resolver (`resolveCppQualifiedNamespaceMember`) walks
 *      inline-namespace children transitively when collecting candidates —
 *      once per pipeline run, into {@link QualifiedNsMemberIndex} (#2788).
 *
 * State lifecycle: capture-time `markCppInlineNamespaceRange` records each
 * inline namespace's source range; `populateCppInlineNamespaceScopes`
 * resolves ranges to `ScopeId`s during `populateOwners`. Cleared via
 * `clearCppInlineNamespaces`, called from
 * `cppScopeResolver.loadResolutionConfig` at the start of every pass.
 *
 * STL idiom this enables: `std::__1::vector` (libc++) and `std::__cxx11`
 * (libstdc++) are inline namespaces of `std`. With this support,
 * `std::vector` qualified calls resolve to the inline-namespace
 * declaration transparently.
 */

import type {
  Callsite,
  ParsedFile,
  ReferenceSite,
  Scope,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import { isCppNamespaceQualifierShadowed } from './qualified-name-claims.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  narrowOverloadCandidatesOrUnknown,
  type OverloadNarrowingHookCtx,
} from '../../scope-resolution/passes/overload-narrowing.js';
import { isOverloadableCallable } from '../../utils/callable-labels.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import { isSemanticModelValidatorEnabled } from '../../utils/env.js';
import { CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES, cppConversionRank } from './conversion-rank.js';
import { preferCppConstraint } from './constraint-order.js';
import { cppConstraintCompatibility } from './constraint-filter.js';
import type { cppTypeNameAt } from './member-lookup.js';
import { callableRedeclarationSignature, collapseCppRedeclarations } from './callable-bindings.js';
import { cppArityCompatibility } from './arity.js';
import type { cppFactoryTypeArgument } from './ctad.js';
import {
  CPP_FUNDAMENTAL_POINTEE,
  CPP_VALUE_ARGUMENT_PREFIX,
  normalizeCppTypeName,
  cppStandardFactory,
} from './interpret.js';
import { cppHeaderVisibleBefore, cppIncludeClosure } from './include-closure.js';
import type { cppNamespaceAliasCall, cppSameFactoryArgument } from './type-aliases.js';

interface RangeKey {
  readonly startLine: number;
  readonly startCol: number;
  readonly endLine: number;
  readonly endCol: number;
}

const inlineNamespaceRangesByFile = new Map<string, Set<string>>();
const inlineNamespaceScopeIds = new Set<ScopeId>();
/** Bumped by every writer of {@link inlineNamespaceScopeIds}. The qualified-ns
 *  index is a function of both `parsedFiles` and that Set; its WeakMap key sees
 *  only the first, so the memo stamps this epoch and a missed
 *  {@link clearCppInlineNamespaces} degrades to a rebuild, not a stale answer. */
let inlineNamespaceEpoch = 0;

function rangeKey(r: RangeKey): string {
  return `${r.startLine}:${r.startCol}:${r.endLine}:${r.endCol}`;
}

/** Capture-time: record a namespace_definition's range as inline.
 *  Called from `emitCppScopeCaptures` when the tree-sitter AST shows an
 *  `inline` keyword child on `namespace_definition`. */
export function markCppInlineNamespaceRange(filePath: string, range: RangeKey): void {
  let set = inlineNamespaceRangesByFile.get(filePath);
  if (set === undefined) {
    set = new Set();
    inlineNamespaceRangesByFile.set(filePath, set);
  }
  set.add(rangeKey(range));
}

/** Snapshot this file's captured inline-namespace ranges for the worker→main
 *  side-channel (#1983). `populateCppInlineNamespaceScopes` (in `populateOwners`)
 *  later resolves these range keys to ScopeIds on the main thread, so only the
 *  capture-time ranges need to cross the boundary. Returns the rangeKey strings
 *  as a plain array (empty when this file recorded none). */
export function collectCppInlineNamespaceSideChannel(filePath: string): readonly string[] {
  const set = inlineNamespaceRangesByFile.get(filePath);
  return set === undefined ? [] : [...set];
}

/** Restore this file's captured inline-namespace ranges from the side-channel. */
export function applyCppInlineNamespaceSideChannel(
  filePath: string,
  ranges: readonly string[],
): void {
  if (ranges.length === 0) return;
  let set = inlineNamespaceRangesByFile.get(filePath);
  if (set === undefined) {
    set = new Set();
    inlineNamespaceRangesByFile.set(filePath, set);
  }
  for (const r of ranges) set.add(r);
}

/** Clear all inline-namespace state. Called from
 *  `cppScopeResolver.loadResolutionConfig` at the start of every pass.
 *
 *  The qualified-namespace index is dropped by REASSIGNING a fresh `WeakMap`
 *  (`WeakMap` has no `.clear()`) so its entries — and the `SymbolDefinition`
 *  references they hold — are released here rather than waiting on the key.
 *  Correctness does not rest on that: {@link inlineNamespaceEpoch} invalidates
 *  any surviving entry. */
export function clearCppInlineNamespaces(): void {
  inlineNamespaceRangesByFile.clear();
  inlineNamespaceScopeIds.clear();
  inlineNamespaceEpoch++;
  qualifiedNsIndexByPass = new WeakMap();
  qualifiedProducers = new WeakMap();
}

/** Resolve captured ranges to actual ScopeIds by matching scope ranges
 *  against the inline-namespace ranges recorded for this file. Run from
 *  the cpp resolver's `populateOwners` hook so the per-pipeline Set is
 *  populated before any resolution pass consults it. */
export function populateCppInlineNamespaceScopes(parsed: ParsedFile): void {
  const ranges = inlineNamespaceRangesByFile.get(parsed.filePath);
  if (ranges === undefined || ranges.size === 0) return;
  inlineNamespaceEpoch++;
  for (const scope of parsed.scopes) {
    if (scope.kind !== 'Namespace') continue;
    if (ranges.has(rangeKey(scope.range))) {
      inlineNamespaceScopeIds.add(scope.id);
    }
  }
}

/** Predicate consumed by `populateCppNonGloballyVisible` to exempt
 *  inline-namespace members from cross-file unqualified-lookup
 *  exclusion (they remain reachable as if declared at the enclosing
 *  namespace's level). */
export function isCppInlineNamespaceScope(scopeId: ScopeId): boolean {
  return inlineNamespaceScopeIds.has(scopeId);
}

/**
 * Qualified-namespace member index — built **once** per pipeline run from
 * `parsedFiles` and reused by every qualified call site.
 *
 * The legacy lookup re-scanned every parsed file (rebuilding a per-file
 * `scopesById` map each time) once **per qualified call site**, making the
 * scope-resolution emit phase O(callsites × scopes): 25.3 min of a 33-min
 * analyze on a 1,473-file C++ repo, 75% of total self-time in this one
 * function (#2788). Mirrors the same fix #1990 applied to ADL
 * (`pickCppAdlCandidates` → {@link AdlCandidateIndex}); per-site cost drops
 * to a Map lookup once a `(receiver, member)` pair has been resolved.
 *
 * **Why the index is a graph and not a flattened member table.** Every
 * `Namespace` scope is a legal qualified receiver on its own — in
 * `outer { inline v1 { inline v2 { … } } }`, `v2::foo()` is valid C++ — so an
 * eager table has to record, for every namespace, every member of every inline
 * descendant. On a chain of depth D that is D + (D−1) + … + 1 entries: quadratic
 * in **both** time and memory, and materializing it recursively also recursed D
 * deep. Neither bound was theoretical — a generated chain 6,000 deep with one
 * function per level exhausted a 4 GB heap, and a member-less one 8,000 deep
 * threw `RangeError: Maximum call stack size exceeded`. Nothing on the analyze
 * path catches either (`run.ts` only wraps the CFG/PDG emit block; `phase.ts`'s
 * `try` has a `finally` and no `catch`), so one pathological generated file
 * aborted the whole `analyze` — the failure class of #2769.
 *
 * Storing the *shape* instead — each namespace's own members plus links to its
 * inline children — makes the build linear in scopes+defs, and a call site pays
 * one iterative pre-order walk of the receiver's inline subtree, memoized per
 * `(receiver, member)`. Real inline nesting is 1–2 deep (`std::__1`,
 * `std::__cxx11`), so that walk is 2–3 nodes.
 */
interface QualifiedNsMemberIndex {
  /**
   * Namespace simple name → the scopes declaring it, in the order the legacy
   * linear scan visited them (file-major, then `parsed.scopes` declaration
   * order). Nothing downstream observes that order — every multi-candidate
   * path in {@link resolveCppQualifiedNamespaceMember} either narrows to a
   * unique survivor or returns `'ambiguous'` — but it is free to preserve, and
   * a future tie-break should inherit the legacy order rather than Map
   * insertion happenstance.
   */
  readonly rootsByReceiver: ReadonlyMap<string, readonly QualifiedNsNode[]>;
  /**
   * Memo of resolved candidate lists, receiver → member → defs. Filled on
   * demand by {@link qualifiedNsMembers}; only pairs a call site actually asks
   * for are ever materialized, which is what keeps the deep-chain case linear.
   */
  readonly membersByReceiver: Map<string, Map<string, readonly SymbolDefinition[]>>;
  readonly ownerScopeByDefId: ReadonlyMap<string, ScopeId>;
}

/** One `Namespace` scope as the qualified-lookup walk sees it. */
interface QualifiedNsNode {
  readonly scope: NsScope;
  /** This scope's OWN callable defs bucketed by member simple name, in
   *  `ownedDefs` order. Computed once at build time, so a namespace with many
   *  members costs one pass no matter how many distinct members are queried. */
  readonly ownMembers: ReadonlyMap<string, readonly SymbolDefinition[]>;
  /** Inline-namespace children in `parsed.scopes` declaration order. Direct
   *  object links rather than `ScopeId` lookups, so the walk needs no scope
   *  table and ids that repeat across files can never splice one file's
   *  children under another file's namespace. */
  readonly inlineChildren: readonly QualifiedNsNode[];
}

/** Build-time view of {@link QualifiedNsNode}: `inlineChildren` is appended to
 *  as the build's second pass links each child, then only ever read. */
interface MutableNsNode extends QualifiedNsNode {
  readonly inlineChildren: QualifiedNsNode[];
}

type NsScope = ParsedFile['scopes'][number];

/**
 * Dev/test-only mutation tripwire on the arrays this module shares across call
 * sites ({@link NO_DEFS} and every `membersByReceiver` memo entry): an in-place
 * `.sort()`/`.splice()` ever added to `overload-narrowing.ts` would corrupt
 * every LATER resolution of the same pair, not just its own call, and freezing
 * makes that a loud `TypeError` instead. DEV-ONLY because the types already
 * reject it — the memo and `narrowOverloadCandidates`' parameter are both
 * `readonly SymbolDefinition[]`, so only a cast gets past — while the freeze is
 * not free: V8 moves a frozen array to `PACKED_FROZEN_ELEMENTS`, off the
 * builtin fast path for the `.filter`/`.map`/`.some` narrowing runs over it at
 * every multi-candidate call site (measured 4.6×; large bench arm 100.3 → 70.6ms
 * with it off). Gated on `isSemanticModelValidatorEnabled()` — the OPT-IN form,
 * not `adl.ts`'s opt-out `NODE_ENV !== 'production'`: `NODE_ENV` is unset in a
 * CLI `analyze`, so the opt-out form would keep paying the freeze exactly where
 * the cost lands. Read once at load because this one is per-call-site.
 */
const FREEZE_SHARED_CANDIDATES = isSemanticModelValidatorEnabled();

/** Shared empties: most namespace scopes declare no callables, and most
 *  qualified receivers name no namespace at all. `NO_DEFS` is process-wide, so
 *  it gets the same dev-only freeze the memoized arrays do. */
const NO_MEMBERS: ReadonlyMap<string, readonly SymbolDefinition[]> = new Map();
const NO_DEFS: readonly SymbolDefinition[] = FREEZE_SHARED_CANDIDATES ? Object.freeze([]) : [];

/** Simple (last-segment) name of a def, matching the legacy scan exactly —
 *  including the empty-string fallback for a def with no `qualifiedName`, and
 *  the empty last segment of a trailing-dot name. `lastIndexOf` + `slice`
 *  rather than `split('.').pop()`: same result, no intermediate array, and this
 *  runs per callable def and per namespace scope at build. */
function simpleNameOf(def: SymbolDefinition): string {
  const qualified = def.qualifiedName;
  if (qualified == null) return '';
  const lastDot = qualified.lastIndexOf('.');
  return lastDot === -1 ? qualified : qualified.slice(lastDot + 1);
}

/**
 * Per-pass memo: `parsedFiles` array identity → the built index. `WeakMap`-keyed
 * so the entry lives only as long as the caller's `parsedFiles` array does, and
 * is reclaimed with the pass — mirrors `moduleScopeIndexByPass` in
 * `file-local-linkage.ts`.
 *
 * Weak keying is load-bearing, not stylistic: the index holds
 * `SymbolDefinition` references reaching into every ParsedFile's scopes, so a
 * module-level strong `let` pair (index + source array) kept the whole C/C++
 * ParsedFile set alive past the point `scope-resolution/pipeline/phase.ts`
 * evicts `files`/`contents`/`preExtractedByPath` and calls `forceGc()` to
 * reclaim it — C++ is 7th of 16 `SCOPE_RESOLVERS` entries, so the retention
 * survived nine later language passes plus emit (104.2 MB measured).
 */
let qualifiedNsIndexByPass = new WeakMap<readonly ParsedFile[], MemoizedIndex>();

// Return-type lookup receives the scope indexes but no parsed files.
// Keep just the call evidence and the existing namespace index for that pass.
let qualifiedProducers = new WeakMap<
  ScopeResolutionIndexes,
  { index: QualifiedNsMemberIndex; calls: Map<string, ReferenceSite> }
>();

/** Memo cell: the index plus the {@link inlineNamespaceEpoch} it was built under. */
interface MemoizedIndex {
  readonly epoch: number;
  readonly index: QualifiedNsMemberIndex;
}

/** Build the index in two linear passes per file: one to make a node per
 *  `Namespace` scope, one to link inline children and register receivers.
 *  Linking needs both endpoints to exist and `parsed.scopes` does not promise
 *  parents precede children, hence two passes rather than one — but only the
 *  first pass filters `parsed.scopes`; it hands the second the `[scope, node]`
 *  pairs it already found. */
function buildQualifiedNsMemberIndex(parsedFiles: readonly ParsedFile[]): QualifiedNsMemberIndex {
  const rootsByReceiver = new Map<string, QualifiedNsNode[]>();
  const ownerScopeByDefId = new Map<string, ScopeId>();

  for (const parsed of parsedFiles) {
    const nodesByScope = new Map<ScopeId, MutableNsNode>();
    const namespaces: [NsScope, MutableNsNode][] = [];
    for (const sc of parsed.scopes) {
      if (sc.kind !== 'Namespace') continue;
      const node: MutableNsNode = {
        scope: sc,
        ownMembers: bucketOwnMembers(sc),
        inlineChildren: [],
      };
      for (const definitions of node.ownMembers.values())
        for (const definition of definitions) ownerScopeByDefId.set(definition.nodeId, sc.id);
      nodesByScope.set(sc.id, node);
      namespaces.push([sc, node]);
    }

    for (const [sc, node] of namespaces) {
      // A non-`Namespace` parent (a Module scope, say) has no node, so the
      // inline child links to nothing — hence the `?.` below.
      if (sc.parent !== null && inlineNamespaceScopeIds.has(sc.id)) {
        nodesByScope.get(sc.parent)?.inlineChildren.push(node);
      }
      const nsDef = findNamespaceDefInScope(sc);
      if (nsDef === undefined) continue;
      const nsName = simpleNameOf(nsDef);
      let roots = rootsByReceiver.get(nsName);
      if (roots === undefined) {
        roots = [];
        rootsByReceiver.set(nsName, roots);
      }
      roots.push(node);
    }
  }
  return { rootsByReceiver, membersByReceiver: new Map(), ownerScopeByDefId };
}

function ownNamespaceCallables(scope: NsScope) {
  let members: Map<string, SymbolDefinition[]> | undefined;
  for (const def of scope.ownedDefs) {
    if (!isOverloadableCallable(def.type)) continue;
    const simple = simpleNameOf(def);
    members ??= new Map();
    let arr = members.get(simple);
    if (arr === undefined) {
      arr = [];
      members.set(simple, arr);
    }
    arr.push(def);
  }
  return members;
}

/** A function body owns its symbol in a nested scope. Collect its lexical
 * binding too, so qualified calls can choose the body over a prototype. */
function bucketOwnMembers(scope: NsScope): ReadonlyMap<string, readonly SymbolDefinition[]> {
  let members = ownNamespaceCallables(scope);
  for (const [name, bindings] of scope.bindings ?? []) {
    const overloads = new Map(members?.get(name)?.map((def) => [def.nodeId, def]));
    for (const { origin, def } of bindings) {
      if (origin === 'local' && def.type === 'Function' && !def.ownerId)
        overloads.set(def.nodeId, def);
    }
    if (!overloads.size) continue;
    members ??= new Map();
    members.set(name, [...overloads.values()]);
  }
  return members ?? NO_MEMBERS;
}

/** Candidates for `receiver::member`, memoized on the index per pair so a
 *  repeated call site costs two Map lookups. */
function qualifiedNsMembers(
  index: QualifiedNsMemberIndex,
  receiverName: string,
  memberName: string,
): readonly SymbolDefinition[] {
  const roots = index.rootsByReceiver.get(receiverName);
  // No namespace by that name — the most common outcome in real source. Left
  // unmemoized deliberately: it is already O(1), and memoizing would grow the
  // index by an entry per unresolved receiver name in the workspace.
  if (roots === undefined) return NO_DEFS;
  let byMember = index.membersByReceiver.get(receiverName);
  if (byMember === undefined) {
    byMember = new Map();
    index.membersByReceiver.set(receiverName, byMember);
  }
  let hits = byMember.get(memberName);
  if (hits === undefined) {
    // Memoization makes this array shared by every call site in the pass rather
    // than rebuilt per call, so it carries the dev-only mutation tripwire (see
    // {@link FREEZE_SHARED_CANDIDATES}).
    hits = gatherQualifiedNsMember(roots, memberName);
    if (FREEZE_SHARED_CANDIDATES) hits = Object.freeze(hits);
    byMember.set(memberName, hits);
  }
  return hits;
}

/** Pre-order depth-first walk of every scope named `receiverName` and its
 *  transitive inline-namespace children, collecting callables named
 *  `memberName` — the index twin of the legacy
 *  `findMemberInNamespaceTransitive`.
 *
 *  Iterative, not recursive: nesting depth is whatever the input file says, and
 *  a recursive descent threw `RangeError` past ~8k levels (see
 *  {@link QualifiedNsMemberIndex}). */
function gatherQualifiedNsMember(
  roots: readonly QualifiedNsNode[],
  memberName: string,
): readonly SymbolDefinition[] {
  const hits: SymbolDefinition[] = [];
  const stack: QualifiedNsNode[] = [];
  // `visited` spans ALL roots, reproducing the legacy per-receiver `seenNodeId`
  // dedup: `namespace ns { inline namespace ns { … } }` registers both scopes
  // under receiver `ns`, and the outer walk already collected the inner's defs.
  // Node identity is equivalent to the legacy nodeId key because a node always
  // contributes the same defs. It doubles as the guard that a malformed parent
  // cycle terminates instead of spinning — the one regression an explicit stack
  // could otherwise introduce over recursion's `RangeError`.
  const visited = new Set<QualifiedNsNode>();
  for (const root of roots) {
    stack.push(root);
    while (stack.length > 0) {
      const node = stack.pop();
      if (visited.has(node)) continue;
      visited.add(node);
      const own = node.ownMembers.get(memberName);
      if (own !== undefined) for (const def of own) hits.push(def);
      // Reverse push so children pop in declaration order — the legacy walk's
      // pre-order depth-first candidate order (see
      // {@link QualifiedNsMemberIndex.rootsByReceiver}).
      const kids = node.inlineChildren;
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }
  return hits.length === 0 ? NO_DEFS : hits;
}

/** Build the index on first use of a given `parsedFiles` set; reuse it for
 *  every subsequent call site that passes the same array reference AND the same
 *  {@link inlineNamespaceEpoch}.
 *
 *  Both keys are needed because the index is a function of TWO inputs:
 *  `parsedFiles` and the module-level `inlineNamespaceScopeIds` (which inline
 *  children get descended into). A later pass may hand back the same
 *  `parsedFiles` reference with different inline-namespace state, so identity
 *  alone would serve a stale index — the epoch is what makes that a checked
 *  rebuild instead of a documented obligation on the clear site.
 *
 *  Lifetime: the entry is reachable only while the caller still holds the
 *  `parsedFiles` array; nothing here pins it (see {@link qualifiedNsIndexByPass}).
 *
 *  Same STALENESS contract as `ensureAdlIndex` in `adl.ts`, minus that
 *  sibling's dev-gated `validateAdlSeqCoverage` guard: this index has no `?? 0`
 *  defaulting read to silently collide on, so there is nothing for such a guard
 *  to catch. */
function qualifiedNsMemberIndex(parsedFiles: readonly ParsedFile[]): QualifiedNsMemberIndex {
  const memo = qualifiedNsIndexByPass.get(parsedFiles);
  if (memo !== undefined && memo.epoch === inlineNamespaceEpoch) return memo.index;
  const index = buildQualifiedNsMemberIndex(parsedFiles);
  qualifiedNsIndexByPass.set(parsedFiles, { epoch: inlineNamespaceEpoch, index });
  return index;
}

/** Constant narrowing hooks for the C++ qualified-receiver path — hoisted so
 *  the literal is not reallocated at every multi-candidate call site. */
const CPP_NARROWING_HOOKS: OverloadNarrowingHookCtx = {
  conversionRankFn: cppConversionRank,
  constraintCompatibility: cppConstraintCompatibility,
  conversionOnlyArgTypePrefixes: CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES,
};

/** The call targets the body, but a factory's return annotation can depend on
 * names visible only in its header. Use the caller's unique visible declaration
 * for type lookup after proving the candidates denote the same function. */
function visibleReturnDeclaration(
  declarations: readonly SymbolDefinition[],
  selected: SymbolDefinition,
  caller: ScopeId | undefined,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition {
  if (caller === undefined || declarations.length < 2) return selected;
  const file = scopes.scopeTree.getScope(caller)?.filePath;
  if (file === undefined) return selected;
  const visible = cppIncludeClosure(scopes)(file);
  if (visible.has(selected.filePath)) return selected;
  const signature = callableRedeclarationSignature(selected, scopes);
  if (!signature) return selected;
  const available = declarations.filter(
    (def) => visible.has(def.filePath) && callableRedeclarationSignature(def, scopes) === signature,
  );
  return available.length === 1 ? available[0] : selected;
}

function detachedQualifier(scope: NsScope): string | undefined {
  if (scope.kind !== 'Function') return;
  const name = scope.ownedDefs.find((def) => def.type === 'Method')?.qualifiedName;
  if (name?.includes('.')) return name.slice(0, name.lastIndexOf('.'));
}

export function enclosingNamespaces(
  scopes: ScopeResolutionIndexes,
  start: ScopeId | undefined,
  mode: 'lexical' | 'transparent' | 'callable',
): string[] {
  const names: string[] = [];
  const seen = new Set<ScopeId>();
  let id = start;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const scope = scopes.scopeTree.getScope(id);
    if (scope === undefined) break;
    // In void api::Task::resume() the body sees api even if the definition
    // is written at file scope. A lambda may sit between the call and resume.
    const owner = mode === 'callable' && detachedQualifier(scope);
    if (owner) names.unshift(owner);
    if (scope.kind === 'Namespace' && (mode !== 'transparent' || !isCppInlineNamespaceScope(id))) {
      const definition = findNamespaceDefInScope(scope);
      if (definition !== undefined) names.unshift(simpleNameOf(definition));
    }
    id = scope.parent ?? undefined;
  }
  return names;
}

function namespaceVisibleAt(scope: NsScope, from: NsScope, scopes: ScopeResolutionIndexes) {
  if (scope.filePath !== from.filePath)
    return cppHeaderVisibleBefore(scopes, from.filePath, from.range.startLine, scope.filePath);
  return (
    scope.range.startLine < from.range.startLine ||
    (scope.range.startLine === from.range.startLine && scope.range.startCol <= from.range.startCol)
  );
}

/** Bind the first component before looking for the function. A nearer
 * namespace hides the global one even if it has no matching member. */
function namespaceLookupPath(
  qualifier: string,
  index: QualifiedNsMemberIndex,
  scopes: ScopeResolutionIndexes,
  callerScope: ScopeId,
): string {
  const root = qualifier.split('.', 1)[0];
  const from = scopes.scopeTree.getScope(callerScope);
  const caller = enclosingNamespaces(scopes, callerScope, 'callable').join('.');
  if (!from || !caller) return qualifier;
  let nearest = '';
  for (const { scope } of index.rootsByReceiver.get(root) ?? []) {
    if (!namespaceVisibleAt(scope, from, scopes)) continue;
    for (const mode of ['lexical', 'transparent'] as const) {
      const path = enclosingNamespaces(scopes, scope.parent ?? undefined, mode).join('.');
      if (path.length > nearest.length && (caller === path || caller.startsWith(path + '.')))
        nearest = path;
    }
  }
  return nearest ? nearest + '.' + qualifier : qualifier;
}

/** An inline child also contributes its declarations under the enclosing namespace's name. */
function qualifiedDeclarations(
  receiverName: string,
  memberName: string,
  index: QualifiedNsMemberIndex,
  scopes: ScopeResolutionIndexes,
  callerScope?: ScopeId,
) {
  const qualifier = receiverName
    .replace(/^::/, '')
    .split('::')
    .map((part) => part.trim())
    .join('.');
  const receiver = qualifier.slice(qualifier.lastIndexOf('.') + 1);
  const declarations = qualifiedNsMembers(index, receiver, memberName);
  if (!declarations.length || (callerScope === undefined && !receiverName.includes('::')))
    return declarations;
  const path =
    callerScope !== undefined && !receiverName.startsWith('::')
      ? namespaceLookupPath(qualifier, index, scopes, callerScope)
      : qualifier;
  return declarations.filter((definition) => {
    if (definition.namespacePrefix === path) return true;
    const owner = index.ownerScopeByDefId.get(definition.nodeId);
    return enclosingNamespaces(scopes, owner, 'transparent').join('.') === path;
  });
}

type QualifiedCallsite = Callsite &
  Pick<OverloadNarrowingHookCtx, 'argumentTypeClasses'> &
  Partial<Pick<ReferenceSite, 'rawQualifiedName' | 'atRange' | 'callForm'>>;

// These lookups depend on inline namespaces. The provider supplies
// the functions to keep the imports here type-only.
interface QualifiedLookup {
  readonly namespaceAlias: typeof cppNamespaceAliasCall;
  readonly typeNameAt: typeof cppTypeNameAt;
  readonly factoryTypeArgument: typeof cppFactoryTypeArgument;
  readonly sameFactoryArgument: typeof cppSameFactoryArgument;
}

/** Keep the whole written qualifier when the capture names this member.
 * An explicit template argument list excludes non-template overloads. */
function qualifiedCallSpelling(receiver: string, member: string, raw?: string) {
  const written = raw ? splitCppQualifiedCallee(raw) : undefined;
  if (!written) return { receiver };
  const explicit =
    written.member.startsWith(member) &&
    written.member.slice(member.length).trimStart().startsWith('<');
  return {
    receiver: written.member === member || explicit ? written.receiver : receiver,
    explicit: explicit ? (typeApplicationArguments(written.member) ?? []) : undefined,
  };
}

// An empty call cannot deduce a missing parameter. An explicit template
// argument list excludes ordinary overloads even when the list is empty.
function acceptsExplicitArguments(
  def: SymbolDefinition,
  explicit: readonly string[] | undefined,
  arity: number | undefined,
  lookup?: QualifiedLookup,
) {
  if (!def.typeParameters?.length && !def.templateConstraints) return explicit === undefined;
  const at = def.declarationRange;
  const facts = at && lookup?.typeNameAt(def.filePath, at);
  if (facts?.templateArity === undefined) return true;
  const args = explicit ?? [];
  if (args.length > facts.templateArity) return false;
  const required = facts.requiredTemplateArity ?? facts.templateArity;
  if ((arity ?? def.parameterCount) === 0 && args.length < required) return false;
  return args.every((arg, i) =>
    facts.parameterKinds?.[i] === 'type'
      ? !CPP_VALUE_ARGUMENT_PREFIX.test(arg)
      : !CPP_FUNDAMENTAL_POINTEE.test(arg),
  );
}

function producerKey(scope: ScopeId, point: NonNullable<TypeRef['lookupPosition']>) {
  return `${scope}\0${point.startLine}:${point.startCol}`;
}

function compareStart(a: RangeKey, b: RangeKey) {
  return a.startLine - b.startLine || a.startCol - b.startCol;
}

// Find the outer call of an initializer without scanning all the calls
// in the same block for every declaration.
function producerSite(sites: readonly ReferenceSite[], binding: RangeKey) {
  let lo = 0;
  let hi = sites.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareStart(sites[mid].atRange, binding) < 0) lo = mid + 1;
    else hi = mid;
  }
  const site = sites[lo];
  if (!site) return;
  const end = site.atRange;
  if (
    end.endLine < binding.endLine ||
    (end.endLine === binding.endLine && end.endCol <= binding.endCol)
  )
    return site;
}

// A stored initializer is looked up at its declaration, before the call.
function indexBoundProducers(
  scope: Scope,
  sites: ReferenceSite[],
  calls: Map<string, ReferenceSite>,
) {
  if (!scope.typeBindings.size) return;
  sites.sort((a, b) => compareStart(a.atRange, b.atRange));
  for (const [name, ref] of scope.typeBindings) {
    if (!ref.bindingRange || !ref.lookupPosition || ref.lookupPurpose !== 'value') continue;
    // Extraction cannot distinguish std from client::std. Give a visible
    // producer its normal return-type lookup before inferring an element.
    const written = ref.declaredSpelling;
    if (ref.source === 'constructor-inferred' && written && cppStandardFactory(written)) {
      const bindings = scope.typeBindings as Map<string, TypeRef>;
      bindings.set(name, { ...ref, rawName: written });
    } else if (!ref.rawName.includes('::')) continue;
    const site = producerSite(sites, ref.bindingRange);
    if (site) calls.set(producerKey(scope.id, ref.lookupPosition), site);
  }
}

export function populateCppQualifiedProducers(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
) {
  const calls = new Map<string, ReferenceSite>();
  const byScope = new Map<ScopeId, ReferenceSite[]>();
  for (const site of scopes.referenceSites) {
    if (site.kind !== 'call' || site.callForm !== 'free' || !site.explicitReceiver) continue;
    calls.set(producerKey(site.inScope, site.atRange), site);
    const group = byScope.get(site.inScope);
    if (group) group.push(site);
    else byScope.set(site.inScope, [site]);
  }
  for (const [id, sites] of byScope) {
    const scope = scopes.scopeTree.getScope(id);
    if (scope) indexBoundProducers(scope, sites, calls);
  }
  if (calls.size) qualifiedProducers.set(scopes, { index: qualifiedNsMemberIndex(files), calls });
}

export function resolveCppQualifiedCallee(
  callee: string,
  caller: ScopeId,
  scopes: ScopeResolutionIndexes,
  position: TypeRef['lookupPosition'],
  lookup: QualifiedLookup,
) {
  if (!position || !callee.includes('::')) return;
  const pass = qualifiedProducers.get(scopes);
  const site = pass?.calls.get(producerKey(caller, position));
  if (!pass || !site) return;
  // A binding can enclose several calls. Check the whole spelling, keeping
  // any leading global qualifier that type normalization stripped.
  const written = site.rawQualifiedName ?? site.explicitReceiver?.name + '::' + site.name;
  if (
    written !== callee &&
    written.replace(/^::/, '').replace(/\s/g, '') !== callee.replace(/\s/g, '')
  )
    return;
  const parts = splitCppQualifiedCallee(written, caller, scopes, site.atRange);
  if (!parts) return;
  // The index uses the declared name. The site keeps the template-id for
  // filtering non-template overloads and reading explicit type arguments.
  const producer = resolveCppQualifiedNamespaceMember(
    parts.receiver,
    site.name,
    { producer: pass.index },
    scopes,
    site,
    caller,
    lookup,
  );
  if (producer === 'ambiguous' || !producer) return;
  const owner = pass.index.ownerScopeByDefId.get(producer.nodeId);
  return owner ? factoryResult(producer, owner, parts.member, site, lookup, scopes) : producer;
}

// A name-keyed type binding cannot hold two return types for make.
// Keep the type of the selected declaration, including its lookup scope.
function factoryResult(
  producer: SymbolDefinition,
  owner: ScopeId,
  member: string,
  site: ReferenceSite,
  lookup: QualifiedLookup,
  scopes: ScopeResolutionIndexes,
) {
  if (!producer.returnType || producer.returnType === 'auto') return producer;
  const declared: TypeRef = {
    rawName: normalizeCppTypeName(producer.returnType, { preserveGlobal: true }),
    declaredAtScope: owner,
    bindingRange: producer.declarationRange,
    lookupPosition: producer.declarationRange,
    lookupPurpose: 'type',
    source: 'return-annotation',
  };
  const returnAnnotation = lookup.factoryTypeArgument(
    producer,
    typeApplicationArguments(member) ?? [],
    declared,
    site,
    (a, b) => lookup.sameFactoryArgument(a, b, site, scopes),
  );
  if (returnAnnotation) return { ...producer, returnAnnotation };
}

export function resolveCppQualifiedNamespaceMember(
  receiverName: string,
  memberName: string,
  source: readonly ParsedFile[] | { producer: QualifiedNsMemberIndex },
  scopes: ScopeResolutionIndexes,
  callsite?: QualifiedCallsite,
  callerScope?: ScopeId,
  lookup?: QualifiedLookup,
): SymbolDefinition | 'ambiguous' | undefined {
  const { receiver, explicit } = qualifiedCallSpelling(
    receiverName,
    memberName,
    callsite?.rawQualifiedName,
  );
  // Object access (x.m() or x->m()) cannot name a namespace alias.
  const alias =
    callerScope !== undefined && callsite?.callForm === 'free'
      ? lookup?.namespaceAlias(receiver, memberName, callerScope, scopes, callsite.atRange)
      : undefined;
  if (alias === null) return 'ambiguous';
  const producer = 'producer' in source;
  // The same visible alias determines both the call and its result.
  // A namespace hidden by that alias contributes no overloads.
  const members =
    alias?.declarations ??
    qualifiedDeclarations(
      receiver,
      memberName,
      producer ? source.producer : qualifiedNsMemberIndex(source),
      scopes,
      callerScope,
    );
  const declarations =
    explicit || callsite?.arity === 0
      ? members.filter((def) => acceptsExplicitArguments(def, explicit, callsite?.arity, lookup))
      : members;
  if (declarations.length === 0) return alias ? 'ambiguous' : undefined;
  const caller = callerScope !== undefined ? scopes.scopeTree.getScope(callerScope) : undefined;
  const allHits = collapseCppRedeclarations(
    declarations,
    scopes,
    caller && alias ? { filePath: caller.filePath, position: callsite?.atRange } : caller,
    alias?.visible,
  );
  if (!allHits.length) return 'ambiguous';
  const selected = narrowQualifiedCall(allHits, callsite, alias !== undefined);
  if (callsite && !producer) return selected;
  if (!selected || selected === 'ambiguous') return 'ambiguous';
  return visibleReturnDeclaration(declarations, selected, callerScope, scopes);
}

function narrowQualifiedCall(
  allHits: SymbolDefinition[],
  callsite: QualifiedCallsite | undefined,
  viaAlias: boolean,
): SymbolDefinition | 'ambiguous' | undefined {
  if (!callsite) return allHits.length === 1 ? allHits[0] : 'ambiguous';
  if (allHits.length === 1) {
    const [target] = allHits;
    if (cppArityCompatibility(target, callsite) === 'incompatible') return undefined;
    // A single visible overload can still reject the arguments of an
    // alias call. Keep the same conversion and constraint checks below.
    if (!viaAlias && !target.templateConstraints) return target;
  }

  // A tie or an unresolved conversion must suppress the qualified fallback.
  // The string argument type can collapse long long to int. Preserve the
  // original argument shape when choosing between visible alias targets
  // or checking a constrained call, as member lookup does.
  const hooks =
    callsite.argumentTypeClasses && (viaAlias || allHits.some((def) => def.templateConstraints))
      ? { ...CPP_NARROWING_HOOKS, argumentTypeClasses: callsite.argumentTypeClasses }
      : CPP_NARROWING_HOOKS;
  const narrowed = narrowOverloadCandidatesOrUnknown(
    allHits,
    callsite.arity,
    callsite.argumentTypes,
    hooks,
  );
  if (narrowed === undefined) return 'ambiguous';
  if (narrowed.length === 1) return narrowed[0];
  if (narrowed.length === 0) return undefined;
  return preferCppConstraint(narrowed, callsite) ?? 'ambiguous';
}

/**
 * Split a C++ callee into the receiver/member pair the
 * qualified-call captures produce for a callee spelling, so
 * {@link resolveCppQualifiedNamespaceMember} answers it exactly as it answers
 * the call. The full written qualifier is retained
 * (`a::b::make()` → `a::b` / `make`) so another outer namespace cannot supply
 * the result type. Separators inside template
 * arguments are not split points (`ns::Box<a::B>::make` → `ns::Box<a::B>` / `make`,
 * which names no namespace and resolves nothing). Unqualified → `undefined`.
 */
export function splitCppQualifiedCallee(
  callee: string,
  callerScope?: ScopeId,
  scopes?: ScopeResolutionIndexes,
  position?: TypeRef['lookupPosition'],
): { readonly receiver: string; readonly member: string } | undefined {
  // A comment can separate the name from its explicit arguments, or
  // contain a misleading separator. Both call and result use this split.
  callee = withoutTypeComments(callee);
  if (callerScope !== undefined && scopes !== undefined && !/^\s*::/.test(callee)) {
    const root = callee.trim().split('::')[0]?.trim();
    if (root !== undefined) {
      if (isCppNamespaceQualifierShadowed(root, callerScope, scopes, position)) return undefined;
    }
  }
  const separators: number[] = [];
  let angleDepth = 0;
  for (let i = 0; i < callee.length; i++) {
    const ch = callee[i];
    if (ch === '<') angleDepth++;
    else if (ch === '>') {
      if (angleDepth > 0) angleDepth--;
    } else if (angleDepth === 0 && ch === ':' && callee[i + 1] === ':') {
      separators.push(i);
      i++;
    }
  }
  const last = separators[separators.length - 1];
  if (last === undefined) return undefined;
  const receiver = callee.slice(0, last).trim();
  const member = callee.slice(last + 2).trim();
  return receiver.length > 0 && member.length > 0 ? { receiver, member } : undefined;
}

function findNamespaceDefInScope(scope: {
  readonly ownedDefs: readonly SymbolDefinition[];
}): SymbolDefinition | undefined {
  for (const def of scope.ownedDefs) {
    if (def.type === 'Namespace') return def;
  }
  return undefined;
}
