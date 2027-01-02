/** Ordinary unqualified callable lookup and ADL barriers owned by C++. */
import type {
  BindingRef,
  NameLookupOptions,
  Scope,
  ScopeId,
  SourcePosition,
  SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupBindingsAt, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { definitionIdPosition } from '../../scope-resolution/utils/definition-id.js';
import {
  cppCallableNamespace,
  cppUnqualifiedFunctionVisible,
  isCppAnonymousNamespaceScope,
  isFileLocal,
} from './file-local-linkage.js';
import { enclosingNamespaces } from './inline-namespaces.js';
import { cppHeaderVisibleBefore } from './include-closure.js';
import {
  comparableReturnTypes,
  possiblySameReturnType,
  type CppReturnType,
} from './return-type-terms.js';
import {
  joinQualifiedSpellings,
  unqualifiedSignature,
  type SameParameterType,
} from './qualified-spellings.js';
import { cppTemplateSignature } from './template-signature.js';
import type { cppTemplateReturnIdentity } from './type-aliases.js';

function includedOverloads(
  name: string,
  bindings: readonly BindingRef[],
  indexes: ScopeResolutionIndexes,
) {
  const additions: BindingRef[] = [];
  const seen = new Set(bindings.map((binding) => binding.def.nodeId));
  for (const binding of bindings) {
    const edge = binding.via;
    if (
      edge?.kind !== 'wildcard-expanded' ||
      edge.targetModuleScope === undefined ||
      binding.def.type !== 'Function'
    )
      continue;
    const target = indexes.scopeTree.getScope(edge.targetModuleScope);
    for (const candidate of target?.bindings.get(edge.targetExportedName ?? name) ?? []) {
      const def = candidate.def;
      if (
        def.type !== 'Function' ||
        def.ownerId !== undefined ||
        def.qualifiedName !== binding.def.qualifiedName ||
        seen.has(def.nodeId)
      )
        continue;
      seen.add(def.nodeId);
      additions.push({
        ...binding,
        def,
        via: { ...edge, targetDefId: def.nodeId },
        ...(edge.atRange === undefined
          ? {}
          : {
              declarationRange: edge.atRange,
              availableFrom: {
                startLine: edge.atRange.endLine,
                startCol: edge.atRange.endCol,
              },
            }),
      });
    }
  }
  return additions;
}

/** A literal include exposes every overload declared in the header's module scope. */
export function populateCppIncludedOverloads(
  indexes: ScopeResolutionIndexes,
  comparison?: Pick<CallableFacts, 'returnIdentity' | 'sameParameterType'>,
): void {
  if (comparison) callableDefinitionScopes.set(indexes.scopeTree, { ...comparison });
  const augmentations = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
  for (const [scopeId, names] of indexes.bindings) {
    for (const [name, bindings] of names) {
      const additions = includedOverloads(name, bindings, indexes);
      if (additions.length === 0) continue;
      let augmented = augmentations.get(scopeId);
      if (augmented === undefined) {
        augmented = new Map();
        augmentations.set(scopeId, augmented);
      }
      augmented.set(name, [...(augmented.get(name) ?? []), ...additions]);
    }
  }
}

/** A header can declare a function in a namespace reopened in the caller.
 * Its members are deliberately absent from the header's global exports. */
function includedNamespaceFunctions(
  caller: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
  position: SourcePosition,
) {
  const ids = scopes.qualifiedNames.get(name);
  if (!ids.length) return [];
  const path = enclosingNamespaces(scopes, caller, 'callable').join('.');
  const filePath = scopes.scopeTree.getScope(caller)?.filePath;
  if (!path || !filePath) return [];
  const candidates: SymbolDefinition[] = [];
  let nearest = 0;
  for (const id of ids) {
    const def = scopes.defs.get(id);
    if (def?.type !== 'Function' || def.filePath === filePath || def.ownerId) continue;
    const owner = cppCallableNamespace(def, scopes);
    if (!owner || (path !== owner && !path.startsWith(owner + '.'))) continue;
    if (
      owner.length < nearest ||
      !cppHeaderVisibleBefore(scopes, filePath, position.startLine, def.filePath)
    )
      continue;
    // Every matching owner is a prefix of the same caller path.
    if (owner.length > nearest) candidates.length = 0;
    nearest = owner.length;
    candidates.push(def);
  }
  return candidates;
}

/**
 * ISO C++ `[basic.lookup.unqual]` §7: ADL is suppressed when ordinary
 * unqualified lookup finds:
 *   - a name that is NOT a function or function template, OR
 *   - a block-scope function declaration that is NOT a using-declaration.
 *
 * Combined walker that stops at the **nearest scope** where `name` has any
 * binding (callable or non-callable) and returns:
 *   - `callables`: Function/Method/Constructor defs found at that scope
 *   - `nonCallableFound`: a non-function binding was present (variable, class, etc.)
 *   - `blockScopeDeclFound`: a callable was found at a Function or Block scope
 *     (block-scope function declaration that blocks ADL)
 *
 * One pass, one stop — no divergence between callable collection and blocker
 * detection.
 *
 * `keepRedeclarations` returns every declaration, for a caller that still has
 * to read the template defaults of each prototype.
 */
export function findCallableBindingsAndAdlBlocker(
  startScope: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
  options?: NameLookupOptions & { readonly keepRedeclarations?: true },
): {
  callables: readonly SymbolDefinition[];
  nonCallableFound: boolean;
  blockScopeDeclFound: boolean;
} {
  // Use the same ownership and provenance selection as every other consumer.
  // Deduplicating finalized and augmented refs before selection can discard the
  // using-declaration range that proves a callable belongs to this scope.
  const claim = lookupNameClaim(startScope, name, scopes, {
    purpose: 'value',
    ...options,
    expandLocalBindings: (scope, local, indexed) =>
      (scope.kind === 'Module' || scope.kind === 'Namespace') &&
      local.every((binding) => binding.def.type === 'Function')
        ? indexed.filter(
            (binding) =>
              binding.def.type === 'Function' && binding.via?.kind === 'wildcard-expanded',
          )
        : [],
  });
  const allowMethodBindings = claim.scope?.kind !== 'Module' && claim.scope?.kind !== 'Namespace';
  const isCallable = (binding: BindingRef): boolean =>
    binding.def.type === 'Function' ||
    (allowMethodBindings && binding.def.type === 'Method') ||
    binding.def.type === 'Constructor';
  const isVisible = (binding: BindingRef) =>
    claim.scope?.kind !== 'Module' ||
    binding.origin !== 'local' ||
    cppUnqualifiedFunctionVisible(binding.def, startScope, scopes);
  const callables = new Map<string, SymbolDefinition>();
  // A visible prototype may supply defaults the body omits. Keep it until
  // all candidates are available, including declarations from headers.
  for (const binding of claim.bindings) {
    if (isCallable(binding) && isVisible(binding)) callables.set(binding.def.nodeId, binding.def);
  }
  if (claim.status === 'absent' && options?.position) {
    for (const def of includedNamespaceFunctions(startScope, name, scopes, options.position)) {
      callables.set(def.nodeId, def);
    }
  }
  addClaimedConstructors(claim, name, scopes, callables);
  const caller = claim.scope ?? scopes.scopeTree.getScope(startScope);
  return {
    callables: options?.keepRedeclarations
      ? [...callables.values()]
      : collapseCppRedeclarations(
          [...callables.values()],
          scopes,
          caller && { filePath: caller.filePath, position: options?.position },
        ),
    nonCallableFound:
      claim.status === 'blocked' || claim.bindings.some((binding) => !isCallable(binding)),
    // Imported functions introduced by using declarations do not suppress ADL.
    blockScopeDeclFound:
      (claim.scope?.kind === 'Function' || claim.scope?.kind === 'Block') &&
      claim.bindings.some((binding) => binding.origin === 'local' && isCallable(binding)),
  };
}

/** A constructor shares the class spelling. Keep compatibility bindings
 * belonging to the selected class, including defaulted constructors that
 * retain the parser's Function label. */
function addClaimedConstructors(
  claim: ReturnType<typeof lookupNameClaim>,
  name: string,
  scopes: ScopeResolutionIndexes,
  callables: Map<string, SymbolDefinition>,
) {
  if (claim.status !== 'resolved' || !claim.scope) return;
  const owners = new Set<string>();
  for (const { def } of claim.bindings) {
    if (def.type === 'Class' || def.type === 'Struct' || def.type === 'Record')
      owners.add(def.nodeId);
  }
  if (!owners.size) return;
  for (const { def } of lookupBindingsAt(claim.scope.id, name, scopes)) {
    if (
      (def.type === 'Constructor' || def.type === 'Method' || def.type === 'Function') &&
      def.ownerId !== undefined &&
      owners.has(def.ownerId)
    )
      callables.set(def.nodeId, def);
  }
}

interface CallableFacts {
  readonly returnIdentity?: typeof cppTemplateReturnIdentity;
  readonly sameParameterType?: SameParameterType;
  definitions?: {
    readonly files: ReadonlySet<string>;
    readonly anchors: ReadonlySet<string>;
    readonly unnamed: ReadonlyMap<string, readonly string[]>;
    /** Every call to a function compares all its declarations. */
    readonly signatures: WeakMap<SymbolDefinition, string | SymbolDefinition>;
    /** The signatures without namespaces. */
    readonly unqualified: Map<string, string>;
  };
}

const callableDefinitionScopes = new WeakMap<ScopeResolutionIndexes['scopeTree'], CallableFacts>();

// A prototype belongs to its block, while a body owns its definition.
// Both names bind in the same namespace across unnamed reopenings.
function collectUnnamedFunctions(
  scope: Scope,
  scopes: ScopeResolutionIndexes,
  unnamed: Map<string, readonly string[]>,
) {
  const owner = enclosingNamespaces(scopes, scope.id, 'lexical');
  for (const refs of scope.bindings.values()) {
    for (const { def } of refs) {
      if (def.type === 'Function') unnamed.set(def.nodeId, owner);
    }
  }
}

function callableDefinitionIndex(scopes: ScopeResolutionIndexes) {
  const facts = callableDefinitionScopes.get(scopes.scopeTree) ?? {};
  if (facts.definitions === undefined) {
    const files = new Set<string>();
    const anchors = new Set<string>();
    const unnamed = new Map<string, readonly string[]>();
    for (const scope of scopes.scopeTree.byId.values()) {
      files.add(scope.filePath);
      if (scope.kind === 'Function') {
        anchors.add(`${scope.filePath}\0${scope.range.startLine}\0${scope.range.startCol}`);
      } else if (scope.kind === 'Namespace' && isCppAnonymousNamespaceScope(scope.id)) {
        collectUnnamedFunctions(scope, scopes, unnamed);
      }
    }
    facts.definitions = {
      files,
      anchors,
      unnamed,
      signatures: new WeakMap(),
      unqualified: new Map(),
    };
    callableDefinitionScopes.set(scopes.scopeTree, facts);
  }
  return facts.definitions;
}

/** Top-level parameter cv is already absent. Pointee cv, namespace,
 * internal linkage and associated constraints still distinguish candidates. */
function callableSignature(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): string | undefined {
  const types = def.parameterTypes;
  if (
    def.type !== 'Function' ||
    def.ownerId !== undefined ||
    def.qualifiedName === undefined ||
    !types ||
    types.length !== def.parameterCount ||
    types.includes('')
  )
    return undefined;
  const name = def.qualifiedName.split('.').at(-1) ?? def.qualifiedName;
  const local = isFileLocal(def.filePath, name);
  const unnamed = local ? callableDefinitionIndex(scopes).unnamed.get(def.nodeId) : undefined;
  return JSON.stringify([
    local ? def.filePath : null,
    unnamed ?? def.namespacePrefix ?? '',
    def.qualifiedName,
    cppTemplateSignature(def, types),
  ]);
}

interface ReturnGroup {
  readonly result: CppReturnType;
  readonly defs: SymbolDefinition[];
}

// Templates can have the same parameters and differ in their return type. One
// function can also spell its type in several ways, or use a name that only its
// header knows. Separate the group only if two of the types certainly differ.
function returnGroups(group: readonly SymbolDefinition[], scopes: ScopeResolutionIndexes) {
  const returnIdentity = callableDefinitionScopes.get(scopes.scopeTree)?.returnIdentity;
  if (group.length < 2 || !returnIdentity) return;
  const types = group.map((def) => returnIdentity(def, scopes) ?? { text: { type: '', open: '' } });
  const byType = new Map<string, ReturnGroup>();
  for (const [i, result] of comparableReturnTypes(types).entries()) {
    const key = JSON.stringify([result.type, result.open]);
    const same = byType.get(key);
    if (same) same.defs.push(group[i]);
    else byType.set(key, { result, defs: [group[i]] });
  }
  const groups = [...byType.values()];
  return new Set(groups.map(({ result }) => result.open)).size < groups.length ? groups : undefined;
}

interface RedeclarationGroup {
  readonly own: readonly SymbolDefinition[];
  /** Declarations that return an unknown alias, which can name the same type. */
  readonly possible: readonly SymbolDefinition[];
  /** The groups it can belong to, if they differ from each other. */
  readonly alternatives: readonly (readonly SymbolDefinition[])[];
}

// Never combine two types that certainly differ, also if a third can be either.
function withPossibleRedeclarations(groups: readonly ReturnGroup[]): RedeclarationGroup[] {
  return groups.map((group) => {
    const related = groups.filter(
      (other) => other !== group && possiblySameReturnType(group.result, other.result),
    );
    const members: ReturnGroup[] = [];
    for (const other of related)
      if (members.every((m) => possiblySameReturnType(m.result, other.result))) members.push(other);
    return {
      own: group.defs,
      possible: members.flatMap((m) => m.defs),
      alternatives: members.length < related.length ? related.map((m) => m.defs) : [],
    };
  });
}

function redeclarationGroups(
  defs: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
): RedeclarationGroup[] {
  return joinedSpellings(sharedCallableSignatures(defs, scopes), scopes).flatMap((group) => {
    const separate = returnGroups(group, scopes);
    return separate
      ? withPossibleRedeclarations(separate)
      : [{ own: group, possible: [], alternatives: [] }];
  });
}

/** Group the declarations of each callable. A declaration whose return type is
 * only partly known is in every group that it can belong to. */
export function groupCppRedeclarations(
  defs: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
): (readonly SymbolDefinition[])[] {
  return redeclarationGroups(defs, scopes).map(({ own, possible }) => [...own, ...possible]);
}

function sharedCallableSignatures(
  defs: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
) {
  const { signatures } = callableDefinitionIndex(scopes);
  const groups = new Map<string | SymbolDefinition, SymbolDefinition[]>();
  for (const def of defs) {
    const key = signatures.get(def) ?? callableSignature(def, scopes) ?? def;
    signatures.set(def, key);
    const group = groups.get(key);
    if (group) group.push(def);
    else groups.set(key, [def]);
  }
  return [...groups.values()];
}

function joinedSpellings(
  groups: readonly (readonly SymbolDefinition[])[],
  scopes: ScopeResolutionIndexes,
) {
  const { sameParameterType } = callableDefinitionScopes.get(scopes.scopeTree) ?? {};
  if (groups.length < 2 || !sameParameterType) return groups;
  const { signatures, unqualified } = callableDefinitionIndex(scopes);
  const keyOf = (def: SymbolDefinition) => {
    const signature = signatures.get(def);
    if (typeof signature !== 'string') return;
    const key = unqualified.get(signature) ?? unqualifiedSignature(signature);
    unqualified.set(signature, key);
    return key;
  };
  return joinQualifiedSpellings(groups, keyOf, sameParameterType, (def) => hasBody(def, scopes));
}

/** The declarations with the signature of the first one that also share its graph ID.
 * The ID includes a return type only if it certainly differs from another one. */
export function cppDeclarationsOfNode(
  defs: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
): readonly SymbolDefinition[] {
  const [group] = sharedCallableSignatures(defs, scopes);
  const separate = returnGroups(group, scopes);
  const own = separate?.[0];
  if (!own) return group;
  const isNamed = ({ result }: ReturnGroup) =>
    separate.some((g) => g.result !== result && g.result.open === result.open);
  return isNamed(own) ? own.defs : separate.filter((g) => !isNamed(g)).flatMap((g) => g.defs);
}

/** Accumulate defaults from visible declarations without mutating shared definitions. */
function withMergedDefaultArguments(
  chosen: SymbolDefinition,
  group: readonly SymbolDefinition[],
): SymbolDefinition {
  let required: number | undefined;
  for (const def of group) {
    if (def.requiredParameterCount === undefined) continue;
    required = Math.min(required ?? def.requiredParameterCount, def.requiredParameterCount);
  }
  return required === undefined || required === chosen.requiredParameterCount
    ? chosen
    : { ...chosen, requiredParameterCount: required };
}

type DeclarationStep = string | SymbolDefinition;
interface LookupSite {
  readonly filePath: string;
  readonly position?: SourcePosition;
}

export function comparePositions(a: SourcePosition, b: SourcePosition) {
  return a.startLine - b.startLine || a.startCol - b.startCol;
}

/** The last visible prototype depends on include order in this translation
 * unit. Follow literal includes at their source positions, including through
 * forwarding headers. A body in another file cannot make a default visible. */
function visiblePrototypes(
  group: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
  caller: LookupSite,
): SymbolDefinition[] {
  const visible: SymbolDefinition[] = [];
  const visited = new Set<string>();
  const pending: DeclarationStep[] = [caller.filePath];
  for (let step = pending.pop(); step !== undefined; step = pending.pop()) {
    if (typeof step !== 'string') {
      visible.push(step);
      if (visible.length === group.length) break;
      continue;
    }
    if (visited.has(step)) continue;
    visited.add(step);
    const end = step === caller.filePath ? caller.position : undefined;
    const events = declarationsAndIncludes(step, group, scopes);
    for (const { at, value } of events) {
      if (!end || comparePositions(at, end) <= 0) pending.push(value);
    }
  }
  return visible;
}

function declarationsAndIncludes(
  file: string,
  group: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
) {
  const events: { at: SourcePosition; value: DeclarationStep }[] = [];
  for (const def of group) {
    if (def.filePath === file && def.declarationRange)
      events.push({ at: def.declarationRange, value: def });
  }
  const scope = scopes.moduleScopes.byFilePath.get(file);
  if (scope !== undefined) {
    for (const edge of scopes.imports.edgesAt(scope) ?? []) {
      if (edge.targetFile && edge.atRange && edge.linkStatus !== 'unresolved')
        events.push({ at: edge.atRange, value: edge.targetFile });
    }
  }
  // The pending stack consumes the earliest declaration first.
  return events.sort((a, b) => comparePositions(b.at, a.at));
}

export function hasBody(def: SymbolDefinition, scopes: ScopeResolutionIndexes) {
  const anchor = definitionIdPosition(def.nodeId, def.filePath);
  const key = anchor && `${def.filePath}\0${anchor.line}\0${anchor.column}`;
  return !!key && callableDefinitionIndex(scopes).anchors.has(key);
}

// An uncertain redeclaration can supply defaults, or the only body. It never
// replaces a body or a prototype whose return type is known. It is an overload
// of its own if each function that it can belong to already has a body, or if it is
// the only one that the caller can see.
function likelyRedeclarations(
  { own, possible, alternatives }: RedeclarationGroup,
  scopes: ScopeResolutionIndexes,
  isVisible: (defs: readonly SymbolDefinition[]) => boolean,
): readonly SymbolDefinition[] {
  const defined = (defs: readonly SymbolDefinition[]) => defs.some((def) => hasBody(def, scopes));
  if (alternatives.length && !(defined(own) && alternatives.every(defined))) {
    const isOnlyOne = ![own, ...alternatives].some(defined) && !alternatives.some(isVisible);
    return isOnlyOne && isVisible(own) ? own : [];
  }
  if (!possible.length) return own;
  const bodies = possible.filter((def) => hasBody(def, scopes));
  if (defined(own)) return [...own, ...possible.filter((def) => !bodies.includes(def))];
  return bodies.length === 1 ? [...own, ...possible] : own;
}

function mergeRedeclarations(
  group: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
  caller?: LookupSite,
): readonly SymbolDefinition[] {
  if (group.length === 1) return group;
  const index = callableDefinitionIndex(scopes);
  let definition: SymbolDefinition | undefined;
  for (const def of group) {
    if (!definitionIdPosition(def.nodeId, def.filePath) || !index.files.has(def.filePath))
      return group;
    if (!hasBody(def, scopes)) continue;
    // Multiple bodies are distinct evidence. Never choose one by visit order.
    if (definition) return group;
    definition = def;
  }
  if (
    definition &&
    group.every((def) => def.requiredParameterCount === group[0].requiredParameterCount)
  )
    return [definition];
  const visible = caller ? visiblePrototypes(group, scopes, caller) : group;
  if (definition) return [withMergedDefaultArguments(definition, visible)];
  const chosen = visible.at(-1);
  if (!chosen || (!caller && group.some((def) => def.filePath !== chosen.filePath))) return group;
  return [withMergedDefaultArguments(chosen, visible)];
}

/** Combine visible declarations of one callable before overload ranking. */
export function collapseCppRedeclarations(
  defs: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
  caller?: LookupSite,
  visible?: (def: SymbolDefinition) => boolean,
): SymbolDefinition[] {
  if (defs.length < 2) return visible ? defs.filter(visible) : [...defs];
  const isVisible = (group: readonly SymbolDefinition[]) => {
    if (visible) return group.some(visible);
    return !caller || visiblePrototypes(group, scopes, caller).length > 0;
  };
  const groups = redeclarationGroups(defs, scopes)
    .map((group) => likelyRedeclarations(group, scopes, isVisible))
    .filter((group) => group.length > 0);
  if (groups.length === defs.length && groups.every((group) => group.length === 1))
    return visible ? defs.filter(visible) : [...defs];
  const callables = groups.flatMap((group) => {
    if (visible && !group.some(visible)) return [];
    // A visible prototype can link to a unique implementation in another file.
    const merged = mergeRedeclarations(group, scopes, caller);
    if (!visible || merged.length === 1) return merged;
    // Several translation units may define the same inline function. Retry
    // with visible declarations so a local prototype and body still merge.
    const local = group.filter(visible);
    return local.length === group.length ? merged : mergeRedeclarations(local, scopes, caller);
  });
  // One body can complete several groups.
  return [...new Map(callables.map((def) => [def.nodeId, def])).values()];
}
