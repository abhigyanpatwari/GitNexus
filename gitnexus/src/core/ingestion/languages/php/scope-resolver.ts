/**
 * PHP `ScopeResolver` registered in `SCOPE_RESOLVERS` and consumed by
 * the generic `runScopeResolution` orchestrator (RFC #909 Ring 3 LANG-php).
 *
 * Third migration after Python and C#. See `pythonScopeResolver` for the
 * canonical shape.
 *
 * ## Circular-import avoidance
 *
 * The old PR had `php/scope-resolver.ts` importing `phpProvider` from
 * `../php.js` while `php.ts` imported `phpScopeResolver` from `./php/index.js`
 * — undefined at module load. The canonical fix (mirroring C#):
 *
 *   - `scope-resolver.ts` imports `phpProvider` from `../php.js` ✓
 *   - `php.ts` imports individual hook FUNCTIONS from `./php/index.js` ✗
 *
 * Node's ESM handles the cycle correctly because `phpProvider` is a named
 * export that is live-binding — by the time `phpScopeResolver` is first
 * read (lazily, at resolution time), `phpProvider` is fully initialized.
 */

import { indexPhpFluentArguments } from './fluent-arguments.js';
import {
  phpCallerPrivateOwners,
  phpCallScopes,
  phpMemberIsAccessible,
  phpUsingClasses,
} from './member-visibility.js';
import { collectTransitiveTraits, rememberDirectTraitUse } from './trait-use.js';
import {
  EdgeConfidence,
  SupportedLanguages,
  type ParsedFile,
  type ReferenceSite,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { decodeReceiverChain, hasRejectedIndexOperand } from '../../utils/receiver-chain-codec.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import {
  findReceiverTypeBinding,
  findUntypedReceiverBinder,
  isReceiverOwnedButUnbound,
  populateClassOwnedMembers,
} from '../../scope-resolution/scope/walkers.js';
import type {
  ReceiverMemberResolution,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { GraphNodeLookup } from '../../scope-resolution/graph-bridge/node-lookup.js';
import {
  resolveCallerGraphId,
  resolveDefGraphId,
} from '../../scope-resolution/graph-bridge/ids.js';
import { narrowOverloadCandidates } from '../../scope-resolution/passes/overload-narrowing.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { phpProvider } from '../php.js';
import { phpArityCompatibility, phpMergeBindings } from './index.js';
import { resolvePhpStaticReceivers } from './static-receivers.js';
import {
  resolvePhpImportTargetInternal,
  resolvePhpImportBinding,
  clearPhpImportSpellings,
  loadPhpComposerConfig,
} from './import-target.js';
import { populatePhpNamespaceSiblings, getPhpNamespaceForFile } from './namespace-siblings.js';
import {
  asciiLowerCase,
  resolvePhpQualifiedCallee,
  resolvePhpQualifiedFreeCall,
} from './qualified-function.js';

/**
 * PHP MRO builder — extends the generic EXTENDS-only MRO with trait-use
 * relationships encoded as IMPLEMENTS edges.
 *
 * PHP trait-use (`use TraitName;` inside a class body) is recorded in the
 * graph as an IMPLEMENTS edge from the using class to the Trait node. The
 * generic `buildMro` only walks EXTENDS edges, so trait methods are invisible
 * to the MRO-based dispatch index. This variant:
 *
 *   1. Runs the generic `buildMro` (EXTENDS edges, Class defs only).
 *   2. Indexes Trait defs from `parsedFiles` alongside Class defs.
 *   3. Walks IMPLEMENTS edges; for each edge whose target resolves to a
 *      Trait DefId, prepends that Trait DefId to the source class's MRO.
 *
 * Trait methods are searched BEFORE parent-class methods (PHP semantics:
 * a trait method shadows the parent-class method but is overridden by the
 * using class's own methods).
 */
/**
 * PHP free-call visibility check for `pickUniqueGlobalCallable`. Returns
 * true when the candidate function is reachable from the caller's PHP
 * namespace context, false when the cross-namespace bridge would be a
 * false positive (e.g., `\App\Utils\format` is not visible from `\App`
 * without an explicit `use function App\Utils\format;`).
 *
 * Rules (PHP semantics):
 *   1. Same-namespace candidates are always visible.
 *   2. Global-namespace candidates (no namespace prefix) are visible from
 *      every caller — PHP's global fallback for functions/constants.
 *   3. Candidates in a different namespace are visible only when the
 *      caller has a `use function` import that matches the candidate's
 *      fully-qualified name.
 */
function phpIsCallableVisibleFromCaller(ctx: {
  callerParsed: ParsedFile;
  candidate: SymbolDefinition;
}): boolean {
  const { callerParsed, candidate } = ctx;
  const callerNs = getPhpNamespaceForFile(callerParsed.filePath);
  const candNs = getPhpNamespaceForFile(candidate.filePath);

  // Global-namespace candidate: PHP falls back to global for functions
  // and constants when the local namespace doesn't define them.
  if (candNs === '') return true;

  // Same-namespace: caller can see the candidate without an explicit use.
  if (candNs === callerNs) return true;

  // Cross-namespace: require an explicit `use function` import in the
  // caller's parsedImports that matches the candidate's fully-qualified
  // name. interpret.ts maps `use function Foo\bar` to a named import with
  // localName = 'bar' and targetRaw = 'Foo\\bar'.
  const candQualified =
    candidate.qualifiedName === undefined
      ? ''
      : candNs !== '' && !candidate.qualifiedName.includes('\\')
        ? `${candNs}\\${candidate.qualifiedName}`
        : candidate.qualifiedName;
  if (candQualified === '') return false;
  return callerParsed.parsedImports.some(
    (imp) =>
      imp.kind === 'named' &&
      imp.targetRaw.replace(/^\\+/, '') === candQualified.replace(/^\\+/, ''),
  );
}

/**
 * Compute the EXTENDS-only ancestor chain for every class — no trait
 * augmentation. PHP semantics: `parent::method()` walks this view so
 * that `parent::` resolves to the parent class's method, even when a
 * composed trait shadows the same name.
 *
 * Returns the same shape as `buildPhpMro` so callers can swap views
 * without changing dispatch logic. Just `buildMro` + `defaultLinearize`
 * — no trait IMPLEMENTS edge walk.
 */
function buildPhpExtendsOnlyMro(
  graph: KnowledgeGraph,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
): Map<string, string[]> {
  return buildMro(graph, parsedFiles, nodeLookup, defaultLinearize);
}

const DISPATCH_OWNER_TYPES = new Set(['Class', 'Trait', 'Interface']);
const PHP_MEMBER_REFERENCES = new Set(['call', 'read', 'write']);

const interfaceImplementorsByMro = new WeakMap<
  ReadonlyMap<string, readonly string[]>,
  ReadonlyMap<string, ReadonlySet<string>>
>();

function phpInterfaceImplementors(
  graph: KnowledgeGraph,
  defIds: ReadonlyMap<string, string>,
  inheritance: ReadonlyMap<string, readonly string[]>,
) {
  const implementors = new Map<string, Set<string>>();
  for (const edge of graph.iterRelationshipsByType('IMPLEMENTS')) {
    if (graph.getNode(edge.targetId)?.label !== 'Interface') continue;
    const iface = defIds.get(edge.targetId);
    const owner = defIds.get(edge.sourceId);
    if (!iface || !owner) continue;
    for (const contract of [iface, ...(inheritance.get(iface) ?? [])]) {
      const classes = implementors.get(contract) ?? new Set<string>();
      classes.add(owner);
      implementors.set(contract, classes);
    }
  }
  return implementors;
}

function buildPhpMro(
  graph: KnowledgeGraph,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
): Map<string, string[]> {
  // Step 1: run generic MRO (Class-only, EXTENDS-only).
  const mro = buildMro(graph, parsedFiles, nodeLookup, defaultLinearize);

  // Step 2: build a graphId → defId map for ALL class-like defs including Traits.
  // After the `isLinkableLabel` fix, Trait nodes are now indexed in nodeLookup.
  const defIdByGraphId = new Map<string, string>();
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) {
      if (!DISPATCH_OWNER_TYPES.has(def.type)) continue;
      const graphId = resolveDefGraphId(parsed.filePath, def, nodeLookup);
      if (graphId !== undefined) defIdByGraphId.set(graphId, def.nodeId);
    }
  }

  // Step 2b: build a Set of Trait defIds for O(1) trait-vs-interface checks.
  const traitDefIds = new Set<string>();
  for (const parsed of parsedFiles) {
    for (const def of parsed.localDefs) {
      if (def.type === 'Trait') traitDefIds.add(def.nodeId);
    }
  }

  // Step 3: collect direct trait-use edges (IMPLEMENTS where target is a Trait).
  // Maps class/trait defId → [traitDefId, ...] for direct `use TraitName;`.
  const directTraitUse = new Map<string, string[]>();
  for (const rel of graph.iterRelationshipsByType('IMPLEMENTS')) {
    const sourceDefId = defIdByGraphId.get(rel.sourceId);
    if (sourceDefId === undefined) continue;
    const targetDefId = defIdByGraphId.get(rel.targetId);
    if (targetDefId === undefined) continue;
    if (!traitDefIds.has(targetDefId)) continue;

    let list = directTraitUse.get(sourceDefId);
    if (list === undefined) {
      list = [];
      directTraitUse.set(sourceDefId, list);
    }
    if (!list.includes(targetDefId)) list.push(targetDefId);
  }

  // Step 4: augment every class's MRO by prepending the traits used by
  // any class in its ancestor chain (transitively closed). PHP semantics:
  // a trait used by a parent class is also visible on the child, and a
  // trait-using-trait chain is flattened to a single ancestor set.
  //
  // For each class, walk its (already-computed) EXTENDS-based MRO and
  // collect all transitively-used traits via BFS — `trait A { use B; }
  // trait B { use C; } class X { use A; }` must include C in X's MRO.
  // Prepend them before the EXTENDS ancestors so the method dispatch
  // index finds trait methods before falling back to the parent class
  // hierarchy.
  for (const [classDefId, extendsMro] of mro) {
    const ancestorChain = [classDefId, ...extendsMro];
    const seeds: string[] = [];
    for (const ancestorId of ancestorChain) {
      for (const traitId of directTraitUse.get(ancestorId) ?? []) {
        seeds.push(traitId);
      }
    }
    const allTraits = collectTransitiveTraits(seeds, directTraitUse);

    if (allTraits.length > 0) {
      // Prepend traits before EXTENDS ancestors: own class's traits first,
      // then parent traits (in ancestor order). This ensures trait methods
      // are found before falling back to the inheritance chain.
      mro.set(classDefId, [...allTraits, ...extendsMro]);
    }
  }

  // Step 5: also insert Trait-only entries for classes that use traits
  // directly but have no EXTENDS parents (not in `mro` yet).
  for (const [classDefId, traits] of directTraitUse) {
    if (!mro.has(classDefId) && !traitDefIds.has(classDefId)) {
      // Class with no EXTENDS but with trait-use — add to MRO map.
      const allTraits = collectTransitiveTraits([...traits], directTraitUse);
      mro.set(classDefId, allTraits);
    }
  }

  rememberDirectTraitUse(mro, directTraitUse);
  interfaceImplementorsByMro.set(mro, phpInterfaceImplementors(graph, defIdByGraphId, mro));
  return mro;
}

