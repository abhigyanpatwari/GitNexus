import {
  importNameFiltersAllow,
  makeScopeId,
  rangesOverlap,
  soleBindingDefinition,
  type Range,
  type ReferenceSite,
  type ScopeId,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import {
  bindsTypeParameter,
  findAllCallableBindingsInScope,
  findClassBindingInScope,
  findReceiverTypeBinding,
  isShapeLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { primitiveTypes, selectTsPrimitiveOverload } from './call-arguments.js';
import { immutableAliasTarget } from './callable-aliases.js';
import type { declarationScope } from './module-kind.js';
import { uniqueDeclaration } from './index-signatures.js';
import { nonNullableArms } from './interpret.js';
import { combineGuardTests, type Guard } from './receiver-guards.js';
import { TUPLE_BINDING_PREFIX, tupleBinding } from './tuple-elements.js';

/** Overloaded union members can agree on one concrete positional signature. Equal
 * argument applicability alone does not establish that a common signature exists. */
function samePrimitiveSignature(left: SymbolDefinition, right: SymbolDefinition): boolean {
  const a = left.declaredParameterTypes;
  const b = right.declaredParameterTypes;
  return (
    !!a &&
    !!b &&
    // A representative with a different return type could misdirect a later call.
    left.returnType === right.returnType &&
    a.length === b.length &&
    left.parameterCount === a.length &&
    left.requiredParameterCount === a.length &&
    right.parameterCount === b.length &&
    right.requiredParameterCount === b.length &&
    a.every((type, index) => primitiveTypes.has(type) && type === b[index])
  );
}

function unionMethodSignature(
  methods: SymbolDefinition[],
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
): SymbolDefinition | null | undefined {
  if (methods.length === 1) {
    const method = methods[0];
    if (!method.declarationRange || method.typeParameters?.length) return null;
    if (site.arity === 0 && method.parameterCount === 0) return method;
    return selectTsPrimitiveOverload(methods, site, indexes);
  }
  const signatures = methods.filter((method) => method.isOverloadSignature);
  if (
    signatures.length < 2 ||
    methods.length - signatures.length > 1 ||
    signatures.some((signature) => signature.typeParameters?.length)
  )
    return null;
  return selectTsPrimitiveOverload(signatures, site, indexes);
}

function unionMember(
  owner: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  staticOnly: (member: SymbolDefinition) => boolean,
) {
  for (const id of [owner.nodeId, ...indexes.methodDispatch.mroFor(owner.nodeId)]) {
    if (model.fields.lookupAllByOwner(id, site.name).some((field) => !staticOnly(field))) return;
    const methods = model.methods
      .lookupAllByOwner(id, site.name)
      .filter((method) => !staticOnly(method));
    if (!methods.length) continue;
    return { method: unionMethodSignature(methods, site, indexes), overloaded: methods.length > 1 };
  }
}

function simpleUnionArm(name: string): boolean {
  return (
    /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(name) && name !== 'null' && name !== 'undefined'
  );
}

function declaredEarlier({ startLine, startCol }: Range, before?: Range): boolean {
  return (
    !before ||
    startLine < before.startLine ||
    (startLine === before.startLine && startCol < before.startCol)
  );
}

/** The checker takes the first compatible signature from its ordered union of
 * member types. For equally named methods in one file, declaration position
 * determines that order, including methods inherited from a base class. */
export function representativeUnionOwner(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  model: SemanticModel,
  staticOnly: (member: SymbolDefinition) => boolean,
): SymbolDefinition | null | undefined {
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  if (site.kind !== 'call') return undefined;
  const narrowed = guardedOwner(site, indexes, receiver, spelling);
  if (narrowed !== undefined) return narrowed;
  if (!spelling.includes('|')) return undefined;
  const names = nonNullableArms(spelling);
  // The decoration lookup covers a single remaining receiver.
  if (names.length < 2 || !names.every(simpleUnionArm)) return undefined;
  let first: { owner: SymbolDefinition; method: SymbolDefinition } | undefined;
  const selected: SymbolDefinition[] = [];
  let hasOverloads = false;
  const lookup = (name: string) =>
    findClassBindingInScope(receiver.declaredAtScope, name, indexes, undefined, {
      position: receiver.lookupPosition,
      purpose: 'type',
      uniqueQualifiedNameFallback: false,
    });
  function acceptMember(owner: SymbolDefinition) {
    const member = unionMember(owner, site, indexes, model, staticOnly);
    if (!member?.method?.declarationRange) return false;
    const { method } = member;
    hasOverloads ||= member.overloaded;
    selected.push(method);
    // Across files the compiler uses Program source-file order. A path sort
    // or the order of the written union cannot establish that ordering.
    if (first && first.method.filePath !== method.filePath) return false;
    if (declaredEarlier(method.declarationRange, first?.method.declarationRange))
      first = { owner, method };
    return true;
  }
  for (const name of names) {
    const owner = lookup(name);
    if (!owner) return undefined;
    if (!acceptMember(owner)) return null;
  }
  if (!first) return null;
  const representative = first.method;
  if (
    hasOverloads &&
    selected.some(
      (method) => method !== representative && !samePrimitiveSignature(representative, method),
    )
  )
    return null;
  return first.owner;
}

function positionKey(range: Range) {
  return range.startLine + ':' + range.startCol;
}

type Workspace = Map<string, NonNullable<ReturnType<typeof declarationScope>>>;
type TagOwners = Map<string, SymbolDefinition | null>;
interface GuardIndex {
  files: Workspace;
  sites: ReadonlyMap<string, readonly ReferenceSite[]>;
  byTag?: WeakMap<SymbolDefinition | TypeRef, Map<string, TagOwners | null>>;
}
const workspaces = new WeakMap<ScopeResolutionIndexes['scopeTree'], GuardIndex>();

/** Share the per-analysis declaration index with class shapes and aliases. */
export function indexReceiverGuards(
  files: Workspace,
  indexes: ScopeResolutionIndexes,
  sites: GuardIndex['sites'],
) {
  workspaces.set(indexes.scopeTree, { files, sites });
}

function namespacePredicateTarget(
  name: string,
  scope: ScopeId,
  position: Range,
  indexes: ScopeResolutionIndexes,
) {
  const [root, member, nested] = name.split('.');
  if (nested) return;
  const claim = lookupNameClaim(scope, root, indexes, { position, purpose: 'value' });
  const edge = claim.imports.length === 1 ? claim.imports[0] : undefined;
  if (
    edge?.kind !== 'namespace' ||
    edge.typeOnly ||
    claim.bindings.some((b) => b.origin === 'local')
  )
    return;
  const file = edge.namespaceTargetFile ?? edge.targetFile;
  if (!file || !importNameFiltersAllow(edge.nameFilters, member)) return;
  const published = indexes.moduleExports?.get(file, member);
  if (published && !published.typeOnly && published.def?.type === 'Function') return published.def;
}

function declaredPredicateTarget(
  test: Extract<Guard['test'], { kind: 'predicate' }>,
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
) {
  const { name, scope, position } = test;
  if (name.includes('.')) return namespacePredicateTarget(name, scope, position, indexes);
  const options = { position, purpose: 'value' as const, callee: true };
  const visible = findAllCallableBindingsInScope(scope, name, indexes, options);
  if (visible.length) return visible.length === 1 ? visible[0] : undefined;
  // Check the finalized name claim first. A hoisted local function can
  // shadow a const whose initializer copied a predicate from another file.
  const claim = lookupNameClaim(scope, name, indexes, options);
  const at = claim.typeBinding?.bindingRange;
  if (!at || !claim.scope || claim.status === 'blocked') return;
  const file = claim.scope.filePath;
  const aliases = workspace.get(file)?.valueAliases;
  if (!aliases) return;
  const original = immutableAliasTarget(claim.scope.id, at, indexes, file, aliases);
  if (!original) return;
  if ('qualified' in original)
    return namespacePredicateTarget(original.qualified, original.scope, original.at, indexes);
  return soleBindingDefinition(original.bindings);
}

export function predicateTarget(
  test: Extract<Guard['test'], { kind: 'predicate' }>,
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
) {
  const fn = declaredPredicateTarget(test, workspace, indexes);
  if (!fn?.declarationRange) return;
  const guards = workspace.get(fn.filePath)?.receiverGuards;
  const target = guards?.predicates?.[positionKey(fn.declarationRange)];
  if (target?.argument !== test.argument || target.assertion !== test.assertion) return;
  const scope = makeScopeId({
    filePath: fn.filePath,
    range: fn.declarationRange,
    kind: 'Function',
  });
  if (bindsTypeParameter(scope, target.target, indexes)) return;
  const owner = target.target.includes('.')
    ? findClassBindingInScope(scope, target.target, indexes, undefined, {
        purpose: 'type',
        position: fn.declarationRange,
        uniqueQualifiedNameFallback: false,
      })
    : uniqueDeclaration(target.target, { scope, indexes, position: fn.declarationRange });
  if (!owner || !isShapeLike(owner.type)) return;
  if (
    target.inferred &&
    findClassBindingInScope(scope, target.target, indexes, undefined, {
      purpose: 'value',
      position: fn.declarationRange,
      uniqueQualifiedNameFallback: false,
    })?.nodeId !== owner.nodeId
  )
    return;
  const type: TypeRef = {
    rawName: target.target,
    declaredAtScope: scope,
    lookupPosition: fn.declarationRange,
    lookupPurpose: 'type',
    source: 'assignment-inferred',
  };
  return { owner, type };
}

/** The guard and payload must be opposite slots of the same pair. Apply the
 * guard before resolving its payload in the alias's declaration scope. */
function guardedTupleOwner(
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
  receiver: TypeRef,
  guards: readonly Guard[],
  indexed: boolean,
) {
  const guard = guards.find(
    ({ test, slot }) => test.kind === 'tag' && (indexed ? slot !== undefined : !!test.tuple),
  );
  if (guard?.test.kind !== 'tag') return;
  const { key, tuple } = guard.test;
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  const slot = key === '0' ? 1 : 0;
  if (
    indexed ? guard.slot !== slot : spelling !== tupleBinding(tuple.alias, [slot], false, undefined)
  )
    return;
  const source =
    !indexed && receiver.source === 'assignment-inferred'
      ? findReceiverTypeBinding(receiver.declaredAtScope, tuple.alias, indexes, {
          position: receiver.lookupPosition,
          purpose: 'value',
        })
      : receiver;
  if (!source) return;
  const name =
    source === receiver && !indexed ? tuple.alias : (source.declaredSpelling ?? source.rawName);
  if (!simpleUnionArm(name) || bindsTypeParameter(source.declaredAtScope, name, indexes)) return;
  const alias = uniqueDeclaration(name, {
    scope: source.declaredAtScope,
    position: source.lookupPosition,
    indexes,
  });
  if (alias?.type !== 'TypeAlias' || !alias.declarationRange) return;
  const union = workspace.get(alias.filePath)?.receiverGuards?.aliases?.[
    positionKey(alias.declarationRange)
  ];
  if (!union || !('arms' in union) || union.key !== key) return;
  const arms = union.arms;
  function selectPayload() {
    let candidates = arms;
    for (const { test, negate } of guards) {
      if (test.kind !== 'tag' || test.key !== key) continue;
      if (test.samePrimitive && candidates.some((arm) => !arm.tag.startsWith(test.value[0])))
        return;
      candidates = candidates.filter((arm) => (arm.tag === test.value) !== negate);
    }
    const type = candidates[0]?.type;
    if (!type || candidates.some((arm) => arm.type !== type)) return;
    const scope = makeScopeId({
      filePath: alias.filePath,
      range: alias.declarationRange,
      kind: 'Class',
    });
    if (bindsTypeParameter(scope, type, indexes)) return;
    const def = uniqueDeclaration(type, { scope, position: alias.declarationRange, indexes });
    if (def && isShapeLike(def.type)) return { def, declaredSpelling: type };
  }
  return selectPayload();
}

export function guardedTupleChainOwner(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  base: string,
) {
  const workspace = workspaces.get(indexes.scopeTree)?.files;
  if (!workspace || !site.nameRange) return;
  const scope = indexes.scopeTree.getScope(site.inScope);
  const guards =
    scope && workspace.get(scope.filePath)?.receiverGuards?.uses?.[positionKey(site.nameRange)];
  if (!guards?.some(({ slot }) => slot !== undefined)) return;
  const receiver = findReceiverTypeBinding(site.inScope, base, indexes, {
    position: site.atRange,
    purpose: 'value',
  });
  if (receiver) return guardedTupleOwner(workspace, indexes, receiver, guards, true);
}

export function declaredTag(
  owner: SymbolDefinition | undefined,
  workspace: Workspace,
  key: string,
) {
  if (owner?.declarationRange)
    return workspace.get(owner.filePath)?.receiverGuards?.tags?.[
      positionKey(owner.declarationRange) + ':' + key
    ];
}

function collectTagOwners(
  workspace: Workspace,
  union: string | readonly string[],
  context: Parameters<typeof uniqueDeclaration>[1],
  key: string,
): TagOwners | null | undefined {
  const names = typeof union === 'string' ? nonNullableArms(union) : union;
  const owners: TagOwners = new Map();
  for (const name of names) {
    if (!simpleUnionArm(name)) return;
    const owner = uniqueDeclaration(name, context);
    const tag = declaredTag(owner, workspace, key);
    if (
      !owner ||
      !isShapeLike(owner.type) ||
      tag === undefined ||
      bindsTypeParameter(context.scope, name, context.indexes)
    )
      return null;
    const prior = owners.get(tag);
    owners.set(tag, prior === undefined || prior?.nodeId === owner.nodeId ? owner : null);
  }
  return owners;
}

/** Index each alias or inline binding by identity so separate scopes never
 * share a tag table. An unknown tag invalidates it. Duplicate tags block only
 * that value when they identify different declarations. */
function strictTagOwner(
  state: GuardIndex,
  binding: SymbolDefinition | TypeRef,
  union: string | readonly string[],
  context: Parameters<typeof uniqueDeclaration>[1],
  test: Extract<Guard['test'], { kind: 'tag' }>,
) {
  const tags = state.byTag?.get(binding);
  let owners = tags?.get(test.key);
  if (owners === undefined) {
    owners = collectTagOwners(state.files, union, context, test.key);
    if (owners === undefined) return;
    if (tags) tags.set(test.key, owners);
    else {
      state.byTag ??= new WeakMap();
      state.byTag.set(binding, new Map([[test.key, owners]]));
    }
  }
  return owners?.get(test.value) ?? null;
}

function guardsForSite(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  receiver: TypeRef | undefined,
  workspace: Workspace,
) {
  if (!site.nameRange) return;
  const scope = indexes.scopeTree.getScope(site.inScope);
  const uses = scope && workspace.get(scope.filePath)?.receiverGuards?.uses;
  if (!uses) return;
  const guards = uses[positionKey(site.nameRange)];
  if (
    receiver?.bindingRange &&
    indexes.scopeTree.getScope(receiver.declaredAtScope)?.filePath === scope.filePath
  )
    return combineGuardTests(uses[positionKey(receiver.bindingRange)], guards);
  return guards;
}

// Use keys required by the base collection declarations. Newer Node
// prototypes can expose methods missing from the project's TypeScript lib.
const readSet = ['forEach', 'has', 'size'];
const readMap = [...readSet, 'get'];
const requiredCollectionKeys: ReadonlyMap<string, readonly string[]> = new Map([
  ['Array', ['length']],
  ['ReadonlyArray', ['length']],
  ['Set', [...readSet, 'add', 'clear', 'delete']],
  ['ReadonlySet', readSet],
  ['WeakSet', ['add', 'delete', 'has']],
  ['Map', [...readMap, 'clear', 'delete', 'set']],
  ['ReadonlyMap', readMap],
  ['WeakMap', ['delete', 'get', 'has', 'set']],
]);

function writtenReceiverMember(
  refs: readonly ReferenceSite[],
  binding: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  for (const ref of refs) {
    const owner = ref.propertyOwner;
    if (!owner || ref.propertyKey !== site.name || ref.kind !== 'value-ref') continue;
    if (ref.inScope === site.inScope && !owner.loop && declaredEarlier(site.atRange, ref.atRange))
      continue;
    if (ref.inScope === site.inScope && owner.name === site.explicitReceiver?.name) return true;
    const write = findReceiverTypeBinding(ref.inScope, owner.name, indexes, {
      purpose: 'value',
      position: ref.atRange,
    });
    // Copies share the source annotation, even after acquiring a local binding range.
    const start = binding.lookupPosition;
    if (
      start &&
      write?.declaredAtScope === binding.declaredAtScope &&
      write.lookupPosition?.startLine === start.startLine &&
      write.lookupPosition.startCol === start.startCol
    )
      return true;
  }
  return false;
}

export function collectionGuard(
  binding: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const state = workspaces.get(indexes.scopeTree);
  if (!state) return;
  const guards = guardsForSite(site, indexes, binding, state.files);
  const guard = guards?.length === 1 ? guards[0] : undefined;
  if (!guard?.negate) return;
  const { test } = guard;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const refs = file && state.sites.get(file);
  if (!refs || writtenReceiverMember(refs, binding, site, indexes)) return;
  let key: string | undefined;
  let constructorName: string | undefined;
  if (test.kind === 'presence' && test.key !== site.name) key = test.key;
  else if (test.kind === 'instanceof') {
    const { rawName, declaredAtScope, lookupPosition } = test.type;
    const global = rawName.startsWith('globalThis.');
    const name = global ? 'globalThis' : rawName;
    if (
      lookupNameClaim(declaredAtScope, name, indexes, {
        purpose: 'value',
        position: lookupPosition,
      }).status !== 'absent'
    )
      return;
    constructorName = global ? rawName.slice('globalThis.'.length) : rawName;
  } else return;
  return {
    key,
    sites: state.sites,
    keys: requiredCollectionKeys,
    excludes: (host: string) =>
      key !== undefined
        ? requiredCollectionKeys.get(host)?.includes(key) === true
        : host === constructorName,
  };
}

function literalScope(name: string, source: TypeRef, indexes: ScopeResolutionIndexes) {
  if (!simpleUnionArm(name)) return;
  const scope = source.declaredAtScope;
  const position = source.lookupPosition;
  let claim = lookupNameClaim(scope, name, indexes, { purpose: 'value', position });
  if (claim.status === 'blocked') {
    // A type query may refer to a type-only import of a value.
    const typed = lookupNameClaim(scope, name, indexes, { purpose: 'type', position });
    if (typed.scope?.id !== claim.scope?.id || !typed.bindings[0]?.via?.typeOnly) return;
    claim = typed;
  }
  const def = soleBindingDefinition(claim.bindings);
  if (
    claim.status !== 'resolved' ||
    claim.typeBinding ||
    !def?.freshObject ||
    !def.declarationRange ||
    !def.nameRange ||
    def.type !== 'Const'
  )
    return;
  const parent =
    claim.scope?.filePath === def.filePath
      ? claim.scope.id
      : indexes.moduleScopes.get(def.filePath);
  if (!parent) return;
  // Multiple const declarators can share a range. Use the first literal after this exact name.
  let literal;
  for (const id of indexes.scopeTree.getChildren(parent)) {
    const child = indexes.scopeTree.getScope(id);
    if (
      child?.kind === 'Object' &&
      rangesOverlap(def.declarationRange, child.range) &&
      declaredEarlier(def.nameRange, child.range) &&
      declaredEarlier(child.range, literal?.range)
    )
      literal = child;
  }
  return literal;
}

function literalRegistration(
  refs: readonly ReferenceSite[],
  scope: ScopeId,
  name: string,
  member: string,
  key?: string,
) {
  let selected: ReferenceSite | undefined;
  let excluded = false;
  for (const value of refs) {
    if (value.propertyOwner?.name === name && value.propertyKey === member) return;
    if (value.kind !== 'value-ref' || value.inScope !== scope || value.propertyOwner) continue;
    if (value.propertyKey === key) excluded = true;
    if (value.propertyKey === member) {
      if (selected || value.explicitReceiver) return;
      selected = value;
    }
  }
  if (excluded) return null;
  return selected;
}

/** Match object registrations by their own lexical scope. A key on another
 * literal cannot eliminate this arm, even when its function has the same name. */
export function guardedObjectMember(
  name: string,
  source: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  guard: NonNullable<ReturnType<typeof collectionGuard>>,
) {
  const literal = literalScope(name, source, indexes);
  if (!literal) return;
  const refs = guard.sites.get(literal.filePath);
  if (!refs) return;
  const selected = literalRegistration(refs, literal.id, name, site.name, guard.key);
  if (selected === null) return null;
  if (!selected) return;
  const targets = findAllCallableBindingsInScope(selected.inScope, selected.name, indexes, {
    purpose: 'value',
    position: selected.atRange,
  });
  if (targets.length === 1) return targets[0];
}

/** A copy keeps the source's annotation with a new binding range.
 * Look up the guard at initialization, before later writes to the source. */
export function snapshotGuard(
  receiver: TypeRef,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
) {
  const at = receiver.bindingRange;
  if (!at || (receiver.source !== 'parameter-annotation' && receiver.source !== 'annotation'))
    return;
  const start = receiver.lookupPosition;
  if (!start || (start.startLine === at.startLine && start.startCol === at.startCol)) return;
  const workspace = workspaces.get(indexes.scopeTree)?.files;
  if (!workspace) return;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  if (!file || indexes.scopeTree.getScope(receiver.declaredAtScope)?.filePath !== file) return;
  const last = workspace.get(file)?.receiverGuards?.uses?.[positionKey(at)]?.at(-1);
  if (last?.test.kind === 'instanceof' && !last.negate) return last.test.type;
}

// Direct alias dispatch starts from a declared owner. A positive test can
// refine it to a descendant, but it cannot replace it with an unrelated class.
export function guardedAliasOwner(
  owner: SymbolDefinition,
  receiver: TypeRef | undefined,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  current?: TypeRef,
) {
  const workspace = workspaces.get(indexes.scopeTree)?.files;
  const guards = workspace && guardsForSite(site, indexes, receiver, workspace);
  if (!workspace || guards === undefined) return owner;
  if (guards === null) return null;
  for (const { test, negate } of guards) {
    if (
      negate ||
      test.kind === 'tag' ||
      test.kind === 'presence' ||
      (test.kind === 'instanceof' && test.type === current)
    )
      continue;
    const target =
      test.kind === 'predicate'
        ? ((receiver && predicateTarget(test, workspace, indexes))?.owner ?? owner)
        : findClassBindingInScope(
            test.type.declaredAtScope,
            test.type.rawName,
            indexes,
            undefined,
            {
              purpose: 'value',
              position: test.type.lookupPosition,
              uniqueQualifiedNameFallback: false,
            },
          );
    if (!target) return null;
    if (
      target.nodeId === owner.nodeId ||
      indexes.methodDispatch.mroFor(target.nodeId).includes(owner.nodeId)
    )
      owner = target;
    else if (!indexes.methodDispatch.mroFor(owner.nodeId).includes(target.nodeId)) return null;
  }
  return owner;
}

function narrowGuardedMembers(
  names: readonly string[],
  guards: readonly Guard[] | null,
  workspace: Workspace,
  context: Parameters<typeof uniqueDeclaration>[1],
) {
  const { indexes } = context;
  if (guards === null) return null;
  if (!names.every(simpleUnionArm)) return;
  let candidates = names.map((name) => uniqueDeclaration(name, context));
  if (
    names.some((name) => bindsTypeParameter(context.scope, name, indexes)) ||
    candidates.some((owner) => !owner || !isShapeLike(owner.type))
  )
    return null;
  let narrowed = false;
  let unknownTag = false;
  function applyGuard({ test, negate }: Guard) {
    if (test.kind === 'predicate') {
      const target = predicateTarget(test, workspace, indexes)?.owner;
      // An ordinary boolean function contributes no type fact.
      if (!target) return;
      candidates = candidates.filter((owner) => (owner?.nodeId === target.nodeId) !== negate);
    } else if (test.kind === 'tag') {
      const tags = candidates.map((owner) => declaredTag(owner, workspace, test.key));
      // Abstract equality agrees with strict equality within one primitive type.
      if (
        tags.some(
          (tag) => tag === undefined || (test.samePrimitive && !tag.startsWith(test.value[0])),
        )
      ) {
        unknownTag = true;
        return;
      }
      candidates = candidates.filter((_, i) => (tags[i] === test.value) !== negate);
    } else return;
    narrowed = true;
  }
  for (const guard of guards) applyGuard(guard);
  if (!narrowed) return unknownTag ? null : undefined;
  const [selected] = candidates;
  return selected && candidates.every((owner) => owner?.nodeId === selected.nodeId)
    ? selected
    : null;
}

/** A predicate is resolved in its own scope. The argument may use a different alias. */
function guardedOwner(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  receiver: TypeRef,
  spelling: string,
) {
  const state = workspaces.get(indexes.scopeTree);
  if (!state) return;
  const workspace = state.files;
  const guards = guardsForSite(site, indexes, receiver, workspace);
  if (guards === undefined) return;
  if (spelling.startsWith(TUPLE_BINDING_PREFIX))
    return guards && (guardedTupleOwner(workspace, indexes, receiver, guards, false)?.def ?? null);
  const context = { scope: receiver.declaredAtScope, position: receiver.lookupPosition, indexes };
  const single = guards?.length === 1 ? guards[0] : undefined;
  const tag =
    single && !single.negate && single.test.kind === 'tag' && !single.test.samePrimitive
      ? single.test
      : undefined;
  if (spelling.includes('|')) {
    if (tag) return strictTagOwner(state, receiver, spelling, context, tag);
    return narrowGuardedMembers(nonNullableArms(spelling), guards, workspace, context);
  }
  const declared = guardAliasUnion(spelling, context, workspace);
  if (!declared) return;
  if (tag) return strictTagOwner(state, declared.alias, declared.union, declared.context, tag);
  return narrowGuardedMembers(declared.union, guards, workspace, declared.context);
}

export function guardAliasUnion(
  spelling: string,
  context: Parameters<typeof uniqueDeclaration>[1],
  workspace: Workspace,
) {
  const { indexes } = context;
  if (!simpleUnionArm(spelling) || bindsTypeParameter(context.scope, spelling, indexes)) return;
  const alias = uniqueDeclaration(spelling, context);
  if (alias?.type !== 'TypeAlias' || !alias.declarationRange) return;
  const union = workspace.get(alias.filePath)?.receiverGuards?.aliases?.[
    positionKey(alias.declarationRange)
  ];
  if (!union || 'arms' in union) return;
  context = {
    ...context,
    scope: makeScopeId({
      filePath: alias.filePath,
      range: alias.declarationRange,
      kind: 'Class',
    }),
    position: alias.declarationRange,
  };
  return { alias, union, context };
}
