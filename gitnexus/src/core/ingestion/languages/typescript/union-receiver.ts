import {
  importNameFiltersAllow,
  makeScopeId,
  rangesOverlap,
  soleBindingDefinition,
  type Range,
  type ReferenceSite,
  type Scope,
  type ScopeId,
  type SourcePosition,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import {
  bindsTypeParameter,
  findAllCallableBindingsInScope,
  findClassBindingInScope,
  findReceiverTypeBinding,
  isShapeLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { immutableAliasTarget } from './callable-aliases.js';
import { numericLiteralValue } from './identifiers.js';
import { functionFamily, projectionDeclarations } from './projection-declarations.js';
import type { declarationScope } from './module-kind.js';
import { uniqueDeclaration } from './index-signatures.js';
import { nonNullableArms } from './interpret.js';
import { combineGuardTests, type Guard } from './receiver-guards.js';
import { TUPLE_BINDING_PREFIX, tupleBinding } from './tuple-elements.js';

export function simpleUnionArm(name: string): boolean {
  return (
    /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(name) && name !== 'null' && name !== 'undefined'
  );
}

export function declaredEarlier({ startLine, startCol }: Range, before?: Range): boolean {
  return (
    !before ||
    startLine < before.startLine ||
    (startLine === before.startLine && startCol < before.startCol)
  );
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
  position: SourcePosition,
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
  if (published && !published.typeOnly) return published.def;
}

type PredicateUse = { name: string; scope: ScopeId; position: SourcePosition };

function declaredPredicateTarget(
  test: PredicateUse,
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
  visit: (file: string, at: Range) => boolean,
) {
  const { name, scope, position } = test;
  if (name.includes('.')) return namespacePredicateTarget(name, scope, position, indexes);
  const options = { position, purpose: 'value' as const, callee: true };
  const visible = findAllCallableBindingsInScope(scope, name, indexes, options);
  if (visible.length) return visible.length === 1 ? visible[0] : undefined;
  // Check the finalized name claim first. A hoisted local function can
  // shadow a const whose initializer copied a predicate from another file.
  const claim = lookupNameClaim(scope, name, indexes, options);
  if (claim.status === 'blocked') return;
  if (claim.imports.length) return soleBindingDefinition(claim.bindings);
  const at = claim.typeBinding?.bindingRange;
  if (at && claim.scope) return copiedPredicateTarget(claim.scope, at, workspace, indexes, visit);
}

function copiedPredicateTarget(
  scope: Scope,
  at: Range,
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
  visit: (file: string, at: Range) => boolean,
) {
  const file = scope.filePath;
  const aliases = workspace.get(file)?.valueAliases;
  if (!aliases) return;
  const original = immutableAliasTarget(scope.id, at, indexes, file, aliases, (_, position) =>
    visit(file, position),
  );
  if (!original) return;
  if ('qualified' in original) {
    if (!visit(file, original.at)) return;
    return namespacePredicateTarget(original.qualified, original.scope, original.at, indexes);
  }
  return soleBindingDefinition(original.bindings);
}

// A written signature takes precedence over the copied implementation.
// Keep its declaration scope for lookup of the predicate's target type.
function predicateSignature(
  test: PredicateUse,
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
) {
  let written: { filePath: string; declarationRange: Range } | undefined;
  const visit = (filePath: string, at: Range) => {
    if (written) return true;
    const annotation = workspace.get(filePath)?.annotatedCallables?.[sourceRangeKey(at)];
    if (typeof annotation === 'string') return false;
    if (annotation) written = { filePath, declarationRange: annotation.range };
    return true;
  };
  let fn = declaredPredicateTarget(test, workspace, indexes, visit);
  if (fn?.type === 'Variable' && fn.nameRange) {
    // Imported alias ranges belong to the exporter. Verify the published
    // declaration before following a module-local copy at that position.
    const id = indexes.moduleScopes.get(fn.filePath);
    const scope = id && indexes.scopeTree.getScope(id);
    const at = scope && scope.typeBindings.get(fn.qualifiedName)?.bindingRange;
    if (!scope || !at || !rangesOverlap(at, fn.nameRange)) return;
    fn = copiedPredicateTarget(scope, at, workspace, indexes, visit);
  }
  if (fn?.type !== 'Function' || !fn.declarationRange || !visit(fn.filePath, fn.declarationRange))
    return;
  const family = !written && functionFamily(fn, indexes);
  if (family && family.signatures.length !== 1) return;
  const selected = written ?? (family ? family.signatures[0] : fn);
  if (!selected.declarationRange) return;
  const { filePath, declarationRange } = selected;
  const predicate =
    workspace.get(filePath)?.receiverGuards?.predicates?.[positionKey(declarationRange)];
  return { filePath, declarationRange, predicate };
}

/** Unknown signatures and conflicting assertions cannot prove an index. */
export function assertedIndex(
  calls: string,
  scope: ScopeId,
  position: SourcePosition,
  indexes: ScopeResolutionIndexes,
) {
  const workspace = projectionDeclarations(indexes);
  if (!workspace) return;
  let narrowed: number | undefined;
  for (const call of calls.split(',')) {
    const [argument, name] = call.split(':');
    const signature = predicateSignature({ name, scope, position }, workspace, indexes);
    if (!signature) return;
    const { predicate } = signature;
    if (!predicate?.assertion || predicate.argument !== Number(argument)) continue;
    const value = numericLiteralValue(predicate.target);
    if (typeof value !== 'number' || (narrowed !== undefined && narrowed !== value)) return;
    narrowed = value;
  }
  return narrowed ?? 'number';
}

export function predicateTarget(
  test: Extract<Guard['test'], { kind: 'predicate' }>,
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
) {
  const fn = predicateSignature(test, workspace, indexes);
  if (!fn) return;
  const target = fn.predicate;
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
export function guardedOwner(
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