function isPhpFallbackCall(site: ReferenceSite): boolean {
  if (site.kind !== 'call' || site.explicitReceiver === undefined) return false;
  const chain = decodeReceiverChain(site.receiverChain);
  return chain === undefined || (!chain.truncated && !hasRejectedIndexOperand(chain));
}

/**
 * Emit CALLS edges for PHP member-call sites whose receiver has no type
 * binding (e.g. `mixed`-typed parameters, untyped variables).
 *
 * PHP is dynamically typed: a parameter declared as `mixed` (or with no
 * type hint) cannot be resolved by the generic receiver-bound pass, which
 * requires a `TypeRef` in scope. This hook does a workspace-wide method
 * name lookup: when exactly one def in the workspace matches the called
 * method name, emit the CALLS edge.
 *
 * Only fires for sites that are NOT already in `handledSites`, whose
 * receiver is not owned-but-unbound (`isReceiverOwnedButUnbound`), has no
 * type binding in the scope chain, and whose walk did not stop at an untyped
 * binder (`findUntypedReceiverBinder`). Unique-name-match constraint avoids
 * false positives for common method names.
 */
function phpEmitUnresolvedReceiverEdges(
  graph: KnowledgeGraph,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
  handledSites: Set<string>,
  model: SemanticModel,
): number {
  let emitted = 0;
  const seen = new Set<string>();

  for (const parsed of parsedFiles) {
    for (const site of parsed.referenceSites) {
      if (!isPhpFallbackCall(site)) continue;

      const siteKey = `${parsed.filePath}:${site.atRange.startLine}:${site.atRange.startCol}`;
      if (handledSites.has(siteKey)) continue;

      // A scope that owns the receiver but has no type for it has said "no
      // type here" (a declined PHPDoc `@param`, see `phpScopeOwnsReceivers`):
      // a definitive negative, not a missing binding. The receiver pass
      // suppresses such a site and marks it handled; check it here too, so
      // this fallback does not depend on that pass having run first.
      const receiverBase = site.explicitReceiver.name.split('.', 1)[0]!;
      if (isReceiverOwnedButUnbound(site.inScope, receiverBase, scopes)) continue;

      // Only proceed when the receiver has NO type binding — it's unresolvable
      // by the generic pass. This is the `mixed` / unannotated case.
      const typeRef = findReceiverTypeBinding(site.inScope, site.explicitReceiver.name, scopes);
      if (typeRef !== undefined) continue;
      // No type is not the same as an unknown receiver. When a nearer scope
      // binds the name WITHOUT a type, the walk stopped there on purpose
      // (DART-11): that binder owns the receiver, so a workspace-unique method
      // name says nothing about what it holds. The receiver pass only records
      // that decline; it does not claim the site, so the stop is read here.
      if (
        findUntypedReceiverBinder(site.inScope, site.explicitReceiver.name, scopes, {
          position: site.atRange,
        }) !== undefined
      ) {
        continue;
      }

      // Workspace-wide lookup: collect all methods matching the called name.
      // Filter out defs with no qualifiedName (legacy parse stubs without full
      // metadata) and deduplicate by nodeId so reconcileOwnership double-registration
      // doesn't inflate the count.
      const allCandidates = model.methods.lookupMethodByName(site.name);
      const seen2 = new Set<string>();
      const candidates = allCandidates.filter((c) => {
        if (c.qualifiedName === undefined) return false;
        if (seen2.has(c.nodeId)) return false;
        seen2.add(c.nodeId);
        return true;
      });
      if (candidates.length !== 1) continue; // ambiguous or missing — skip

      const fnDef = candidates[0];
      if (fnDef === undefined) continue;

      // Apply arity narrowing — a unique method name match is not enough
      // when arity says the call is definitively incompatible (e.g., PHP
      // f(int $req, ...$rest) called with zero args). This prevents the
      // fallback from emitting edges that the receiver-bound pass already
      // rejected for arity reasons.
      if (narrowOverloadCandidates([fnDef], site.arity, site.argumentTypes).length === 0) {
        continue;
      }

      // Tighten the fallback further with an EXACT-required-arity gate
      // (Finding 8 / U4): the first-stage `narrowOverloadCandidates`
      // accepts any argCount in `min..max` (or `>= min` when variadic),
      // which over-emits 0.6-confidence edges for common method names
      // whose only workspace candidate has optional / defaulted params.
      // For the fallback path only, require argCount === required for
      // fixed-arity candidates. Variadic candidates keep the relaxed
      // `argCount >= required` semantics (already enforced by the first-
      // stage check, so no extra work here).
      const min = fnDef.requiredParameterCount;
      const hasVarArgs =
        fnDef.parameterTypes !== undefined &&
        fnDef.parameterTypes.some((t) => t === '...' || t.startsWith('...'));
      if (
        min !== undefined &&
        Number.isFinite(site.arity) &&
        site.arity >= 0 &&
        !hasVarArgs &&
        site.arity !== min
      ) {
        continue;
      }

      const callerGraphId = resolveCallerGraphId(site.inScope, scopes, nodeLookup);
      if (callerGraphId === undefined) continue;
      const tgtGraphId = resolveDefGraphId(fnDef.filePath, fnDef, nodeLookup);
      if (tgtGraphId === undefined) continue;

      handledSites.add(siteKey);
      const relId = `rel:CALLS:${callerGraphId}->${tgtGraphId}`;
      if (seen.has(relId)) continue;
      seen.add(relId);
      graph.addRelationship({
        id: relId,
        sourceId: callerGraphId,
        targetId: tgtGraphId,
        type: 'CALLS',
        confidence: EdgeConfidence.uniqueMethodNameFallback,
        reason: 'php-unresolved-receiver-fallback',
      });
      emitted++;
    }
  }
  return emitted;
}

