/**
 * `emitPropertyDispatchCalls` — value-ref registration edges + field-based
 * dispatch for functions registered as object-literal property values
 * (#2437).
 *
 * A provider-hook registration (`{ emitScopeCaptures: emitCppScopeCaptures }`)
 * emits a USES reference edge — a registration is not an invocation (Kythe
 * `ref` vs `ref/call`; Joern `METHOD_REF`). The invocation happens later
 * through the property (`provider.emitScopeCaptures(...)`) — a dispatch the
 * receiver-bound pass cannot resolve because object literals are not
 * IMPLEMENTS-linked implementors. This pass closes that soundness gap the
 * field-based way (Feldthaus et al., ICSE'13; CodeQL `impliedReceiverStep`):
 * key registrations by property name and connect each unresolved member call
 * `x.<key>(...)` to every function registered under `<key>`.
 *
 * This pass is the SINGLE owner of `value-ref` resolution. The shared
 * registries only consult pre-finalize local bindings — imported names live
 * in finalized bindings (the same reason free calls need
 * `emitFreeCallFallback`) — so `resolveReferenceSites` skips `value-ref`
 * sites and this pass resolves them post-finalize (see
 * `resolveValueRefTarget` — Function/Method/Constructor only, the callable
 * gate that keeps `{ port: DEFAULT_PORT }` from emitting anything, and
 * receiver-aware so a qualified reference binds the owner it was written
 * with).
 *
 * Precision posture (mirrors `emitInterfaceDispatchFor`):
 *   - reason `'property-dispatch'` keeps synthesized CALLS auditable;
 *   - dispatch confidence 0.7 sits below the 0.85 resolved baseline;
 *   - a per-key fan-out cap drops promiscuous names (`handler`, `callback`)
 *     entirely rather than truncating silently — property-name collisions
 *     across unrelated objects are the documented field-based failure mode.
 *
 * Ordering: runs AFTER the precise emit passes. A call resolved to a
 * callable needs no fallback. A call resolved only to a stored property
 * still needs the function registered under that key.
 *
 * Language-neutral: consumes only `value-ref` sites (any language that
 * emits the capture participates) and generic member-call sites.
 */