/** The resolution of a member call or access among the `candidates` one owner declares. */
function resolvePhpMemberAt(
  candidates: readonly SymbolDefinition[],
  ownerId: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  excludeMember?: (member: SymbolDefinition) => boolean,
  scopeClassId?: string,
): ReceiverMemberResolution | undefined {
  if (!candidates.length) return undefined;
  const permitted = candidates.filter(
    (candidate) =>
      !excludeMember?.(candidate) &&
      phpMemberIsAccessible(candidate, ownerId, site.inScope, indexes, scopeClassId),
  );
  if (permitted.length === 0) return { kind: 'inapplicable', candidateIds: [] };
  const compatible =
    site.kind === 'call'
      ? narrowOverloadCandidates(permitted, site.arity, site.argumentTypes)
      : permitted;
  const [match] = compatible;
  if (compatible.length !== 1 || !match) {
    return { kind: 'ambiguous', candidateIds: compatible.map((def) => def.nodeId) };
  }
  if (site.kind === 'call' && phpMissingInheritedReturn(match, indexes)) {
    return {
      kind: 'inapplicable',
      candidateIds: [match.nodeId],
      detail: 'Override omits inherited native return type',
    };
  }
  return { kind: 'resolved', definition: match };
}

const foldedMethods = new WeakMap<
  ScopeResolutionIndexes,
  ReadonlyMap<string, readonly SymbolDefinition[]>