import { partitionPoint } from 'gitnexus-shared/scope-resolution/partition-point.js';
import type {
  BindingRef,
  CallableFlowOperand,
  MixedChainStep,
  ParsedFile,
  Range,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import { EdgeConfidence, makeScopeId } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import type { ScopeResolver } from '../contract/scope-resolver.js';
import { tryEmitEdge, type CalleeIdCaptureCtx } from '../graph-bridge/edges.js';
import { resolveDefGraphId } from '../graph-bridge/ids.js';
import { stripCallParens } from './compound-receiver.js';
import { selectedCallKey } from './provider-call-outcome.js';
import type { GraphNodeLookup } from '../graph-bridge/node-lookup.js';
import type { CalleeIdSink } from '../graph-bridge/callee-id-sink.js';
import {
  claimedClassValue,
  findAllCallableBindingCandidatesInScope,
  findClassBindingInScope,
  findOwnedMember,
  findValueBindingInScope,
  isNamespaceNameShadowed,
  isOwnerNameShadowedBySomethingElse,
  lookupBindingsAt,
  lookupNameClaim,
} from '../scope/walkers.js';
import {
  collectNamespaceTargets,
  type NamespaceTargetOptions,
} from '../scope/namespace-targets.js';
import { VALUE_REF_EDGE_REASON } from '../value-ref-edges.js';
import { declaredNamespaceValue } from '../scope/published-namespace-member.js';
import { propertyDispatchBudget } from '../property-dispatch-budget.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { CALL_TARGET_TYPES } from '../../model/symbol-table.js';
import {
  sourceBindingForDefinition,
  type SourceBindingRecorder,
} from '../source-binding-resolution.js';

/**
 * Keys registered by more than this many distinct functions are skipped —
 * dispatch through such a name says nothing about which function runs.
 * Calibrated on this repo's own provider tables: `emitScopeCaptures` has 16
 * legitimate registrations (one per language provider), so the cap sits at
 * 2× that — dropping the motivating key was the failure the first value (8)
 * had. ponytail: flat cap; revisit with per-receiver narrowing if real
 * repos show useful keys being dropped (§12 of the #2437 plan).
 *
 * Override via `GITNEXUS_MAX_PROPERTY_DISPATCH_FANOUT` env var for repos with
 * legitimate high-fanout property keys (e.g. large Vue codebases where
 * `validator` exceeds the default).
 */
export const MAX_PROPERTY_DISPATCH_FANOUT = (() => {
  const env = Number(process.env.GITNEXUS_MAX_PROPERTY_DISPATCH_FANOUT);
  return Number.isInteger(env) && env >= 1 ? env : 32;
})();

/** Below the 0.85 resolved baseline; same discount idea as interface-dispatch. */
export const PROPERTY_DISPATCH_CONFIDENCE = EdgeConfidence.propertyDispatch;

/**
 * Resolve a `value-ref` site to the callable it names.
 *
 * Two shapes, and the difference matters:
 *
 *   - BARE (`{ handler: onClick }`, `register(onTick)`) — the name is resolved
 *     up the lexical chain, which is what an unqualified name means. Be exact
 *     about what that walk does, because it is not a plain lexical lookup:
 *     `findCallableBindingInScope` applies the callable predicate WHILE walking,
 *     so a scope binding the name to a parameter or a local contributes nothing
 *     and the walk continues outward. A nearer non-callable binding is stepped
 *     over — the same shape the qualified path guards against below, unguarded
 *     here. Pre-existing (#2437) and out of scope for #3399; reachable in JS/TS
 *     (`function outer(handler) { return { h: handler }; }` beside a top-level
 *     `function handler`), and narrow in Zig, which rejects a local shadowing a
 *     container declaration.
 *
 *   - QUALIFIED (`bridge.accessor(Element.getNamespaceUri, …)`) — the source
 *     WROTE the owner, so the lexical chain is the wrong instrument. It gives
 *     local bindings precedence (`walkScopeChain`), so a nested container
 *     holding its own `getNamespaceUri` answers first and the registration is
 *     attached to a DIFFERENT function than the one written. That is a wrong
 *     edge, not a missing one — strictly worse for a tool whose value is that
 *     its edges can be trusted — and it is reachable in any language that
 *     allows a same-named callable in a nested container, Zig included.
 *
 * So a qualified site resolves through its receiver: name the owner, then take
 * the member off that owner. An owner is either a MODULE or a CLASS-like
 * container — `utils.compare` and `Element.getNamespaceUri` are the same shape
 * written against the two kinds of namespace a language has, and the member-call
 * path already resolves both (receiver-bound-calls Case 1 / Case 2). Both are
 * tried here, MODULE FIRST: see `findNamespaceValueRefTarget` for why a module
 * receiver cannot simply be declined, and the comment on the call below for why
 * the container channel must not go first.
 *
 * If neither channel names the owner, or the owner is named but owns no such
 * callable, this DECLINES rather than falling back to the lexical walk.
 *
 * Be precise about what declining costs, because it is more than one reference:
 * a site that emits NO edge leaves no evidence for `impact`'s value-reference
 * probe to read, so the target keeps `epistemic: "exact"` — silence, not a
 * hedge. That is why the module channel above exists rather than being waved
 * through as "just a decline". What remains declined is the case where the
 * written receiver names nothing this index knows at all (a Zig `@This()` alias
 * whose name differs from its container's, an owner from outside the workspace):
 * there the alternative is not a hedge either, it is a confident edge to a
 * lexically-nearer function that the source did not name, and a wrong edge is
 * strictly worse than a missing one for a tool whose value is that its edges can
 * be trusted.
 *
 * `CALL_TARGET_TYPES`, not a hand-rolled label set: `findOwnedMember` also
 * answers with FIELDS, and a field named like the member would otherwise
 * register as if it were the callable.
 *
 * Exported for `bench/value-ref-resolution/measure.mjs`, which gates both the
 * resolved-target SET and the per-site cost of the four channels above across a
 * 4x file-count step. It is the per-site half of the pass, so timing it in
 * isolation is what makes a workspace-size dependency visible; timing
 * `emitPropertyDispatchCalls` would fold that signal into edge emission, and
 * re-implementing the channel order in the bench would pin the bench's idea of
 * this function rather than this function.
 */
export function resolveValueRefTarget(
  site: ReferenceSite,
  filePath: string,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
  publishesImportedNames: boolean,
  namespaceOptions?: PropertyDispatchOptions,
  recordSourceBinding?: SourceBindingRecorder,
): SymbolDefinition | undefined {
  const receiverName = site.explicitReceiver?.name;
  if (receiverName === undefined) {
    const candidates = findAllCallableBindingCandidatesInScope(site.inScope, site.name, scopes, {
      position: site.atRange,
      purpose: 'value',
    });
    namespaceOptions?.boundCalls?.register(filePath, site, candidates);
    const first = candidates[0];
    recordSourceBinding?.(
      site,
      candidates.length === 1 && first !== undefined
        ? sourceBindingForDefinition(first.def, 'value-reference', first.bindings, site.inScope)
        : {
            status: candidates.length > 1 ? 'ambiguous' : 'unresolved',
            targetDefIds: candidates.map((candidate) => candidate.def.nodeId),
            basis: 'value-reference',
          },
    );
    return first?.def;
  }
  // NAMESPACE FIRST, and the order is load-bearing. `findClassBindingInScope`
  // does not stop at the scope chain: when its `isClassLike` walk misses — and a
  // namespace handle binds a Module, so it always misses — it falls back to
  // `scopes.qualifiedNames`, a WORKSPACE-wide index, and answers with the unique
  // def of that name anywhere in the repo. Trying it first therefore lets a
  // same-named container in a file this one never imported preempt the `@import`
  // this file actually wrote:
  //
  //     const dom_utils = @import("dom_utils.zig");   // namespace-only module
  //     … bridge.accessor(dom_utils.compare, …)       // → decoy.zig's compare
  //
  // The shadow guard below cannot catch it: the import binds at MODULE scope,
  // which the guard treats as the floor. An import written in this file is the
  // strongest statement about what the name means here, so it outranks a global
  // guess — and when the handle is not an import of this file, this answers
  // nothing and the container channel runs exactly as before.
  const viaNamespace = findNamespaceValueRefTarget(
    site,
    filePath,
    receiverName,
    scopes,
    publishesImportedNames,
    namespaceOptions,
  );
  if (viaNamespace !== undefined) {
    recordSourceBinding?.(
      site,
      viaNamespace === 'owned'
        ? { status: 'blocked', targetDefIds: [], basis: 'namespace-value-reference' }
        : sourceBindingForDefinition(viaNamespace, 'namespace-value-reference'),
    );
    // `'owned'` is NOT "no answer" — it is "this receiver is a namespace handle
    // this file wrote, and it names no callable member". The two must not be
    // conflated, because falling through from the second one reaches
    // `findClassBindingInScope`, whose miss path answers from the WORKSPACE-wide
    // qualified-name index: a same-named container in a file this one never
    // imported then supplies the member the written module does not have. That
    // is a confident edge into an unrelated file, and the owner-shadow guard
    // below does not stop it — a plain `const utils = @import("utils.zig");`
    // records a namespace IMPORT EDGE, not a module-scope binding, so the guard
    // sees nothing bound under the name and reads the container as unshadowed.
    // Verified with a fixture rather than argued: `dom_utils.onlyOnDecoy`, where
    // `dom_utils.zig` has no such member and `decoy.zig` declares a same-named
    // struct that does, minted `JsApi → onlyOnDecoy` before this line existed.
    //
    // The file said which module it meant. If that module does not expose the
    // name as a callable, the honest answer is no edge.
    return viaNamespace === 'owned' ? undefined : viaNamespace;
  }

  let groundedOwner = true;
  const owner = findClassBindingInScope(site.inScope, receiverName, scopes, undefined, {
    onNameFallback:
      recordSourceBinding === undefined
        ? undefined
        : () => {
            groundedOwner = false;
          },
    position: site.atRange,
    purpose: 'value',
  });
  if (owner !== undefined) {
    // The container lookup is a CLASS-ONLY walk: `walkScopeChain` filters by
    // `isClassLike`, so it steps over a nearer binding that is a value and keeps
    // climbing — and past the scope chain entirely, into a qualified-name
    // fallback that answers with the unique workspace definition of the name.
    // `fn f(Ticker: u8) { register(Ticker.fire) }` in a file that neither
    // declares nor imports `Ticker` therefore resolves to some other file's
    // `Ticker` container. That is the wrong-edge failure R1-2 exists to prevent,
    // arriving through the class channel instead of the lexical one, and a
    // registration pointing at a function the source never named is worse than
    // no registration at all.
    //
    // So the name has to still MEAN that container at this site. The namespace
    // channel below asks the same question through `isNamespaceNameShadowed`;
    // a container needs the variant that exempts the container ITSELF, because
    // `fn make() { const Local = struct {…}; register(Local.go); }` binds the
    // name locally to the very def we resolved, and reading that as its own
    // shadow would suppress the resolutions this path exists to make.
    if (isOwnerNameShadowedBySomethingElse(receiverName, owner, site.inScope, scopes))
      return undefined;
    const member = findOwnedMember(owner.nodeId, site.name, model);
    if (member === undefined || !CALL_TARGET_TYPES.has(member.type)) return undefined;
    recordSourceBinding?.(
      site,
      groundedOwner
        ? sourceBindingForDefinition(member, 'qualified-value-reference')
        : {
            status: 'unresolved',
            targetDefIds: [member.nodeId],
            basis: 'value-reference-name-fallback',
          },
    );
    return member;
  }
  return undefined;
}

/**
 * The second kind of owner: a namespace handle.
 *
 * `const utils = @import("utils.zig"); register(utils.compare);` — `utils` is a
 * MODULE, not a class, so `findClassBindingInScope` answers nothing and the
 * class path above declines. Declining here would be a silent hole rather than
 * a conservative one: no USES edge is emitted, so
 * `callableValueReferenceBoundaries` measures a real zero and `impact` on
 * `compare` republishes `exact` — the very claim this feature exists to stop
 * making. Nothing downstream can hedge on evidence that was never recorded.
 *
 * So resolve it, through the SAME channel the member-CALL path already trusts
 * for `utils.compare()` (receiver-bound-calls Case 1): the file's namespace
 * import edges name the target module, and the target module's own local
 * module-scope bindings name its members. `utils.compare` and `utils.compare()`
 * disagreeing about what `utils` is would be the anomaly.
 *
 * The same three guards Case 1 applies, for the same reasons:
 *   - a LOCAL declaration shadowing the handle suppresses the resolution
 *     (`isNamespaceNameShadowed`) — `fn f(utils: Decoy) { register(utils.compare) }`
 *     names the parameter's member, and resolving through the import would be a
 *     wrong edge rather than a missing one;
 *   - a locally declared member wins, and a name the target file merely IMPORTED
 *     counts only when the provider says its imports ARE its exports
 *     (`ScopeResolver.namespaceExportsIncludeImportedNames`). That opt-in is not
 *     a detail to skip: a Zig HUB — a file made only of re-exports, ghostty's
 *     `src/terminal/`, tigerbeetle's `stdx` — declares nothing, so requiring a
 *     local declaration declines every member reached through one. `hub.fn()`
 *     resolves and `register(hub.fn)` would not, and one name would mean two
 *     things depending on whether a `(` followed it. In languages that do not
 *     opt in, a module's imports are not its exports and this stays closed;
 *   - two distinct defs under one name resolve NOTHING. Never guess a namespace
 *     member — the whole point of reading the written receiver is precision.
 *
 * `CALL_TARGET_TYPES` gates the answer for the same reason the class path needs
 * it: `utils.DEFAULT_PORT` is a module-scope binding too, and a registration
 * table full of constants must keep emitting nothing.
 */
function findNamespaceValueRefTarget(
  site: ReferenceSite,
  filePath: string,
  receiverName: string,
  scopes: ScopeResolutionIndexes,
  publishesImportedNames: boolean,
  namespaceOptions?: NamespaceTargetOptions,
): SymbolDefinition | 'owned' | undefined {
  const moduleScopeId = scopes.moduleScopes.get(filePath);
  if (moduleScopeId === undefined) return undefined;
  const targetFiles =
    collectNamespaceTargets({ moduleScope: moduleScopeId }, scopes, {
      ...namespaceOptions,
      inScope: site.inScope,
      position: site.atRange,
    }).get(receiverName) ?? [];
  if (targetFiles.length === 0) return undefined;
  if (
    isNamespaceNameShadowed(
      receiverName,
      site.inScope,
      scopes,
      namespaceOptions?.skipEnclosingClasses,
      site.atRange,
    )
  )
    return undefined;

  /** The unique callable `select` finds across every target file, or nothing. */
  const uniqueMember = (
    select: (moduleScope: ScopeId) => readonly BindingRef[],
  ): SymbolDefinition | undefined | 'ambiguous' => {
    let picked: SymbolDefinition | undefined;
    for (const targetFile of targetFiles) {
      const targetScopeId = scopes.moduleScopes.get(targetFile);
      if (targetScopeId === undefined) continue;
      for (const ref of select(targetScopeId)) {
        if (!CALL_TARGET_TYPES.has(ref.def.type)) continue;
        if (picked !== undefined && picked.nodeId !== ref.def.nodeId) return 'ambiguous';
        picked = ref.def;
      }
    }
    return picked;
  };

  // A locally declared member first — same precedence `findExportedDef` states
  // and `walkScopeChain` applies: what the target file DECLARED beats what it
  // merely re-published.
  const localRefs = (scope: ScopeId): readonly BindingRef[] =>
    (scopes.bindings.get(scope)?.get(site.name) ?? []).filter((ref) => ref.origin === 'local');
  const local = uniqueMember(localRefs);
  if (local === 'ambiguous') return 'owned';
  if (local !== undefined) return local;
  if (!publishesImportedNames) return 'owned';

  // PRECEDENCE IS DECIDED BEFORE THE TYPE GATE, not by it. `uniqueMember`
  // applies `CALL_TARGET_TYPES` while it selects, so a target file declaring a
  // NON-callable under this name answers `undefined` above and would otherwise
  // fall through to the published channel — publishing a re-exported callable
  // under a name the module's own declaration owns. `findExportedDef` does not
  // do that: it returns any local def it finds and lets its caller's type gate
  // reject it, so `findExportedDefIncludingImportedNames` never reaches the
  // imported names for a name the file declares. Same rule here, so `x.f` and
  // `x.f()` cannot disagree about which module owns the name.
  //
  // Providers that set `namespaceExportsIncludeImportedNames` can expose local
  // and published bindings under one name; a receiver can also bind more than
  // one target file. In either case, a local declaration owns the name even
  // when it is not callable. The guard is one `some` and the alternative
  // failure is a confident edge into the wrong module.
  const declaredLocally = targetFiles.some((targetFile) => {
    const targetScopeId = scopes.moduleScopes.get(targetFile);
    return targetScopeId !== undefined && localRefs(targetScopeId).length > 0;
  });
  if (declaredLocally) return 'owned';

  // Then a name the target file publishes but did not declare — the hub case.
  // `lookupBindingsAt`, not `scopes.bindings`, because a hub's module scope owns
  // no local binding for these names and the finalized/augmented channel is the
  // only place they exist; the same read `findExportedDefIncludingImportedNames`
  // does for the CALL form.
  const published = uniqueMember((scope) =>
    lookupBindingsAt(scope, site.name, scopes).filter(
      (ref) =>
        ref.origin === 'import' ||
        ref.origin === 'namespace' ||
        ref.origin === 'reexport' ||
        ref.origin === 'wildcard',
    ),
  );
  return published === 'ambiguous' || published === undefined ? 'owned' : published;
}

interface Assignment {
  readonly site: ReferenceSite;
  readonly def: SymbolDefinition | undefined;
  readonly loop?: Range;
}

interface OwnerAssignments {
  readonly writes: Assignment[];
  readonly resets?: readonly Range[];
  /** Every write points to a prefix shared by its straight-line segment. */
  readonly history: {
    defs: readonly SymbolDefinition[];
    count: number;
    allocation: number;
    cleared: boolean;
  }[];
  readonly ranks: Map<SymbolDefinition, number>;
  readonly cursors: Map<readonly unknown[], number>;
  /** Outermost loops in one execution body are equal or disjoint. */
  readonly loops: { range: Range; defs: Set<SymbolDefinition> }[];
  readonly defs: Map<string, SymbolDefinition>;
  readonly firstFile: string;
  readonly scope: ScopeId;
  readonly repeatableOwner: boolean;
  localInitializer?: true;
  observableDefs?: Set<SymbolDefinition>;
  ordered: boolean;
  consecutive: boolean;
  /** Distinct functions available through this receiver and the generic key together. */
  candidateCount: number;
}

function makeExecutionScopeLookup(scopes: ScopeResolutionIndexes): (id: ScopeId) => ScopeId {
  const cache = new Map<ScopeId, ScopeId>();
  return (id) => {
    const known = cache.get(id);
    if (known !== undefined) return known;
    const path: ScopeId[] = [];
    let scope = scopes.scopeTree.getScope(id);
    // An object initializer runs in the surrounding body. A method or
    // callback inside the literal still has its own function scope.
    while (
      (scope?.kind === 'Block' || scope?.kind === 'Object') &&
      scope.parent &&
      !cache.has(scope.id)
    ) {
      path.push(scope.id);
      scope = scopes.scopeTree.getScope(scope.parent);
    }
    const body = scope ? (cache.get(scope.id) ?? scope.id) : id;
    for (const block of path) cache.set(block, body);
    cache.set(id, body);
    return body;
  };
}

function compareSite(left: ReferenceSite, right: ReferenceSite): number {
  return left.atRange.endLine - right.atRange.endLine || left.atRange.endCol - right.atRange.endCol;
}

function rangeContains(outer: Range, inner: Range): boolean {
  const startsInside =
    outer.startLine < inner.startLine ||
    (outer.startLine === inner.startLine && outer.startCol <= inner.startCol);
  const endsInside =
    outer.endLine > inner.endLine ||
    (outer.endLine === inner.endLine && outer.endCol >= inner.endCol);
  return startsInside && endsInside;
}

function endsBefore(range: Range, call: Range): boolean {
  return (
    range.endLine < call.startLine ||
    (range.endLine === call.startLine && range.endCol <= call.startCol)
  );
}

function compareStart(a: Range, b: Range): number {
  return a.startLine - b.startLine || a.startCol - b.startCol;
}

function rangeKey(range: Range): string {
  return range.startLine + ':' + range.startCol;
}

function indexLoopChildren(file: ParsedFile): Map<string, Range[]> {
  const children = new Map<string, Range[]>();
  for (const { parent, child } of file.propertyLoopChildren ?? []) {
    const key = rangeKey(parent);
    const siblings = children.get(key);
    if (siblings) siblings.push(child);
    else children.set(key, [child]);
  }
  for (const siblings of children.values()) {
    if (siblings.some((r, i) => i > 0 && compareStart(siblings[i - 1], r) > 0))
      siblings.sort(compareStart);
  }
  return children;
}

type DispatchOwner = Pick<SymbolDefinition, 'nodeId'> &
  Partial<
    Pick<
      SymbolDefinition,
      | 'type'
      | 'filePath'
      | 'nameRange'
      | 'declarationRange'
      | 'freshObject'
      | 'freshObjectLoop'
      | 'propertyOwnerOrigin'
    >
  >;

/** Function parameters need only a lexical registration identity; they are
 * not graph definitions and their runtime objects may outlive this invocation. */
function dispatchOwner(
  site: ReferenceSite,
  name: string,
  scopes: ScopeResolutionIndexes,
): DispatchOwner | undefined {
  // Position indexes also admit a block's closing boundary. The receiver of
  // `}box.run()` belongs to the enclosing scope after all completed blocks.
  let scope = site.inScope;
  let block = scopes.scopeTree.getScope(scope);
  while (block?.kind === 'Block' && block.parent && endsBefore(block.range, site.atRange)) {
    scope = block.parent;
    block = scopes.scopeTree.getScope(scope);
  }
  let parameter: DispatchOwner | undefined;
  let classOwner: SymbolDefinition | undefined;
  const definition = findValueBindingInScope(scope, name, scopes, (claim) => {
    if (claim.scope && claim.claims.length && claim.claims.every((entry) => entry.isParameter)) {
      parameter = { nodeId: 'parameter:' + claim.scope.id + '\0' + name };
    } else if (claim.bindings.some(({ def }) => def.type === 'Class')) {
      classOwner = claimedClassValue(
        lookupNameClaim(scope, name, scopes, { purpose: 'value', position: site.atRange }),
        name,
        scopes,
      );
    }
  });
  if (classOwner) return classOwner;
  if (definition || parameter) return definition ?? parameter;
  // A published, mutable member can still hold its initializer. Only join
  // the same receiver and key to the immediately preceding, definite write.
  const rhs =
    site.kind === 'value-ref'
      ? site.propertyOwner?.straightLine && site.atRange
      : site.precedingMemberWrite;
  if (
    !rhs ||
    !declaredNamespaceValue(name, site.propertyKey ?? site.name, scope, scopes, site.atRange)
  )
    return;
  return { nodeId: 'published:' + scope + '\0' + name + '\0' + rangeKey(rhs) };
}

function dispatchOwnerKey(owner: DispatchOwner): string {
  return owner.propertyOwnerOrigin
    ? 'receiver:' + owner.filePath + ':' + rangeKey(owner.propertyOwnerOrigin)
    : owner.nodeId;
}

function makeOwnerAssignments(
  owner: DispatchOwner,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
  filePath: string,
  resets: ReadonlyMap<string, Range[]>,
): OwnerAssignments {
  const body = scopes.scopeTree.getScope(scope);
  const declaration = owner.propertyOwnerOrigin ?? owner.nameRange ?? owner.declarationRange;
  // A call can observe a write from an earlier invocation on a shared owner.
  const repeatableOwner =
    body?.kind !== 'Module' &&
    (owner.freshObject !== true ||
      body === undefined ||
      declaration === undefined ||
      owner.filePath !== filePath ||
      !rangeContains(body.range, declaration));
  return {
    repeatableOwner,
    resets:
      owner.freshObject && owner.filePath === filePath && declaration
        ? resets.get(rangeKey(declaration))
        : undefined,
    writes: [],
    history: [],
    ranks: new Map(),
    cursors: new Map(),
    loops: [],
    defs: new Map(),
    firstFile: filePath,
    scope,
    ordered: true,
    consecutive: false,
    candidateCount: 0,
  };
}

function effectiveLoop(
  group: OwnerAssignments,
  owner: DispatchOwner,
  file: ParsedFile,
  site: ReferenceSite,
  children: ReadonlyMap<string, Range[]>,
): Range | undefined {
  const loop = site.propertyOwner?.loop;
  const allocation = owner.freshObjectLoop;
  if (!loop || !allocation || owner.filePath !== file.filePath || !rangeContains(loop, allocation))
    return loop;
  // The allocating loop gives the receiver a different identity every time.
  // Only a nested loop containing this write can carry it to an earlier call.
  const inside = children.get(rangeKey(allocation));
  if (!inside) return undefined;
  const i = partitionPoint(group, inside, (range) => endsBefore(range, site.atRange));
  const child = inside[i];
  return child && rangeContains(child, site.atRange) ? child : undefined;
}

/** Only suppress callable flow for the receiver whose writes we resolved.
 * A field copied onto another object can share the key and execution scope. */
function collectHandledMemberCells(
  file: ParsedFile,
  resolved: ReadonlyMap<string, string> | undefined,
  executionScope: (scope: ScopeId) => ScopeId,
  scopes: ScopeResolutionIndexes,
  handled: Map<string, Set<string>>,
): void {
  if (!resolved?.size) return;
  const indirect: CallableFlowOperand[] = [];
  for (const fact of file.callableFlowSites ?? []) {
    if (fact.kind !== 'seed' && fact.kind !== 'copy') continue;
    const source = fact.kind === 'seed' ? fact.targetRange : fact.source.atRange;
    const owner = resolved.get(rangeKey(source));
    if (owner === undefined) {
      indirect.push(fact.destination);
      continue;
    }
    const cell = memberCell(executionScope(fact.destination.inScope), fact.destination.name);
    const owners = handled.get(cell) ?? new Set<string>();
    owners.add(owner);
    handled.set(cell, owners);
  }
  for (const destination of indirect) {
    const cell = memberCell(executionScope(destination.inScope), destination.name);
    const owners = handled.get(cell);
    if (!owners) continue;
    const owner = memberDestinationOwner(destination, scopes);
    // If the binding is ambiguous, keep callable flow for the entire cell.
    if (owner) owners.delete(dispatchOwnerKey(owner));
    else handled.delete(cell);
  }
}

function memberDestinationOwner(destination: CallableFlowOperand, scopes: ScopeResolutionIndexes) {
  const { expressionKind, qualifiedName, name, inScope } = destination;
  if (expressionKind !== 'bound-member' || !qualifiedName?.endsWith('.' + name)) return;
  return findValueBindingInScope(inScope, qualifiedName.slice(0, -name.length - 1), scopes);
}

function memberCell(scope: ScopeId, name: string): string {
  return scope + '\0' + name;
}

function indexReceiverResets(file: ParsedFile): Map<string, Range[]> {
  const resets = new Map<string, Range[]>();
  for (const { declaration, write } of file.propertyOwnerResets ?? []) {
    const key = rangeKey(declaration);
    const entries = resets.get(key);
    if (entries) entries.push(write);
    else resets.set(key, [write]);
  }
  // Redeclaration initializers and assignment expressions can arrive in separate source-ordered runs.
  for (const entries of resets.values()) {
    if (entries.some((range, i) => i > 0 && compareStart(entries[i - 1], range) > 0))
      entries.sort(compareStart);
  }
  return resets;
}

/** Each unconditional literal rebind starts a different receiver lifetime. The
 * same postings serve every key written through this binding. */
function allocationAt(group: OwnerAssignments, range: Range): number {
  return group.resets
    ? partitionPoint(group, group.resets, (reset) => endsBefore(reset, range))
    : 0;
}

/** The replacement becomes observable only after its initializer finishes.
 * Anchor the history at that boundary and keep the original reference span. */
function assignmentSite(
  group: OwnerAssignments,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
) {
  if (!group.resets?.length) return site;
  const literal = scopes.scopeTree.getScope(site.inScope);
  if (literal?.kind !== 'Object') return site;
  const reset = group.resets[allocationAt(group, site.atRange)];
  if (
    !reset ||
    compareStart(reset, literal.range) !== 0 ||
    reset.endLine !== literal.range.endLine ||
    reset.endCol !== literal.range.endCol
  )
    return site;
  group.localInitializer = true;
  return { ...site, atRange: { ...reset, startLine: reset.endLine, startCol: reset.endCol } };
}

function indexAssignmentHistory(group: OwnerAssignments): void {
  for (const def of group.defs.values()) group.ranks.set(def, group.ranks.size);
  // Providers normally emit in source order. Only sort out-of-order captures.
  if (group.writes.some((w, i, all) => i > 0 && compareSite(all[i - 1].site, w.site) > 0)) {
    group.writes.sort((a, b) => compareSite(a.site, b.site));
  }
  group.consecutive = group.writes.every(
    (write, i) => i === 0 || write.site.propertyOwner?.straightLine === 'consecutive',
  );
  if (group.repeatableOwner) {
    indexObservableAssignments(group);
    if (!group.writes.some(isDefiniteClear)) return;
  }
  indexLocalAssignments(group);
}

function indexObservableAssignments(group: OwnerAssignments): void {
  // A directly following write of another known function leaves no call
  // between the registrations. Other writes can survive an earlier invocation.
  group.observableDefs = new Set();
  for (const [i, write] of group.writes.entries()) {
    if (write.def && group.writes[i + 1]?.site.propertyOwner?.straightLine !== 'consecutive') {
      group.observableDefs.add(write.def);
    }
  }
}

function isDefiniteClear(write: Assignment): boolean {
  return !write.def && !!write.site.propertyOwner?.straightLine;
}

function indexLocalAssignments(group: OwnerAssignments): void {
  let allocation = 0;
  let cleared = false;
  let defs: SymbolDefinition[] = [];
  const seen = new Set<SymbolDefinition>();
  for (const write of group.writes) {
    const atWrite = allocationAt(group, write.site.atRange);
    if (write.site.propertyOwner?.straightLine || atWrite !== allocation) {
      allocation = atWrite;
      defs = [];
      seen.clear();
    }
    if (write.def && !seen.has(write.def)) {
      seen.add(write.def);
      defs.push(write.def);
    }
    cleared ||= isDefiniteClear(write);
    group.history.push({ defs, count: defs.length, allocation, cleared });
    if (write.def && write.loop) indexLoopAssignment(group, write.loop, write.def);
  }
}

function indexLoopAssignment(group: OwnerAssignments, range: Range, def: SymbolDefinition): void {
  const last = group.loops.at(-1);
  if (last && compareStart(last.range, range) === 0) last.defs.add(def);
  else group.loops.push({ range, defs: new Set([def]) });
}

/** An intervening call could re-enter the writer. Narrow a shared read only
 * when the parser identified this receiver/key's exact, immediately preceding RHS. */
function precedingSharedTarget(
  group: OwnerAssignments,
  call: ReferenceSite,
): SymbolDefinition | undefined {
  const expected = call.precedingMemberWrite;
  if (!expected) return;
  const end = partitionPoint(group, group.writes, ({ site }) =>
    endsBefore(site.atRange, call.atRange),
  );
  const prior = group.writes[end - 1];
  const range = prior?.site.atRange;
  if (
    range &&
    compareStart(range, expected) === 0 &&
    range.endLine === expected.endLine &&
    range.endCol === expected.endCol
  )
    return prior.def;
}

function sharedReadTargets(group: OwnerAssignments, call: ReferenceSite, local: boolean) {
  if (!group.observableDefs) return;
  if (!local) return group.observableDefs;
  const direct = precedingSharedTarget(group, call);
  if (direct) return [direct];
  if (!group.history.length) return group.observableDefs;
}

function reachingAssignments(
  group: OwnerAssignments,
  call: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  executionScope: (id: ScopeId) => ScopeId,
): Iterable<SymbolDefinition> {
  if (!group.ordered || !group.defs.size) return group.defs.values();
  // Only build history after an eligible call has passed both limits.
  if (!group.ranks.size) indexAssignmentHistory(group);
  const local = group.scope === executionScope(call.inScope);
  const shared = sharedReadTargets(group, call, local);
  if (shared) return shared;
  if (!local && (!group.consecutive || group.scope !== scopes.moduleScopes.get(group.firstFile))) {
    // A consumer can run synchronously between module writes, even in another file.
    return group.defs.values();
  }
  const end = local
    ? partitionPoint(group, group.writes, ({ site }) => endsBefore(site.atRange, call.atRange))
    : group.writes.length;
  const reaching = new Set<SymbolDefinition>();
  const history = group.history[end - 1];
  if (group.observableDefs && !history?.cleared) return group.observableDefs;
  if (history && (!local || history.allocation === allocationAt(group, call.atRange))) {
    for (let i = 0; i < history.count; i++) reaching.add(history.defs[i]);
  }
  if (local) addLoopAssignments(group, call, reaching);
  if (reaching.size < 2) return reaching;
  if (reaching.size * 2 >= group.defs.size) {
    return Array.from(group.defs.values()).filter((def) => reaching.has(def));
  }
  return inRegistrationOrder([...reaching], group.ranks);
}

function addLoopAssignments(
  group: OwnerAssignments,
  call: ReferenceSite,
  reaching: Set<SymbolDefinition>,
): void {
  if (!group.loops.length) return;
  const next = partitionPoint(group, group.loops, ({ range }) => endsBefore(range, call.atRange));
  const loop = group.loops[next];
  if (loop && rangeContains(loop.range, call.atRange)) {
    for (const def of loop.defs) reaching.add(def);
  }
}

/** Preserve first-registration order without scanning unrelated registrations.
 * JS array indices are at most 32 bits. Small buckets have bounded sort cost. */
function inRegistrationOrder(
  defs: SymbolDefinition[],
  ranks: ReadonlyMap<SymbolDefinition, number>,
  shift = 24,
): SymbolDefinition[] {
  if (defs.length <= 32) return defs.sort((a, b) => ranks.get(a)! - ranks.get(b)!);
  const buckets: SymbolDefinition[][] = [];
  for (const def of defs) {
    const byte = (ranks.get(def)! >>> shift) & 255;
    buckets[byte] ??= [];
    buckets[byte].push(def);
  }
  const ordered: SymbolDefinition[] = [];
  for (const bucket of buckets) {
    if (!bucket) continue;
    for (const def of shift > 0 ? inRegistrationOrder(bucket, ranks, shift - 8) : bucket)
      ordered.push(def);
  }
  return ordered;
}

/** Preserve generic-first edge order. Only mixed sites need a membership check. */
function mergedTargets(
  generic: ReadonlyMap<string, SymbolDefinition> | undefined,
  owned: Iterable<SymbolDefinition> | undefined,
): Iterable<SymbolDefinition> {
  if (!generic) return owned ?? [];
  if (!owned) return generic.values();
  return uniqueTargets(generic, owned);
}

function* uniqueTargets(
  generic: ReadonlyMap<string, SymbolDefinition>,
  owned: Iterable<SymbolDefinition>,
): Iterable<SymbolDefinition> {
  yield* generic.values();
  for (const def of owned) if (!generic.has(def.nodeId)) yield def;
}

function indexBoundedOwner(
  group: OwnerAssignments,
  key: string,
  generic: ReadonlyMap<string, SymbolDefinition> | undefined,
  skippedKeys: Set<string>,
): void {
  if (group.defs.size > MAX_PROPERTY_DISPATCH_FANOUT) skippedKeys.add(key);
  let unionSize = generic?.size ?? 0;
  for (const id of group.defs.keys()) if (!generic?.has(id)) unionSize++;
  group.candidateCount = unionSize;
}

export interface PropertyDispatchOptions extends NamespaceTargetOptions {
  readonly separateStaticAndInstanceMethods?: boolean;
  readonly boundCalls?: ReturnType<NonNullable<ScopeResolver['resolveBoundPropertyCalls']>>;
  /** Full call ranges that already resolved to a callable. */
  readonly resolvedCallSites?: ReadonlySet<string>;
  /** Values, namespaces and types supplied by the host or standard library. */
  readonly externalReceiverNames?: ReadonlySet<string>;
  readonly declaredReceiverType?: ScopeResolver['declaredReceiverType'];
  readonly callableValueFilter?: ScopeResolver['callableValueFilter'];
  /** A program-visible declaration that can replace the host receiver. */
  readonly hasGlobalReceiver?: (caller: ParsedFile, name: string) => boolean;
}

const registrationEvidence = {
  reason: 'property-dispatch',
  confidence: PROPERTY_DISPATCH_CONFIDENCE,
};

function propertyCallEvidence(bound: ReadonlyMap<string, SymbolDefinition> | undefined) {
  if (!bound) return registrationEvidence;
  const confidence =
    bound.size === 1
      ? EdgeConfidence.singleCallableValueTarget
      : EdgeConfidence.multipleCallableValueTargets;
  return { reason: 'callable-value-flow', confidence };
}

interface DispatchOrigin {
  readonly rawName: string;
  /** Omitted for a declared type whose lexical bindings the provider checked. */
  readonly declaredAtScope?: ScopeId;
}

// A binding inferred from a named value can identify itself. It still
// denotes an explicit local even when that value supplied a self type.
function implicitSelfType(binding: TypeRef | undefined, name: string) {
  return (
    binding?.source === 'self' && (binding.lookupPurpose !== 'value' || binding.rawName !== name)
  );
}

/**
 * A computed owner can dispatch through a bound receiver or local factory.
 * Return null for an opaque expression. For an inferred local, check the
 * originating receiver at its declaration, where the host name can be shadowed.
 */
function dispatchOrigin(
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  options: PropertyDispatchOptions | undefined,
  model: SemanticModel,
): DispatchOrigin | null | undefined {
  const name = site.propertyOwner?.name ?? site.explicitReceiver?.name;
  if (name === undefined) return;
  const chain = name === '' ? decodeReceiverChain(site.receiverChain) : undefined;
  if (chain?.truncated) return null;
  const base =
    name || chain?.baseReceiverName || stripCallParens(site.explicitReceiver?.name ?? '');
  if (!base) return null;
  const claim = lookupNameClaim(site.inScope, base, scopes, {
    position: site.atRange,
    purpose: 'value',
  });
  const binding = claim.typeBinding;
  // A later assignment can replace an inferred type. When lexical lookup
  // rejected its range, the old declaration cannot identify this value.
  const write = !binding && claim.scope?.typeBindings.get(base)?.bindingRange;
  if (
    (write &&
      endsBefore(write, site.atRange) &&
      claim.bindings.some(
        ({ declarationRange }) => declarationRange && endsBefore(declarationRange, write),
      )) ||
    declaresStaticMethod(claim, base, site, model, scopes)
  )
    return null;
  if (
    name === '' &&
    !chain &&
    base === site.explicitReceiver?.name &&
    !implicitSelfType(binding, base)
  )
    return null;
  if (unrelatedRegistration(claim, chain?.steps[0], scopes)) return null;
  if (name === '' && !binding && claim.status !== 'resolved') {
    // Host methods can return an application value. Match the qualified
    // result exactly, just as for an assignment of the same expression.
    const first = chain?.steps[0];
    if (first?.kind !== 'call' || !options?.externalReceiverNames?.has(base)) return null;
    return { rawName: base + '.' + first.name, declaredAtScope: site.inScope };
  }
  return declaredOrigin(binding, chain?.steps, site, scopes, options);
}

/** An unselected static method can have been replaced. Only a write to
 * this receiver can associate a callback with that declaration. */
function declaresStaticMethod(
  claim: ReturnType<typeof lookupNameClaim>,
  base: string,
  site: ReferenceSite,
  model: SemanticModel,
  scopes: ScopeResolutionIndexes,
) {
  if (site.receiverChain || !claim.bindings.some(({ def }) => def.type === 'Class')) return false;
  const owner = claimedClassValue(claim, base, scopes);
  if (!owner) return false;
  for (const id of [owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)]) {
    for (const method of model.methods.lookupAllByOwner(id, site.name)) {
      const range = method.declarationRange;
      if (!range) continue;
      const key = makeScopeId({ filePath: method.filePath, range, kind: 'Function' });
      if (scopes.scopeTree.getScope(key)?.lookupPolicy?.ownsClassStaticReceiver) return true;
    }
    if (model.fields.lookupFieldByOwner(id, site.name)) return false;
  }
  return false;
}

function declaredOrigin(
  binding: TypeRef | undefined,
  steps: readonly MixedChainStep[] | undefined,
  site: ReferenceSite,
  scopes: ScopeResolutionIndexes,
  options: PropertyDispatchOptions | undefined,
): DispatchOrigin | null | undefined {
  if (!binding || binding.source === 'assignment-inferred') return binding;
  const inferred = binding.source === 'constructor-inferred';
  if (!inferred && binding.source !== 'annotation' && binding.source !== 'parameter-annotation')
    return;
  const rawName =
    options?.externalReceiverNames &&
    options.declaredReceiverType?.(binding, steps, scopes, options.externalReceiverNames, site);
  if (rawName === null) return null;
  if (rawName) return { rawName };
  if (inferred) return binding;
}

// A registration requires evidence connecting the receiver to its owner.
// A fresh allocation or an opaque field cannot supply that by name alone.
function unrelatedRegistration(
  claim: ReturnType<typeof lookupNameClaim>,
  step: MixedChainStep | undefined,
  scopes: ScopeResolutionIndexes,
) {
  if (step?.kind === 'field') return opaqueFieldBase(claim, scopes);
  return (
    step?.kind === 'call' && !claim.typeBinding && claim.bindings.some(({ def }) => def.freshObject)
  );
}