>();

/** The methods of each class by folded name: PHP calls `make()` by `MAKE()` too. */
function phpFoldedMethods(
  indexes: ScopeResolutionIndexes,
): ReadonlyMap<string, readonly SymbolDefinition[]> {
  const found = foldedMethods.get(indexes);
  if (found) return found;
  const methods = new Map<string, SymbolDefinition[]>();
  for (const def of indexes.defs.byId.values()) {
    if (!def.ownerId || def.type !== 'Method') continue;
    const key = def.ownerId + '\0' + phpMethodName(def);
    const sameName = methods.get(key);
    if (sameName) sameName.push(def);
    else methods.set(key, [def]);
  }
  foldedMethods.set(indexes, methods);
  return methods;
}

/** The members `ownerId` declares under `name`; only a method name ignores case. */
function phpMembersNamed(
  ownerId: string,
  name: string,
  kind: ReferenceSite['kind'],
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
): readonly SymbolDefinition[] {
  if (kind !== 'call') return model.fields.lookupAllByOwner(ownerId, name);
  const exact = model.methods.lookupAllByOwner(ownerId, name);
  if (exact.length > 0) return exact;
  return phpFoldedMethods(indexes).get(ownerId + '\0' + asciiLowerCase(name)) ?? [];
}

type ResolveAt = (ownerId: string, privateOnly: boolean) => ReceiverMemberResolution | undefined;