/** Follow simple aliases only. A cycle or a longer chain carries no identity. */
function opaqueFieldBase(
  claim: ReturnType<typeof lookupNameClaim>,
  scopes: ScopeResolutionIndexes,
) {
  for (let depth = 0; depth < 8; depth++) {
    const binding = claim.typeBinding;
    if (binding?.source !== 'assignment-inferred') {
      return (
        !binding &&
        (claim.status !== 'resolved' ||
          claim.bindings.every(
            ({ def }) => !def.freshObject && (def.type === 'Variable' || def.type === 'Const'),
          ))
      );
    }
    claim = lookupNameClaim(binding.declaredAtScope, binding.rawName, scopes, { purpose: 'value' });
    if (claim.claims.some((entry) => entry.isParameter)) return true;
  }
  return true;
}

/**
 * Always check local bindings per call. Only the conservative fallback for
 * providers without program boundaries can cache by receiver name alone.
 */
function isUnshadowedGlobalReceiver(
  origin: DispatchOrigin | undefined,
  site: ReferenceSite,
  caller: ParsedFile,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  options: PropertyDispatchOptions | undefined,
  fileScopeDeclared: Map<string, boolean>,
): boolean {
  const receiver = origin?.rawName ?? site.explicitReceiver?.name;
  if (!receiver || options?.externalReceiverNames?.has(receiver) !== true) return false;
  const name = receiver.split('.', 1)[0];
  const scope = origin ? origin.declaredAtScope : site.inScope;
  if (scope && lookupNameClaim(scope, name, scopes).status !== 'absent') return false;
  if (options.hasGlobalReceiver) return !options.hasGlobalReceiver(caller, name);
  let declared = fileScopeDeclared.get(name);
  if (declared === undefined) {
    declared = parsedFiles.some(
      (file) => lookupNameClaim(file.moduleScope, name, scopes).status !== 'absent',
    );
    fileScopeDeclared.set(name, declared);
  }
  return !declared;
}

export function emitPropertyDispatchCalls(
  graph: KnowledgeGraph,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
  model: SemanticModel,
  calleeIdSink?: CalleeIdSink,
  /**
   * `ScopeResolver.namespaceExportsIncludeImportedNames`, forwarded rather than
   * re-derived. The pass names no language; it asks the provider the same
   * question `receiver-bound-calls` asks before resolving a namespace member,
   * so the CALL and the REGISTRATION forms of `hub.fn` cannot disagree.
   */
  publishesImportedNames = false,
  namespaceOptions?: PropertyDispatchOptions,
  recordSourceBinding?: SourceBindingRecorder,
  recordHandledCall?: (filePath: string, site: ReferenceSite) => void,
): {
  usesEmitted: number;
  callsEmitted: number;
  skippedKeys: number;
  skippedKeyNames: readonly string[];
  skippedEdgePairs: number;
} {
  const seen = new Set<string>();
  const fileScopeDeclared = new Map<string, boolean>();
  let usesEmitted = 0;
  const executionScope = makeExecutionScopeLookup(scopes);

  // Sweep 1 — resolve every value-ref site: emit the USES registration edge
  // and index dispatchable registrations by property key.
  const registrations = new Map<string, Map<string, SymbolDefinition>>();
  const bound = namespaceOptions?.boundCalls;
  // Assignment registrations (`api.k = fn`) know their object, so they are
  // indexed by key AND owner declaration and only dispatch through a receiver
  // that binds that same declaration. Two objects sharing a key stay apart.
  const handledCells = new Map<string, Set<string>>();
  const ownedRegistrations = new Map<string, Map<string, OwnerAssignments>>();
  for (const parsed of parsedFiles) {
    const loopChildren = indexLoopChildren(parsed);
    const resets = indexReceiverResets(parsed);
    const resolved =
      recordHandledCall && parsed.callableFlowSites?.length ? new Map<string, string>() : undefined;
    for (const site of parsed.referenceSites) {
      if (site.kind !== 'value-ref') continue;
      const def = site.propertyOwner?.unknownValue
        ? undefined
        : resolveValueRefTarget(
            site,
            parsed.filePath,
            scopes,
            model,
            publishesImportedNames,
            namespaceOptions,
            recordSourceBinding,
          );
      if (
        def !== undefined &&
        tryEmitEdge(graph, scopes, nodeLookup, site, def, VALUE_REF_EDGE_REASON, seen)
      )
        usesEmitted++;

      if (site.propertyKey === undefined) continue;
      const propertyOwner = site.propertyOwner ?? bound?.privateRegistrations.get(site);
      if (propertyOwner !== undefined) {
        // An owner this index cannot name is ambiguous: keep the USES edge but
        // do not dispatch, rather than fan out to every call of the key.
        if (!propertyOwner.name) continue;
        const owner = dispatchOwner(site, propertyOwner.name, scopes);
        if (owner === undefined) continue;
        let byOwner = ownedRegistrations.get(site.propertyKey);
        if (byOwner === undefined) {
          byOwner = new Map();
          ownedRegistrations.set(site.propertyKey, byOwner);
        }
        const scope = executionScope(site.inScope);
        const id = dispatchOwnerKey(owner);
        let group = byOwner.get(id);
        if (!group) {
          group = makeOwnerAssignments(owner, scope, scopes, parsed.filePath, resets);
          byOwner.set(id, group);
        }
        if (group.scope !== scope) group.ordered = false;
        if (
          owner.freshObject &&
          owner.declarationRange &&
          rangeContains(owner.declarationRange, site.atRange)
        )
          group.localInitializer = true;
        const write = {
          site: assignmentSite(group, site, scopes),
          def,
          loop: effectiveLoop(group, owner, parsed, site, loopChildren),
        };
        group.writes.push(write);
        if (def) {
          group.defs.set(def.nodeId, def);
          resolved?.set(rangeKey(site.nameRange ?? site.atRange), id);
        }
        continue;
      }
      if (def === undefined) continue;
      let byDef = registrations.get(site.propertyKey);
      if (byDef === undefined) {
        byDef = new Map<string, SymbolDefinition>();
        registrations.set(site.propertyKey, byDef);
      }
      byDef.set(def.nodeId, def);
    }
    collectHandledMemberCells(parsed, resolved, executionScope, scopes, handledCells);
  }

  // Keep a bounded sample of dropped names in the diagnostic (#2522).
  const skippedKeys = new Set<string>();
  for (const [key, defs] of registrations) {
    if (defs.size > MAX_PROPERTY_DISPATCH_FANOUT) skippedKeys.add(key);
  }
  // Owned registrations fan out only to one owner's functions, so the same cap
  // applies per owner and key: many objects may share a key, but one object
  // with too many functions under it is dropped like a promiscuous key.
  for (const [key, byOwner] of ownedRegistrations) {
    for (const group of byOwner.values()) {
      indexBoundedOwner(
        group,
        key,
        group.localInitializer ? undefined : registrations.get(key),
        skippedKeys,
      );
    }
  }

  // Preserve ordered coverage for the callable-flow cell when its only
  // writes occur after the already resolved call. No pairs are emitted.
  function resolvedCoverage(
    filePath: string,
    site: ReferenceSite,
    receiver: DispatchOwner | undefined,
    owned: OwnerAssignments | undefined,
    calleeCapture: CalleeIdCaptureCtx | undefined,
  ) {
    if (!owned?.ordered || owned.scope !== executionScope(site.inScope)) return;
    if (
      owned.writes.every((write) => !write.loop && endsBefore(site.atRange, write.site.atRange))
    ) {
      return { filePath, site, receiver, generic: undefined, owned, pairs: 0, calleeCapture };
    }
  }

  function hidesClassAssignment(member: SymbolDefinition) {
    const id = resolveDefGraphId(member.filePath, member, nodeLookup);
    // Only a proven instance member can be skipped during class lookup.
    return id === undefined || graph.getNode(id)?.properties.isStatic !== false;
  }

  function ownerAssignments(
    byOwner: ReadonlyMap<string, OwnerAssignments>,
    receiver: DispatchOwner,
    name: string,
  ) {
    const direct = byOwner.get(dispatchOwnerKey(receiver));
    if (direct || receiver.type !== 'Class') return direct;
    // An instance method or field cannot shadow an inherited class-side write.
    for (const id of [receiver.nodeId, ...scopes.methodDispatch.mroFor(receiver.nodeId)]) {
      const assigned = byOwner.get(id);
      if (assigned) return assigned;
      if (!namespaceOptions?.separateStaticAndInstanceMethods) {
        if (findOwnedMember(id, name, model)) return;
      } else if (
        model.methods.lookupAllByOwner(id, name).some(hidesClassAssignment) ||
        model.fields.lookupAllByOwner(id, name).some(hidesClassAssignment)
      )
        return;
    }
  }

  function registrationCount(
    site: ReferenceSite,
    receiver: DispatchOwner | undefined,
    group: OwnerAssignments | undefined,
    generic: ReadonlyMap<string, SymbolDefinition> | undefined,
  ) {
    if (generic) return group?.candidateCount ?? generic.size;
    if (receiver?.type === 'Class' && !site.precedingMemberWrite) return 0;
    return group?.defs.size ?? 0;
  }

  const classWrites = new Map<OwnerAssignments, Map<string, SymbolDefinition>>();
  function registrationTargets(
    group: OwnerAssignments,
    receiver: DispatchOwner | undefined,
    site: ReferenceSite,
  ) {
    if (receiver?.type !== 'Class') return reachingAssignments(group, site, scopes, executionScope);
    // The class may be changed by a computed write or a mutator without a
    // named registration. Only the immediate assignment proves its value.
    if (!site.precedingMemberWrite) return;
    let targets = classWrites.get(group);
    if (!targets) {
      targets = new Map();
      for (const { site: write, def } of group.writes) {
        // A literal's value runs in the enclosing body, even when its
        // reference belongs to the literal's own lexical scope.
        if (def) targets.set(selectedCallKey(executionScope(write.inScope), write.atRange), def);
      }
      classWrites.set(group, targets);
    }
    const direct = targets.get(
      selectedCallKey(executionScope(site.inScope), site.precedingMemberWrite),
    );
    if (direct) return [direct];
  }

  // The budget and emission walks must agree about which receivers can
  // dispatch. A resolved call or an unrelated owner costs no candidate pairs.
  function dispatchSite(
    parsed: ParsedFile,
    site: ReferenceSite,
    calleeCapture: CalleeIdCaptureCtx | undefined,
  ) {
    if (site.kind !== 'call' || site.callForm !== 'member') return undefined;
    let generic = registrations.get(site.name);
    const byOwner = ownedRegistrations.get(site.name);
    if (!generic && !byOwner) return undefined;
    const selected = namespaceOptions?.resolvedCallSites?.has(
      selectedCallKey(parsed.filePath, site.atRange),
    );
    const receiverName = site.propertyOwner?.name ?? site.explicitReceiver?.name;
    const ownerName = receiverName || site.explicitReceiver?.name;
    const receiver = byOwner && ownerName ? dispatchOwner(site, ownerName, scopes) : undefined;
    const owned = receiver && byOwner && ownerAssignments(byOwner, receiver, site.name);
    if (selected) return resolvedCoverage(parsed.filePath, site, receiver, owned, calleeCapture);
    const assignedClass = receiver?.type === 'Class' && owned;
    if (
      owned?.localInitializer ||
      assignedClass ||
      (generic &&
        ownerName &&
        declaredNamespaceValue(ownerName, site.name, site.inScope, scopes, site.atRange) !==
          undefined)
    )
      generic = undefined;
    const origin =
      receiverName === '' || (generic && namespaceOptions?.externalReceiverNames)
        ? dispatchOrigin(site, scopes, namespaceOptions, model)
        : undefined;
    if (
      origin === null ||
      isUnshadowedGlobalReceiver(
        origin,
        site,
        parsed,
        scopes,
        parsedFiles,
        namespaceOptions,
        fileScopeDeclared,
      )
    ) {
      // An assignment to this particular receiver still provides evidence.
      if (!owned) return undefined;
      generic = undefined;
    }
    // A namespace member can suppress generic registrations at this call site.
    const pairs = registrationCount(site, receiver, owned, generic);
    return { filePath: parsed.filePath, site, receiver, generic, owned, pairs, calleeCapture };
  }

  function* propertyDispatchSites() {
    if (!registrations.size && !ownedRegistrations.size && !bound?.calls.size) return;
    for (const parsed of parsedFiles) {
      const calleeCapture: CalleeIdCaptureCtx | undefined =
        calleeIdSink !== undefined ? { sink: calleeIdSink, filePath: parsed.filePath } : undefined;
      for (const site of parsed.referenceSites) {
        const targets = bound?.calls.get(site);
        const candidate = targets
          ? {
              filePath: parsed.filePath,
              site,
              receiver: undefined,
              owned: undefined,
              generic: targets,
              pairs: targets.size,
              calleeCapture,
            }
          : dispatchSite(parsed, site, calleeCapture);
        if (candidate) yield candidate;
      }
    }
  }

  const budget = propertyDispatchBudget();
  const pairsByKey = new Map<string, number>();
  if (budget !== null) {
    // Count before emitting so file order can never decide which callbacks
    // propagate. Sites already dropped by the fan-out cap cannot expand.
    for (const { site, pairs } of propertyDispatchSites()) {
      if (pairs > MAX_PROPERTY_DISPATCH_FANOUT) continue;
      pairsByKey.set(site.name, (pairsByKey.get(site.name) ?? 0) + pairs);
    }
  }

  let callsEmitted = 0;
  let skippedEdgePairs = 0;
  for (const {
    filePath,
    site,
    receiver,
    generic,
    owned,
    pairs,
    calleeCapture,
  } of propertyDispatchSites()) {
    if (
      receiver &&
      handledCells
        .get(memberCell(executionScope(site.inScope), site.name))
        ?.has(dispatchOwnerKey(receiver))
    )
      recordHandledCall?.(filePath, site);
    if (pairs === 0) continue;
    if (
      pairs > MAX_PROPERTY_DISPATCH_FANOUT ||
      (budget !== null && (pairsByKey.get(site.name) ?? 0) > budget)
    ) {
      skippedKeys.add(site.name);
      skippedEdgePairs += pairs;
      continue;
    }
    const ownedTargets = owned && registrationTargets(owned, receiver, site);
    // A registration cannot revive a target rejected at this invocation.
    const accepts = namespaceOptions?.callableValueFilter?.(site, filePath, scopes);
    const evidence = propertyCallEvidence(bound?.calls.get(site));
    for (const def of mergedTargets(generic, ownedTargets)) {
      if (accepts && !accepts(def)) continue;
      const ok = tryEmitEdge(
        graph,
        scopes,
        nodeLookup,
        site,
        def,
        evidence.reason,
        seen,
        evidence.confidence,
        false,
        calleeCapture,
      );
      if (ok) callsEmitted++;
    }
  }
  return {
    usesEmitted,
    callsEmitted,
    skippedKeys: skippedKeys.size,
    skippedEdgePairs,
    skippedKeyNames: Array.from(skippedKeys).slice(0, 20),
  };
}