/** A private method of the class the call is written in outranks the receiver's own. */
function resolveCallerPrivate(
  callerOwners: readonly string[],
  resolveAt: ResolveAt,
): ReceiverMemberResolution | undefined {
  for (const ownerId of callerOwners) {
    const found = resolveAt(ownerId, true);
    if (found) return found;
  }
  return undefined;
}

/** Whether two resolutions bind to one declaration (or are the same refusal). */
function sameResolution(a: ReceiverMemberResolution, b: ReceiverMemberResolution): boolean {
  if (a.kind !== b.kind) return false;
  return (
    a.kind !== 'resolved' || (b.kind === 'resolved' && a.definition.nodeId === b.definition.nodeId)
  );
}

/**
 * The classes a call to a member of `owner` runs in, each with the class that
 * stands for the receiver there; empty when the call runs in one class. A call
 * written in a trait runs in each class that uses it. A trait receiver (`$this`
 * and `self` in a trait) is the using class, and a method of the trait is only
 * what a class that declares none of its own gets.
 */
function classesRunningCall(
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
): readonly { readonly receiver: SymbolDefinition; readonly scopeClassId: string }[] {
  if (owner.type === 'Trait') {
    return phpUsingClasses(owner.nodeId, indexes).map((user) => ({
      receiver: user,
      scopeClassId: user.nodeId,
    }));
  }
  const scopes = phpCallScopes(site.inScope, indexes);
  return scopes.length > 1 ? scopes.map((id) => ({ receiver: owner, scopeClassId: id })) : [];
}

/**
 * Resolve a member call once for each class it runs in. It resolves when every
 * class reaches the same declaration; classes that reach different ones (a class
 * with its own override) or that lack the member (php fails there at run time)
 * leave it ambiguous, as for any receiver with several classes. A subclass of one
 * of those classes that overrides the method is not asked, as for `$this` in a
 * class. `undefined` when the call runs in one class or none.
 */
function resolveInEachClass(
  owner: SymbolDefinition,
  name: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  excludeMember?: (member: SymbolDefinition) => boolean,
): ReceiverMemberResolution | undefined {
  const runs = classesRunningCall(owner, site, indexes);
  const found = runs.map((run) =>
    resolvePhpReceiverMember(
      run.receiver,
      name,
      site,
      indexes,
      model,
      excludeMember,
      run.scopeClassId,
    ),
  );
  const first = found[0];
  if (first === undefined) return undefined;
  return found.every((result) => result !== undefined && sameResolution(result, first))
    ? first
    : { kind: 'ambiguous', candidateIds: [] };
}

function resolvePhpReceiverMember(
  owner: SymbolDefinition,
  name: string,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  excludeMember?: (member: SymbolDefinition) => boolean,
  scopeClassId?: string,
): ReceiverMemberResolution | undefined {
  if (!PHP_MEMBER_REFERENCES.has(site.kind)) return undefined;
  if (scopeClassId === undefined) {
    const inEachClass = resolveInEachClass(owner, name, site, indexes, model, excludeMember);
    if (inEachClass) return inEachClass;
  }
  const resolveAt: ResolveAt = (ownerId, privateOnly) =>
    resolvePhpMemberAt(
      phpMembersNamed(ownerId, name, site.kind, indexes, model).filter(
        (candidate) => !privateOnly || candidate.restrictedVisibility === 'private',
      ),
      ownerId,
      site,
      indexes,
      excludeMember,
      scopeClassId,
    );
  const callerScope = scopeClassId ?? phpCallScopes(site.inScope, indexes)[0];
  const callerOwners =
    callerScope === undefined ? [] : phpCallerPrivateOwners(owner.nodeId, callerScope, indexes);
  const privateFirst = resolveCallerPrivate(callerOwners, resolveAt);
  if (privateFirst) return privateFirst;
  for (const ownerId of [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]) {
    const found = resolveAt(ownerId, false);
    if (found) return found;
  }
  return { kind: 'ambiguous', candidateIds: [] };
}

const nativeContracts = new WeakMap<ScopeResolutionIndexes, ReadonlySet<string>>();

function phpMethodName(method: SymbolDefinition): string {
  return asciiLowerCase(method.qualifiedName?.split('.').at(-1) ?? '');
}

function phpNativeContracts(indexes: ScopeResolutionIndexes): ReadonlySet<string> {
  const found = nativeContracts.get(indexes);
  if (found) return found;
  const contracts = new Set<string>();
  const interfaces = interfaceImplementorsByMro.get(indexes.methodDispatch.mroByOwnerDefId);
  for (const def of indexes.defs.byId.values()) {
    if (!def.ownerId || !def.returnType || def.restrictedVisibility === 'private') continue;
    const name = phpMethodName(def);
    contracts.add(def.ownerId + '\0' + name);
    for (const implementor of interfaces?.get(def.ownerId) ?? []) {
      contracts.add(implementor + '\0' + name);
    }
  }
  nativeContracts.set(indexes, contracts);
  return contracts;
}

/** An override must repeat an inherited non-private native return type. PHPDoc imposes no such requirement. */
function phpMissingInheritedReturn(
  method: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): boolean {
  if (method.returnType || !method.ownerId || !method.untypedReturnKind) return false;
  const required = phpNativeContracts(indexes);
  const name = phpMethodName(method);
  const owners = [
    method.ownerId,
    ...(indexes.methodDispatch.extendsOnlyMroFor?.(method.ownerId) ?? []),
  ];
  return owners.some((owner) => required.has(owner + '\0' + name));
}

const phpScopeResolver: ScopeResolver = {
  isMethodReturnUnavailable: phpMissingInheritedReturn,
  // PHP has separate method and property namespaces. A same-spelled
  // method must never satisfy `$object->property`, or vice versa.
  receiverMemberLookupCoversAllCalls: true,
  resolveReceiverMember: resolvePhpReceiverMember,
  language: SupportedLanguages.PHP,
  languageProvider: phpProvider,
  importEdgeReason: 'php-scope: use',

  resolveImportTarget: (targetRaw, fromFile, allFilePaths, resolutionConfig, context) =>
    resolvePhpImportTargetInternal(targetRaw, fromFile, allFilePaths, resolutionConfig, context),
  resolveImportBinding: resolvePhpImportBinding,

  loadResolutionConfig: (repoPath) => {
    clearPhpImportSpellings();
    return loadPhpComposerConfig(repoPath);
  },

  // PHP LEGB-like precedence: local > import/namespace/reexport > wildcard.
  // The per-scope id is unused by phpMergeBindings (tier ordering computed
  // purely from BindingRef.origin), so we don't synthesize a Scope.
  mergeBindings: (existing, incoming) => [...phpMergeBindings([...existing, ...incoming])],

  // Adapter: phpArityCompatibility uses (def, callsite); the contract is (callsite, def).
  arityCompatibility: (callsite, def) => phpArityCompatibility(def, callsite),

  buildMro: (graph, parsedFiles, nodeLookup) => buildPhpMro(graph, parsedFiles, nodeLookup),

  // PHP-specific: parent::method() must walk inheritance only, skipping
  // composed traits. See buildPhpExtendsOnlyMro and the super-branch use
  // in `passes/receiver-bound-calls.ts`.
  buildExtendsOnlyMro: (graph, parsedFiles, nodeLookup) =>
    buildPhpExtendsOnlyMro(graph, parsedFiles, nodeLookup),

  // PHP free-call visibility: cross-namespace candidates are blocked
  // unless explicitly `use function`-imported by the caller. Prevents
  // false-positive CALLS edges between unrelated namespaces sharing a
  // function name. Same-namespace and global-namespace candidates pass
  // unchanged.
  isCallableVisibleFromCaller: phpIsCallableVisibleFromCaller,

  // PHP namespaced-function callees (`rp\make()`, `\App\make()`,
  // `namespace\make()`): expanded through the calling file's namespace and
  // `use` table to one function by fully qualified name, for both the call's
  // CALLS edge and its result type (#3498).
  resolveQualifiedFreeCall: resolvePhpQualifiedFreeCall,
  resolveQualifiedCallee: (callee, inScope, scopes, _workspace, _files, argumentsText) =>
    argumentsText === undefined && !callee.endsWith('()')
      ? undefined
      : resolvePhpQualifiedCallee(callee, inScope, scopes, argumentsText),

  populateOwners: (parsed: ParsedFile) => populateClassOwnedMembers(parsed),

  // PHP same-namespace cross-file visibility — classes in the same
  // PHP namespace are visible without explicit `use` statements.
  // Mirrors C#'s `populateNamespaceSiblings`.
  populateNamespaceSiblings(files, indexes, inputs) {
    indexPhpFluentArguments(files, indexes);
    populatePhpNamespaceSiblings(files, indexes, inputs);
  },

  resolveDependentReferences: resolvePhpStaticReceivers,

  // PHP uses `parent` for super-class dispatch (not `super()`).
  isSuperReceiver: (text) => text.trim() === 'parent',

  // PHP is dynamically typed — field-fallback heuristic on so that
  // method calls on `mixed`-typed receivers (no annotation) fall back
  // to a workspace-wide name search rather than silently dropping the edge.
  fieldFallbackOnMethodLookup: true,

  // PHP: allow free-call fallback to unique workspace-wide callable when
  // lexical/import bindings miss. Needed for two cases:
  //   1. `use function` imports where PSR-4 directory resolution is
  //      non-deterministic (multiple .php files in same namespace dir).
  //   2. Unimported free calls within the same namespace (same-namespace
  //      visibility without an explicit use statement, e.g. test fixtures).
  allowGlobalFreeCallFallback: true,

  // Return-type propagation on — PHP method signatures are authoritative
  // enough for cross-file chain-follow.
  propagatesReturnTypesAcrossImports: true,

  // PHP hoists method return-type bindings to the Module scope so
  // `propagateImportedReturnTypes` can pick them up across files.
  hoistTypeBindingsToModule: true,

  // PHP recovers member calls on `mixed`/untyped receivers via a
  // workspace-wide unique-method-name lookup, mirroring the legacy DAG.
  emitUnresolvedReceiverEdges: phpEmitUnresolvedReceiverEdges,
};

export { phpScopeResolver };
