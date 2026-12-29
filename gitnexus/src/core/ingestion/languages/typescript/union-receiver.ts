import {
  makeScopeId,
  rangesOverlap,
  soleBindingDefinition,
  type BindingRef,
  type Range,
  type ReferenceSite,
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
  findValueBindingInScope,
  isShapeLike,
  lookupBindingsAt,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import {
  copiedCallableSource,
  exportedCallableSource,
  namespaceCallableSource,
} from './callable-aliases.js';
import {
  isAnyOrNever,
  isTypeKeyword,
  objectProperty,
  primitiveAlternatives,
} from './argument-evidence.js';
import { callStrictNullChecks } from './global-declarations.js';
import { numericLiteralValue } from './identifiers.js';
import { classScope, type ReceiverFacts } from './awaited.js';
import {
  functionFamily,
  INTERSECTION_LIMIT,
  projectionDeclarations,
} from './projection-declarations.js';
import { type declarationScope, memberShape } from './module-kind.js';
import type { TypeProjections } from './type-projections.js';
import { arrayElement, boundIndexSignature, uniqueDeclaration } from './index-signatures.js';
import { nonNullableArms } from './interpret.js';
import { unsafeDereference } from './destructured-receiver.js';
import { combineGuardTests, type Guard } from './receiver-guards.js';
import {
  isReadonlySequence,
  isWrittenTuple,
  TUPLE_BINDING_PREFIX,
  tupleBinding,
  tupleElements,
} from './tuple-elements.js';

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
// A restricted member carries its declaring class instead of a structural type.
type ReceiverConstraint = string | SymbolDefinition | ReadonlyMap<string, string>;
type MethodInput = { types: readonly string[]; required: number; rest?: true };
type ReceiverMethod = { receiver?: ReceiverConstraint; input?: MethodInput; signature: string };
type PredicateMember = string | SymbolDefinition | ReceiverMethod;
interface GuardIndex {
  files: Workspace;
  sites: ReadonlyMap<string, readonly ReferenceSite[]>;
  predicateShapes?: WeakMap<SymbolDefinition, Map<string, PredicateMember>>;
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

type PredicateUse = { name: string; scope: ScopeId; position: SourcePosition };

function declaredPredicateTarget(
  test: PredicateUse,
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
  visit: (file: string, at: Range) => boolean,
) {
  const { name, scope, position } = test;
  if (name.includes('.')) return namespaceCallableSource(name, scope, position, indexes);
  const options = { position, purpose: 'value' as const, callee: true };
  const visible = findAllCallableBindingsInScope(scope, name, indexes, options);
  if (visible.length) return visible.length === 1 ? visible[0] : undefined;
  // Check the finalized name claim first. A hoisted local function can
  // shadow a const whose initializer copied a predicate from another file.
  const claim = lookupNameClaim(scope, name, indexes, options);
  if (claim.status === 'blocked') return;
  if (claim.imports.length) return soleBindingDefinition(claim.bindings);
  const at = claim.typeBinding?.bindingRange;
  if (at && claim.scope)
    return copiedCallableSource(
      claim.scope,
      at,
      workspace.get(claim.scope.filePath),
      indexes,
      visit,
    );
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
  if (fn?.type === 'Variable' || fn?.type === 'Const')
    fn = exportedCallableSource(fn, workspace, indexes, visit) ?? undefined;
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
  producer?: string,
) {
  if (!site.nameRange) return;
  const scope = indexes.scopeTree.getScope(site.inScope);
  const uses = scope && workspace.get(scope.filePath)?.receiverGuards?.uses;
  if (!uses) return;
  const guards = uses[producer ?? positionKey(site.nameRange)];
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
  return literal && { scope: literal, owner: def.nodeId, name };
}

// The initializer registers its own allocation before a const is readable.
// Match the declaration as property dispatch does. A copy may still alias it.
function differentLiteralOwner(
  scope: ScopeId,
  name: string,
  owner: string,
  indexes: ScopeResolutionIndexes,
) {
  const target = findValueBindingInScope(scope, name, indexes);
  return target?.type === 'Const' && target.freshObject && target.nodeId !== owner;
}

function literalRegistration(
  refs: readonly ReferenceSite[],
  { scope, owner, name }: NonNullable<ReturnType<typeof literalScope>>,
  indexes: ScopeResolutionIndexes,
  member: string,
  key?: string,
) {
  let selected: ReferenceSite | undefined;
  let excluded = false;
  for (const value of refs) {
    if (
      value.propertyOwner?.name === name &&
      value.propertyKey === member &&
      !differentLiteralOwner(value.inScope, name, owner, indexes)
    )
      return;
    if (value.kind !== 'value-ref' || value.inScope !== scope.id || value.propertyOwner) continue;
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
  const refs = guard.sites.get(literal.scope.filePath);
  if (!refs) return;
  const selected = literalRegistration(refs, literal, indexes, site.name, guard.key);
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

function testedConstructor(type: TypeRef, indexes: ScopeResolutionIndexes, files: Workspace) {
  const tested = findClassBindingInScope(type.declaredAtScope, type.rawName, indexes, undefined, {
    purpose: 'value',
    position: type.lookupPosition,
    uniqueQualifiedNameFallback: false,
  });
  if (tested?.type !== 'Class') return;
  const id = tested.nodeId;
  const custom = (key: string) => customInstanceCheck(key, files, indexes);
  if (!custom(id) && !indexes.methodDispatch.mroFor(id).some(custom)) return tested;
}

// Direct alias dispatch starts from a declared owner. A positive test can
// refine it to a descendant, but it cannot replace it with an unrelated class.
export function guardedAliasOwner(
  owner: SymbolDefinition,
  receiver: TypeRef | undefined,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  current?: TypeRef,
  selected?: readonly Guard[],
) {
  const workspace = workspaces.get(indexes.scopeTree)?.files;
  const guards = selected ?? (workspace && guardsForSite(site, indexes, receiver, workspace));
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
        : testedConstructor(test.type, indexes, workspace);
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

type PredicateProjection = Extract<TypeProjections[string], { kind: 'shape' }>;

interface PredicateContext {
  strictNullChecks: boolean | 'mixed';
  indexes: ScopeResolutionIndexes;
  state: GuardIndex;
  staticOnly: (member: SymbolDefinition) => boolean;
}

function predicateField(shape: PredicateProjection, name: string, value: string, optional = false) {
  const modifiers = (shape.readonlyFields?.[':' + name] ? '~' : '') + (optional ? '?' : '');
  return modifiers + value;
}

/** Only a complete positional signature establishes the same contract on two owners. */
export function fixedDeclaredParameters(method: SymbolDefinition) {
  const params = method.declaredParameterTypes;
  if (
    params &&
    method.parameterCount === params.length &&
    method.requiredParameterCount === params.length
  )
    return params;
}

function predicateMethodSignature(method: SymbolDefinition) {
  if (method.typeParameters?.length || !isTypeKeyword(method.returnType)) return;
  const parameters = fixedDeclaredParameters(method);
  if (parameters && parameters.length <= INTERSECTION_LIMIT && parameters.every(isTypeKeyword))
    return '(' + parameters.join(',') + '):' + method.returnType;
}

function predicateTypeOwner(name: string, member: SymbolDefinition, context: PredicateContext) {
  if (!simpleUnionArm(name)) return;
  const { indexes } = context;
  const { filePath, declarationRange: position } = member;
  const scope = makeScopeId({ filePath, range: position, kind: 'Function' });
  if (!indexes.scopeTree.byId.has(scope) || bindsTypeParameter(scope, name, indexes)) return;
  const owner = uniqueDeclaration(name, { scope, position, indexes });
  if (owner?.declarationRange && !owner.typeParameters?.length && isShapeLike(owner.type))
    return owner;
}

// Only compare elements whose subtype relation is equality.
function sequencePrimitive(element: string) {
  return /^(?:number|string|bigint|boolean|symbol)$/u.test(element);
}

// Tuple labels are immaterial. Optional and rest slots are not fixed elements.
function predicateTupleResult(elements: readonly string[] | undefined, immutable = false) {
  if (
    elements?.length &&
    elements.length <= INTERSECTION_LIMIT &&
    elements.every(sequencePrimitive)
  )
    return (immutable ? 'readonly [' : '[') + elements.join(',') + ']';
}

// The array helpers check named containers in their own declaration's scope.
function predicateArrayResult(
  spelling: string,
  member: SymbolDefinition,
  { indexes }: PredicateContext,
  alias?: SymbolDefinition,
) {
  const { filePath, declarationRange: position } = member;
  const scope = makeScopeId({ filePath, range: position, kind: 'Function' });
  if (!indexes.scopeTree.has(scope)) return;
  let element: string | undefined;
  let immutable: boolean;
  if (alias) {
    const signature = boundIndexSignature(spelling, { scope, position, indexes });
    if (signature?.def.nodeId !== alias.nodeId) return;
    if (signature.tuple) return predicateTupleResult(signature.tuple, signature.readonlyTuple);
    if (!signature.array) return;
    element = signature.value;
    immutable = !!signature.readonlyArray || signature.array === 'ReadonlyArray';
  } else {
    const source: TypeRef = {
      rawName: spelling,
      declaredAtScope: scope,
      lookupPosition: position,
      source: 'annotation',
    };
    element = arrayElement(spelling, source, indexes);
    immutable = isReadonlySequence(spelling);
  }
  if (element && sequencePrimitive(element)) return (immutable ? 'readonly ' : '') + element + '[]';
}

// Retain null and undefined here. Different projects can consume the same
// signature with different null policies.
function primitiveUnionResult(arms: readonly string[]) {
  if (
    arms.length <= INTERSECTION_LIMIT &&
    arms.some(sequencePrimitive) &&
    arms.every((arm) => sequencePrimitive(arm) || arm === 'null' || arm === 'undefined')
  )
    return arms.join('|');
}

// Resolve an alias in the signature's scope. A consuming file can have a
// different declaration of that name, or no binding for the name at all.
function predicateResultType(
  spelling: string,
  member: SymbolDefinition,
  context: PredicateContext,
) {
  if (isTypeKeyword(spelling)) return spelling;
  // Only an independent result can be inferred solely from the target.
  if (member.parameterCount === 0 && freeMethodParameter(spelling, member)) return '<T>';
  const arms = primitiveAlternatives(spelling);
  if (arms.length !== 1) return primitiveUnionResult(arms);
  if (isTypeKeyword(arms[0])) return arms[0];
  if (arms[0].endsWith('[]') || arms[0].endsWith('>'))
    return predicateArrayResult(arms[0], member, context);
  if (arms[0].endsWith(']') && arms[0].length <= 4096 && isWrittenTuple(arms[0]))
    return predicateTupleResult(tupleElements(arms[0]), isReadonlySequence(arms[0]));
  const owner = predicateTypeOwner(arms[0], member, context);
  if (owner?.type !== 'TypeAlias') return;
  const facts = context.state.files.get(owner.filePath);
  const at = positionKey(owner.declarationRange);
  const fact = facts?.projections?.[at];
  if (fact?.kind === 'alias' && isTypeKeyword(fact.type)) return fact.type;
  if (fact?.kind === 'opaque' && fact.argumentType?.includes('|'))
    return primitiveUnionResult(primitiveAlternatives(fact.argumentType));
  // A file containing only array aliases can be absent from the projection
  // workspace. The bound index signature still checks the exact declaration.
  if (!facts || facts.indexSignatures?.[at])
    return predicateArrayResult(arms[0], member, context, owner);
}

function freeMethodParameter(name: string, member: SymbolDefinition) {
  return member.typeParameters?.some((p) => p.name === name && !p.bound);
}

function broadInput(type: string) {
  return type === 'unknown' || type === 'any';
}

function restInput(type: string): MethodInput | null | undefined {
  if (type.length > 4096) return;
  const tuple = tupleElements(type);
  if (tuple?.length === 0) return null;
  if (tuple && tuple.length <= INTERSECTION_LIMIT && tuple.every(sequencePrimitive))
    return { types: tuple, required: tuple.length };
  if (type.endsWith('[]') && sequencePrimitive(type.slice(0, -2)))
    return { types: [type.slice(0, -2)], required: 0, rest: true };
}

function knownMethodInput(type: string) {
  return (
    sequencePrimitive(type) ||
    broadInput(type) ||
    (type.endsWith('[]') && sequencePrimitive(type.slice(0, -2)))
  );
}

function methodInputs(types: readonly string[]) {
  let normalized: string[] | undefined;
  for (const [index, type] of types.entries()) {
    if (knownMethodInput(type)) continue;
    if (type.length > 4096 || !type.includes('|')) return;
    const arms = primitiveAlternatives(type);
    // A default before a required argument accepts undefined in its slot
    // without reducing the number of arguments a caller must supply.
    const union =
      arms.length === 2 && broadInput(arms[0]) && arms[1] === 'undefined'
        ? arms[0]
        : primitiveUnionResult(arms);
    if (!union) return;
    normalized ??= types.slice();
    normalized[index] = union;
  }
  return normalized ?? types;
}

/** Null is a proven empty signature. Undefined is incomplete evidence.
 * Preserve the written parameter types when receiver lookup erases a suffix. */
function predicateInput(member: SymbolDefinition): MethodInput | null | undefined {
  if (member.parameterCount === 0) return null;
  const types = member.declaredParameterTypes ?? member.parameterTypes;
  const required = member.requiredParameterCount;
  if (!types?.length || types.length > INTERSECTION_LIMIT || required === undefined) return;
  if (
    member.parameterCount === undefined &&
    types.length === 1 &&
    member.parameterTypes?.at(-1) === 'params'
  )
    return restInput(types[0]);
  if (member.parameterCount !== types.length) return;
  const inputs = methodInputs(types);
  if (inputs) return { types: inputs, required };
  // A single unconstrained slot can take its type from the matching argument.
  if (types.length === 1 && freeMethodParameter(types[0], member))
    return { types: ['<T>'], required };
}

/** A getter and a method can have identical parameter and return metadata.
 * Use only instance calls, keeping an explicit signature ahead of the body. */
function predicateMethodResult(
  name: string,
  member: SymbolDefinition,
  shape: PredicateProjection,
  context: PredicateContext,
  input: MethodInput | null | undefined,
) {
  if (member.type !== 'Method' || input === undefined) return;
  const at = positionKey(member.declarationRange);
  let result = member.returnType;
  if (result) {
    const type = predicateResultType(result, member, context);
    if (!type) return;
    result = ':' + type;
  } else {
    if (member.isOverloadSignature) return;
    const inferred = shape.methodResults?.[name === 'constructor' ? at : ':' + name];
    if (inferred === 'void') result = ':void';
    else if (inferred?.startsWith(':')) result = inferred;
    else return;
  }
  return predicateField(shape, name, result, shape.optionalFields?.[at]);
}

/** Named receiver constraints use their declaration rather than its spelling.
 * Keep an inline field in the same representation as a declaration shape. */
function receiverConstraint(
  receiver: string,
  member: SymbolDefinition,
  context: PredicateContext,
): ReceiverConstraint | undefined {
  if (receiver === 'this' || isTypeKeyword(receiver)) return receiver;
  if (receiver.startsWith('{') && receiver.endsWith('}')) {
    if (receiver.length > 4096 || receiver.includes('|')) return;
    const field = objectProperty(receiver.slice(1, -1).trim().replace(/[;,]$/u, ''));
    const kind = field?.alternatives[0];
    if (field && (kind === 'number' || kind === 'string' || kind === 'boolean'))
      return new Map([[field.name, (field.optional ? '?#' : '#') + kind]]);
    return;
  }
  return predicateTypeOwner(receiver, member, context);
}

function predicateMemberType(
  owner: SymbolDefinition,
  name: string,
  member: SymbolDefinition,
  shape: PredicateProjection,
  context: PredicateContext,
) {
  const { files } = context.state;
  const at = positionKey(member.declarationRange);
  if (shape.restrictions?.[at]) return owner;
  const facts = files.get(owner.filePath)?.indexedInvocations;
  const accessor = shape.accessors?.[at];
  if (member.type === 'Property' || accessor) {
    const tag = accessor ? undefined : declaredTag(owner, files, name);
    if (tag !== undefined) return predicateField(shape, name, '=' + tag);
    // Mutable initializers widen to primitive types. Keep optional fields
    // distinct from required ones and from exact literal discriminants.
    const field = memberShape(member, facts);
    if (typeof field !== 'string' || field === 'object' || field === 'primitive')
      return member.nodeId;
    // A getter without a setter contributes a required, readonly property.
    if (accessor) return '~#' + field;
    return predicateField(shape, name, '#' + field, shape.nonRequired?.includes(name));
  }
  const input = predicateInput(member);
  const signature =
    predicateMethodResult(name, member, shape, context, input) ??
    (member.isOverloadSignature ? predicateMethodSignature(member) : undefined);
  if (!signature) return member.nodeId;
  const receiver = facts?.contractReceivers?.[at];
  if (receiver && receiver !== 'unknown' && !isAnyOrNever(receiver))
    return {
      receiver: receiverConstraint(receiver, member, context),
      signature,
      input: input ?? undefined,
    };
  return input ? { signature, input } : signature;
}

// Private names denote their declaration. A subclass can introduce a
// second #id while still carrying the one inherited from its parent.
function predicateMemberKey(name: string, member: SymbolDefinition) {
  return name.startsWith('#') ? member.nodeId : name;
}

// At a shared method name, only the instance declaration contributes to
// a predicate. A single written overload describes the public signature.
function pairedPredicateMethod(
  name: string,
  entries: readonly BindingRef[],
  shape: PredicateProjection,
  staticOnly: PredicateContext['staticOnly'],
) {
  if (entries.length !== 2) return;
  const [{ def: a }, { def: b }] = entries;
  if (a.type !== 'Method' || b.type !== 'Method') return;
  if (!shape.nonRequired?.includes(name))
    return a.isOverloadSignature && !b.isOverloadSignature ? a : undefined;
  const firstStatic = staticOnly(a);
  if (firstStatic !== staticOnly(b)) return firstStatic ? b : a;
}

// A declaration can contain both a real constructor and an instance
// method named ["constructor"]. Only the latter contributes a member.
function instanceConstructorMember(
  entries: readonly BindingRef[],
  facts: TypeProjections[string] | undefined,
) {
  if (facts?.kind !== 'constructor-members') return;
  let instance: SymbolDefinition | null = null;
  for (const { def } of entries) {
    if (!def.declarationRange) return;
    const role = facts.members[positionKey(def.declarationRange)]?.role;
    if (!role) return;
    if (role !== 'instance') continue;
    if (instance) return;
    instance = def;
  }
  return instance;
}

// Null is a known non-instance declaration. Missing evidence leaves the
// entire shape unresolved, including ambiguous computed names.
function predicateBinding(
  name: string,
  entries: readonly BindingRef[],
  shape: PredicateProjection,
  owner: SymbolDefinition,
  context: PredicateContext,
) {
  if (name === 'constructor' && shape.explicitConstructor) {
    if (entries.length === 1) return null;
    return instanceConstructorMember(
      entries,
      context.state.files.get(owner.filePath)?.projections?.constructors,
    );
  }
  const { staticOnly } = context;
  if (entries.length !== 1) return pairedPredicateMethod(name, entries, shape, staticOnly);
  const member = soleBindingDefinition(entries);
  if (!member?.declarationRange) return;
  if (owner.type !== 'Class' || !shape.nonRequired?.includes(name)) return member;
  const instance =
    member.type === 'Method'
      ? !staticOnly(member)
      : shape.optionalFields?.[positionKey(member.declarationRange)];
  return instance ? member : null;
}

function collectPredicateParameters(
  owner: SymbolDefinition,
  members: Map<string, PredicateMember>,
  shape: PredicateProjection,
  files: Workspace,
  optional: boolean,
) {
  const fields = optional ? shape.optionalParameterProperties : shape.parameterProperties;
  for (const key in fields) {
    const name = key.slice(1);
    // Visit the most-derived declaration first, including a public override.
    if (members.has(name)) continue;
    const field = fields[key];
    let type: PredicateMember = owner.nodeId;
    if (shape.restrictions?.['parameter' + key]) type = owner;
    else if (typeof field === 'string') type = predicateField(shape, name, '#' + field, optional);
    else {
      const tag = declaredTag(owner, files, name);
      if (tag !== undefined) type = predicateField(shape, name, '=' + tag);
    }
    members.set(name, type);
    if (members.size > INTERSECTION_LIMIT) return false;
  }
  return true;
}

/** A new instance key can make a subclass strictly narrower, including
 * an optional member. A static member can never change the instance type. */
function collectPredicateMembers(
  owner: SymbolDefinition,
  members: Map<string, PredicateMember>,
  context: PredicateContext,
) {
  const {
    indexes,
    state: { files },
  } = context;
  if (!owner.declarationRange || owner.typeParameters?.length) return;
  const shape = files.get(owner.filePath)?.projections?.[positionKey(owner.declarationRange)];
  if (shape?.kind !== 'shape') return;
  const bindings = classScope(indexes, owner.nodeId)?.bindings;
  if (!bindings || shape.members > INTERSECTION_LIMIT || bindings.size > shape.members) return;
  let declarations = 0;
  for (const [name, entries] of bindings) {
    declarations += entries.length;
    if (declarations > shape.members) return;
    if (members.has(name)) continue;
    const member = predicateBinding(name, entries, shape, owner, context);
    if (member === null) continue;
    if (!member?.declarationRange) return;
    members.set(
      predicateMemberKey(name, member),
      predicateMemberType(owner, name, member, shape, context),
    );
  }
  return (
    declarations === shape.members &&
    members.size <= INTERSECTION_LIMIT &&
    (!shape.parameterProperties ||
      collectPredicateParameters(owner, members, shape, files, false)) &&
    (!shape.optionalParameterProperties ||
      collectPredicateParameters(owner, members, shape, files, true))
  );
}

function predicateShape(owner: SymbolDefinition, context: PredicateContext) {
  const { indexes, state } = context;
  const cached = state.predicateShapes?.get(owner);
  if (cached) return cached;
  const path = indexes.methodDispatch.mroFor(owner.nodeId);
  if (path.length >= INTERSECTION_LIMIT) return;
  const members = new Map<string, PredicateMember>();
  if (!collectPredicateMembers(owner, members, context)) return;
  for (const id of path) {
    const base = indexes.defs.get(id);
    if (!base || !collectPredicateMembers(base, members, context)) return;
  }
  state.predicateShapes ??= new WeakMap();
  state.predicateShapes.set(owner, members);
  return members;
}

// Literal tags retain their primitive kind so 0, 0n and '0' cannot alias.
const literalFieldTypes: Readonly<Record<string, string>> = {
  n: '#number',
  s: '#string',
  b: '#boolean',
  i: '#bigint',
};

function stricterPredicateField(
  target: string,
  source: string,
  required: boolean,
  context: PredicateContext,
) {
  const left = scalarReceiverField(target);
  const right = scalarReceiverField(source);
  if (!left && !right) return;
  if (!left || !right) {
    // A method or callback cannot satisfy a scalar field. An arity
    // alone says nothing about compatibility between two callbacks.
    const value = left ? source : target;
    if (value.startsWith(':') || value.startsWith('(')) return true;
    const member = context.indexes.defs.get(value);
    if (!member) return;
    const shape = memberShape(member, context.state.files.get(member.filePath)?.indexedInvocations);
    if (typeof shape === 'number' || typeof shape === 'object') return true;
    return;
  }
  if (required) return true;
  if (target.startsWith('#') && source.startsWith('='))
    return target !== literalFieldTypes[source[1]];
  return true;
}

// A fixed tuple can also supply an array if every slot has the requested
// element type. A readonly source cannot supply a mutable target.
function acceptsPredicateArray(target: string, source: string) {
  if (!source.endsWith(']')) return false;
  const readonlyPrefix = ':readonly ';
  if (target === ':object' || target === readonlyPrefix + source.slice(1)) return true;
  if (!target.endsWith('[]') || source.endsWith('[]')) return false;
  const immutable = target.startsWith(readonlyPrefix);
  if (!immutable && source.startsWith(readonlyPrefix)) return false;
  const element = target.slice(immutable ? readonlyPrefix.length : 1, -2);
  return source
    .slice(source.indexOf('[') + 1, -1)
    .split(',')
    .every((item) => item === element);
}

function stricterNullableResult(target: string, context: PredicateContext) {
  const strict = context.strictNullChecks;
  if (strict === 'mixed') return;
  if (strict) return true;
  return target === ':null' || target === ':undefined' || target === ':<T>' ? 'equivalent' : false;
}

function stricterPrimitiveUnion(target: string, source: string, context: PredicateContext) {
  const options = new Set(target.slice(1).split('|'));
  let nullable = false;
  for (const arm of source.slice(1).split('|')) {
    if (options.has(arm)) continue;
    if (arm !== 'null' && arm !== 'undefined') return true;
    nullable = true;
  }
  return nullable ? stricterNullableResult(target, context) : false;
}

// An unconstrained result can be instantiated as never.
function universalMethodResult(result: string) {
  return result === ':never' || result === ':<T>';
}

// A void target discards the result. A method that never returns meets any
// result contract. Null and undefined also depend on the consuming program.
function stricterPredicateResult(target: string, source: string, context: PredicateContext) {
  if (target === ':void') return source === ':any' || source === ':unknown' ? 'equivalent' : false;
  // For otherwise equivalent shapes, TypeScript prefers unknown over any.
  if (target === ':unknown' && source === ':any') return 'narrower';
  if (target === ':any' || target === ':unknown') return source === ':void' ? 'equivalent' : false;
  if (universalMethodResult(source)) return universalMethodResult(target) ? 'equivalent' : false;
  if (target === ':never') return true;
  if (source.includes('|') || target.includes('|'))
    return stricterPrimitiveUnion(target, source, context);
  if (source === ':null' || source === ':undefined') return stricterNullableResult(target, context);
  return !acceptsPredicateArray(target, source);
}

/** True excludes this peer, false admits it. Missing evidence stays unknown. */
function stricterPredicateMember(
  name: string,
  member: string,
  peer: string | undefined,
  context: PredicateContext,
) {
  if (peer === member) return false;
  if (!peer) {
    // Object.constructor has type Function. It provides no declared call
    // signature and cannot satisfy a primitive property either.
    if (name === 'constructor' && /^\??[:#=]/u.test(member)) return true;
    return Object.hasOwn(Object.prototype, name) ? undefined : true;
  }
  const optional = member.startsWith('?');
  const peerOptional = peer.startsWith('?');
  const target = optional ? member.slice(1) : member;
  const source = peerOptional ? peer.slice(1) : peer;
  const required = peerOptional && !optional;
  if (target === source) return required;
  if (!target.startsWith(':') || !source.startsWith(':'))
    return stricterPredicateField(target, source, required, context);
  if (required) return true;
  const relation = stricterPredicateResult(target, source, context);
  // A required peer already has a more specific member than an optional target.
  return typeof relation === 'string' && optional && !peerOptional ? false : relation;
}

function receiverFields(receiver: ReceiverConstraint, context: PredicateContext) {
  if (typeof receiver === 'string') return;
  return 'nodeId' in receiver ? predicateShape(receiver, context) : receiver;
}

function scalarReceiverField(value: PredicateMember | undefined) {
  if (typeof value !== 'string') return;
  const field = value.startsWith('~') ? value.slice(1) : value;
  const kind = field[field.startsWith('?') ? 1 : 0];
  if (kind === '#' || kind === '=') return field;
}

// An absent required key can rule out a receiver even when a different field
// is recursive. Do not follow methods back to the same explicit receiver.
function acceptsReceiverField(
  name: string,
  value: PredicateMember,
  peer: PredicateMember | undefined,
  context: PredicateContext,
) {
  const field = scalarReceiverField(value);
  if (peer !== undefined) {
    const other = scalarReceiverField(peer);
    if (!field || !other) return;
    const result = stricterPredicateMember(name, field, other, context);
    if (typeof result === 'boolean') return !result;
    return;
  }
  if (Object.hasOwn(Object.prototype, name)) return field ? false : undefined;
  if (field) return field.startsWith('?');
  const method = typeof value === 'object' && 'receiver' in value ? value.signature : value;
  if (typeof method === 'string' && method.startsWith(':')) return false;
}

function acceptsReceiverFields(
  target: ReadonlyMap<string, PredicateMember>,
  source: ReadonlyMap<string, PredicateMember>,
  context: PredicateContext,
) {
  let overlap = !target.size || !source.size;
  let unknown = false;
  for (const [name, value] of target) {
    const peer = source.get(name);
    const accepts = acceptsReceiverField(name, value, peer, context);
    if (accepts === false) return false;
    if (accepts === undefined) unknown = true;
    if (peer !== undefined || Object.hasOwn(Object.prototype, name)) overlap = true;
  }
  if (!overlap || !unknown) return overlap;
}

const intrinsicReceivers: Readonly<Record<string, object>> = {
  string: String.prototype,
  boolean: Boolean.prototype,
  number: Number.prototype,
  bigint: BigInt.prototype,
  symbol: Symbol.prototype,
};

function compareScalarReceiver(keyword: string, fields: ReadonlyMap<string, PredicateMember>) {
  if (!sequencePrimitive(keyword)) return;
  if (fields.size === 0) return 'equivalent';
  if (keyword === 'string' && fields.has('length')) {
    const length = scalarReceiverField(fields.get('length'));
    if (fields.size === 1 && (length === '#number' || length === '?#number')) return 'equivalent';
    return;
  }
  if (keyword === 'symbol' && fields.has('description')) return;
  // Other public members of the boxed primitives are methods. Do not compare
  // their signatures against an opaque field or receiver.
  for (const [name, value] of fields)
    if (!scalarReceiverField(value) && name in intrinsicReceivers[keyword]) return;
  return true;
}

function compareReceiverShapes(
  target: ReceiverConstraint,
  source: ReceiverConstraint,
  context: PredicateContext,
) {
  const a = receiverFields(target, context);
  const b = receiverFields(source, context);
  if (a && b) {
    const forward = acceptsReceiverFields(a, b, context);
    if (forward) return 'equivalent';
    const reverse = acceptsReceiverFields(b, a, context);
    if (reverse) return 'equivalent';
    if (forward === false && reverse === false) return true;
    return;
  }
  const fields = a ?? b;
  const keyword = a ? source : target;
  if (!fields || typeof keyword !== 'string') return;
  if (keyword === 'object') return 'equivalent';
  if (keyword === 'null' || keyword === 'undefined' || keyword === 'void') return true;
  return compareScalarReceiver(keyword, fields);
}

// Methods compare receivers in either direction. An implementation with
// this: void accepts any receiver, but the converse need not hold.
function comparePredicateReceivers(
  target: ReceiverConstraint | undefined,
  source: ReceiverConstraint | undefined,
  context: PredicateContext,
) {
  if (!target || !source) return;
  if (target === source) return 'equivalent';
  if (
    (target === 'void' && source === 'undefined') ||
    (target === 'undefined' && source === 'void')
  )
    return 'equivalent';
  if (target === 'null' || source === 'null' || target === 'undefined' || source === 'undefined') {
    const strict = context.strictNullChecks;
    if (strict === 'mixed') return;
    if (!strict) return 'equivalent';
  }
  if (source === 'void') return false;
  if (
    typeof target === 'string' &&
    typeof source === 'string' &&
    isTypeKeyword(target) &&
    isTypeKeyword(source)
  )
    return true;
  return compareReceiverShapes(target, source, context);
}

function inputSlot(input: MethodInput, index: number) {
  return input.types[input.rest ? 0 : index];
}

function slotAlternatives(type: string, optional: boolean, strict: boolean) {
  const arms = type.split('|');
  if (!strict) return arms.filter((arm) => arm !== 'null' && arm !== 'undefined');
  if (optional) arms.push('undefined');
  return arms;
}

// Method parameters are bivariant. Only the forward relation counts for
// the strict arity check when a source slot can be omitted.
function relatedMethodInputs(
  source: string,
  target: string,
  sourceOptional: boolean,
  targetOptional: boolean,
  strictNullChecks: boolean,
) {
  const omitted = sourceOptional && !targetOptional;
  if (
    broadInput(source) ||
    broadInput(target) ||
    source === '<T>' ||
    (source === target && !source.includes('|'))
  ) {
    return omitted && optionalInputIsSubtype(source, target, strictNullChecks)
      ? 'ordinary'
      : 'strict';
  }
  if (!source.includes('|') && !target.includes('|')) return false;
  const from = slotAlternatives(source, sourceOptional, strictNullChecks);
  const to = slotAlternatives(target, targetOptional, strictNullChecks);
  if (from.every((arm) => to.includes(arm))) return omitted ? 'ordinary' : 'strict';
  return to.every((arm) => from.includes(arm)) ? 'strict' : false;
}

// Strict subtyping excludes any → unknown, even though the two types
// are related in the reverse direction. Optional scalars include undefined.
function optionalInputIsSubtype(from: string, to: string, strictNullChecks: boolean) {
  if (to === 'unknown') return from !== 'any';
  if (to === 'any') return true;
  return !strictNullChecks && !broadInput(from);
}

/** The strict subtype pass counts optional and rest slots. Both passes
 * compare method inputs bivariantly. Only the ordinary pass permits extra
 * positions that callers can omit. */
function inputRelation(source: MethodInput, target: MethodInput, strictNullChecks: boolean) {
  if (!target.rest && source.required > target.types.length) return false;
  let strict = target.rest || (!source.rest && source.types.length <= target.types.length);
  const count = Math.max(source.types.length, target.types.length);
  for (let i = 0; i < count; i++) {
    const from = inputSlot(source, i),
      to = inputSlot(target, i);
    if (!from || !to) break;
    const relation = relatedMethodInputs(
      from,
      to,
      i >= source.required,
      i >= target.required,
      strictNullChecks,
    );
    if (!relation) return false;
    if (relation === 'ordinary') strict = false;
  }
  return strict ? 'strict' : 'ordinary';
}

function compareMethodInputs(
  target: ReceiverMethod | undefined,
  source: ReceiverMethod | undefined,
  context: PredicateContext,
) {
  if (!source?.input) return target?.input ? false : 'equivalent';
  if (!target?.input) return source.input.required ? true : 'narrower';
  if (context.strictNullChecks === 'mixed') return;
  const forward = inputRelation(source.input, target.input, context.strictNullChecks);
  if (!forward) return true;
  const reverse = inputRelation(target.input, source.input, context.strictNullChecks);
  if (reverse !== 'strict') return false;
  return forward === 'strict' ? 'equivalent' : 'narrower';
}

function comparePredicateMethod(
  name: string,
  member: string | ReceiverMethod,
  peer: string | ReceiverMethod | undefined,
  context: PredicateContext,
) {
  const target = typeof member === 'string' ? member : member.signature;
  const source = typeof peer === 'object' ? peer.signature : peer;
  const result =
    target === source ? 'equivalent' : stricterPredicateMember(name, target, source, context);
  if (result === true || result === undefined) return result;
  const left = typeof member === 'object' ? member : undefined;
  const right = typeof peer === 'object' ? peer : undefined;
  const inputs = compareMethodInputs(left, right, context);
  if (inputs === true) return true;
  const receiver =
    left && right && 'receiver' in left && 'receiver' in right
      ? comparePredicateReceivers(left.receiver, right.receiver, context)
      : 'equivalent';
  if (receiver !== 'equivalent') return receiver;
  if (inputs === 'equivalent' || inputs === result) return result;
  if (result === 'equivalent') return inputs;
  if (inputs !== undefined) return false;
}

function comparePredicateMember(
  name: string,
  member: PredicateMember,
  peer: PredicateMember | undefined,
  ancestors: readonly string[],
  context: PredicateContext,
) {
  // A descendant may widen a protected member to public. A sibling
  // override has its own declaring class, even with the same name.
  if (typeof member === 'object' && 'nodeId' in member) return !ancestors.includes(member.nodeId);
  if (typeof peer === 'object' && 'nodeId' in peer) return true;
  if (typeof member === 'object' || typeof peer === 'object')
    return comparePredicateMethod(name, member, peer, context);
  if (peer?.startsWith('~')) {
    peer = peer.slice(1);
    if (peer === member) return 'narrower';
  }
  return stricterPredicateMember(
    name,
    member.startsWith('~') ? member.slice(1) : member,
    peer,
    context,
  );
}

// Bind polymorphic this to the compared instance, including an inherited
// method. Object and primitive augmentations may supply an otherwise missing key.
function instanceMethod(
  member: PredicateMember,
  other: PredicateMember | undefined,
  owner: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
) {
  if (typeof member !== 'object' || !('receiver' in member)) return member;
  if (typeof other !== 'object' || !('receiver' in other)) return member;
  const receiver = member.receiver;
  if (!receiver || !other.receiver || receiver === other.receiver) return member;
  let name = 'Object';
  if (typeof receiver === 'string' && receiver !== 'this') {
    if (
      !sequencePrimitive(receiver) ||
      (typeof other.receiver === 'string' && other.receiver !== 'this')
    )
      return member;
    name = receiver === 'bigint' ? 'BigInt' : receiver[0].toUpperCase() + receiver.slice(1);
  }
  const scope = indexes.moduleScopes.get(owner.filePath);
  if (!scope || lookupNameClaim(scope, name, indexes, { purpose: 'type' }).status !== 'absent')
    return { ...member, receiver: undefined };
  return receiver === 'this' ? { ...member, receiver: owner } : member;
}

/** A candidate may already match the tested shape without naming its class.
 * Distinguish conflicting discriminants from incomplete member evidence. */
function stricterPredicate(
  target: SymbolDefinition,
  owner: SymbolDefinition,
  context: PredicateContext,
  ancestors: readonly string[],
) {
  const child = predicateShape(target, context);
  const base = predicateShape(owner, context);
  if (!child || !base) return;
  // A mutable field or a safer method result can make an otherwise
  // equivalent target more specific. Extra keys on the peer prevent that.
  let sameShape = child.size === base.size;
  let narrower = false;
  let unknown = false;
  for (const [name, member] of child) {
    const peer = base.get(name);
    if (member === peer) continue;
    const result = comparePredicateMember(
      name,
      instanceMethod(member, peer, target, context.indexes),
      peer && instanceMethod(peer, member, owner, context.indexes),
      ancestors,
      context,
    );
    if (result === true) return true;
    if (result === 'narrower') narrower = true;
    else if (result !== 'equivalent') sameShape = false;
    if (result === undefined) unknown = true;
  }
  if (!unknown) return sameShape && narrower;
}

function predicateMembers(
  candidates: SymbolDefinition[],
  target: SymbolDefinition,
  negate: boolean,
  context: PredicateContext,
) {
  const remaining: SymbolDefinition[] = [];
  const { methodDispatch } = context.indexes;
  const ancestry = methodDispatch.mroFor(target.nodeId);
  for (const owner of candidates) {
    const ancestors = methodDispatch.mroFor(owner.nodeId);
    const strict =
      owner.nodeId !== target.nodeId &&
      !ancestors.includes(target.nodeId) &&
      stricterPredicate(target, owner, context, ancestors);
    if (strict === undefined) return [];
    if (strict === negate) remaining.push(owner);
    else if (!negate && ancestry.includes(owner.nodeId)) remaining.push(target);
  }
  return remaining;
}

// A shared caller can have different peers in each program. Rank their union
// once, allowing only an owner that survives both checks to win.
function sharedPredicateMembers(
  candidates: SymbolDefinition[],
  target: SymbolDefinition,
  negate: boolean,
  context: PredicateContext,
) {
  const strict = predicateMembers(candidates, target, negate, {
    ...context,
    strictNullChecks: true,
  });
  if (!strict.length) return null;
  const loose = predicateMembers(candidates, target, negate, {
    ...context,
    strictNullChecks: false,
  });
  if (!loose.length) return null;
  if (
    strict.length === loose.length &&
    strict.every((owner, i) => owner.nodeId === loose[i].nodeId)
  )
    return strict.length === 1 ? strict[0] : strict;
  const owners = new Map(strict.map((owner) => [owner.nodeId, owner]));
  const agreed = new Set<string>();
  for (const owner of loose) {
    if (owners.has(owner.nodeId)) agreed.add(owner.nodeId);
  }
  if (!agreed.size) return null;
  for (const owner of loose) owners.set(owner.nodeId, owner);
  return owners.size === 1 ? strict[0] : { agreed, candidates: [...owners.values()] };
}

// Generic inputs and receiver selection share the captured declarations even
// when their workspace indexes are built at different times.
const opaqueStatics = new WeakMap<
  NonNullable<ReceiverFacts['staticMemberBlockers']>,
  Set<ScopeId>
>();

function customInstanceCheck(id: string, files: Workspace, indexes: ScopeResolutionIndexes) {
  const body = classScope(indexes, id);
  if (!body || body.bindings.has('[Symbol.hasInstance]')) return true;
  const blocked = files.get(body.filePath)?.staticMemberBlockers;
  if (!blocked) return false;
  // A computed static key can be an alias for Symbol.hasInstance. Index it
  // only when testing a class from a file with opaque static declarations.
  let classes = opaqueStatics.get(blocked);
  if (!classes) {
    classes = new Set();
    for (const { scope, key } of blocked) if (key === null) classes.add(scope);
    opaqueStatics.set(blocked, classes);
  }
  return classes.has(body.id);
}

// A failed ordinary instanceof check excludes the constructor and its
// descendants. Structural peers can have entirely different prototypes.
function instanceTest(type: TypeRef, files: Workspace, indexes: ScopeResolutionIndexes) {
  const tested = testedConstructor(type, indexes, files);
  if (!tested) return;
  const id = tested.nodeId;
  return (owner: SymbolDefinition) =>
    owner.nodeId === id || indexes.methodDispatch.mroFor(owner.nodeId).includes(id);
}

export function excludedInstance(
  site: ReferenceSite,
  receiver: TypeRef,
  indexes: ScopeResolutionIndexes,
  argumentFiles?: Workspace,
) {
  // Generic arguments are selected before the receiver index is installed.
  const files = argumentFiles ?? workspaces.get(indexes.scopeTree)?.files;
  if (!files) return;
  const guards = guardsForSite(
    site,
    indexes,
    receiver,
    files,
    argumentFiles && sourceRangeKey(site.atRange),
  );
  if (!guards?.length) return;
  const tests: ((owner: SymbolDefinition) => boolean)[] = [];
  for (const { test, negate } of guards) {
    if (!negate || test.kind !== 'instanceof') return;
    const matches = instanceTest(test.type, files, indexes);
    if (!matches) return;
    tests.push(matches);
  }
  return tests.length === 1
    ? tests[0]
    : (owner: SymbolDefinition) => tests.some((test) => test(owner));
}

function sameAliasMember(member: PredicateMember, peer: PredicateMember | undefined) {
  if (member === peer) return true;
  if (
    typeof member !== 'object' ||
    !('signature' in member) ||
    typeof peer !== 'object' ||
    !('signature' in peer) ||
    member.signature !== peer.signature
  )
    return false;
  if ('receiver' in member || 'receiver' in peer) {
    if (member.receiver === undefined || member.receiver !== peer.receiver) return false;
  }
  const left = member.input;
  const right = peer.input;
  if (!left || !right) return left === right;
  return (
    left.required === right.required &&
    left.rest === right.rest &&
    left.types.length === right.types.length &&
    left.types.every((type, i) => type === right.types[i])
  );
}

// An assignment may retain only one side of an unguarded alias. Method
// order is safe here only when the entire instance shapes agree.
function equivalentAliasMembers(candidates: SymbolDefinition[], context: PredicateContext) {
  let first: Map<string, PredicateMember> | undefined;
  for (const owner of candidates) {
    const shape = predicateShape(owner, context);
    if (!shape) return;
    first ??= shape;
    if (first.size !== shape.size) return;
    for (const [key, member] of shape) if (!sameAliasMember(member, first.get(key))) return;
  }
  return candidates;
}

function unionDeclarations(
  names: readonly string[],
  context: Parameters<typeof uniqueDeclaration>[1],
) {
  const owners: SymbolDefinition[] = [];
  for (const name of names) {
    const owner = uniqueDeclaration(name, context);
    if (
      !owner ||
      !isShapeLike(owner.type) ||
      bindsTypeParameter(context.scope, name, context.indexes)
    )
      return;
    owners.push(owner);
  }
  return owners;
}

function narrowGuardedMembers(
  names: readonly string[],
  guards: readonly Guard[] | null | undefined,
  state: GuardIndex,
  context: Parameters<typeof uniqueDeclaration>[1],
  staticOnly: PredicateContext['staticOnly'],
  site: ReferenceSite,
) {
  const { indexes } = context;
  const workspace = state.files;
  if (guards === null) return null;
  if (guards === undefined && names.length > INTERSECTION_LIMIT) return;
  if (!names.every(simpleUnionArm)) return;
  const owners = unionDeclarations(names, context);
  if (!owners) return null;
  let candidates = owners;
  if (guards === undefined)
    return equivalentAliasMembers(candidates, {
      indexes,
      state,
      staticOnly,
      strictNullChecks: callStrictNullChecks(site, indexes),
    });
  let narrowed = false;
  let predicate = false;
  let unknownTag = false;
  function applyGuard({ test, negate }: Guard) {
    if (test.kind === 'predicate') {
      const target = predicateTarget(test, workspace, indexes)?.owner;
      // An ordinary boolean function contributes no type fact.
      if (!target) return;
      const comparison = {
        indexes,
        state,
        staticOnly,
        strictNullChecks: callStrictNullChecks(site, indexes),
      };
      if (comparison.strictNullChecks === 'mixed' && guards?.length === 1)
        return sharedPredicateMembers(candidates, target, negate, comparison);
      candidates = predicateMembers(candidates, target, negate, comparison);
      predicate = true;
    } else if (test.kind === 'instanceof' && negate) {
      const excluded = instanceTest(test.type, workspace, indexes);
      candidates = excluded ? candidates.filter((owner) => !excluded(owner)) : [];
      predicate = true;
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
  for (const guard of guards) {
    const shared = applyGuard(guard);
    if (shared !== undefined) return shared;
  }
  if (!narrowed) return unknownTag ? null : undefined;
  const [selected] = candidates;
  if (!selected) return null;
  if (candidates.every((owner) => owner.nodeId === selected.nodeId)) return selected;
  return predicate ? candidates : null;
}

// Skip a full lexical lookup for ordinary named classes. A renamed import
// can still expose a type alias absent under this name in the global index.
function possibleReceiverAlias(
  receiver: TypeRef,
  spelling: string,
  indexes: ScopeResolutionIndexes,
) {
  if (receiver.source !== 'annotation' && receiver.source !== 'parameter-annotation') return false;
  if (spelling.includes('|')) return false;
  const named = indexes.qualifiedNames.get(spelling);
  if (
    named.length > INTERSECTION_LIMIT ||
    named.some((id) => indexes.defs.get(id)?.type === 'TypeAlias')
  )
    return true;
  const scope = indexes.scopeTree.getScope(receiver.declaredAtScope);
  const module = scope && indexes.moduleScopes.get(scope.filePath);
  if (!module) return false;
  const bindings = lookupBindingsAt(module, spelling, indexes);
  return bindings.length > 1 || bindings[0]?.def.type === 'TypeAlias';
}

// A negative predicate removes an alternative, but it does not make an
// optional parameter or a nullable union safe to dereference.
function unsafeUnionAccess(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  receiver: TypeRef,
  workspace: Workspace,
  spelling: string | readonly string[],
  tests?: readonly Guard[] | null,
) {
  // Check only unions that still need owner selection. An ordinary
  // binding can already name one class. Projected fields and tuple slots
  // have their own checks at the binding, including guards on saved reads.
  if (typeof spelling === 'string' && !receiver.rawName.includes('|')) return false;
  if (tests?.some(({ negate }) => !negate)) return false;
  const nullable =
    typeof spelling === 'string'
      ? /\b(?:null|undefined)\b/u.test(spelling)
      : spelling.includes('null') || spelling.includes('undefined');
  const parameter = receiver.source === 'parameter-annotation' && receiver.bindingRange;
  if (!nullable && !parameter) return false;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const guards = file ? workspace.get(file)?.receiverGuards : undefined;
  const checked = site.nameRange
    ? guards?.optionalAccess?.[positionKey(site.nameRange)]
    : undefined;
  if (checked === true || callStrictNullChecks(site, indexes) === false) return false;
  if (
    parameter &&
    guards?.optionalParameters?.[positionKey(parameter)] &&
    checked !== 'undefined' &&
    indexes.scopeTree.getScope(receiver.declaredAtScope)?.filePath === file
  )
    return true;
  return nullable && unsafeDereference(spelling, 'definedTupleDefault' in receiver, checked);
}

function strictTagGuard(guards: readonly Guard[] | null | undefined) {
  if (guards?.length !== 1) return;
  const [{ test, negate }] = guards;
  if (!negate && test.kind === 'tag' && !test.samePrimitive) return test;
}

/** A predicate is resolved in its own scope. The argument may use a different alias. */
export function guardedOwner(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  receiver: TypeRef,
  spelling: string,
  staticOnly: PredicateContext['staticOnly'],
) {
  const state = workspaces.get(indexes.scopeTree);
  if (!state) return;
  const workspace = state.files;
  const guards = guardsForSite(site, indexes, receiver, workspace);
  if (guards === undefined && !possibleReceiverAlias(receiver, spelling, indexes))
    return unsafeUnionAccess(site, indexes, receiver, workspace, spelling) ? null : undefined;
  if (spelling.startsWith(TUPLE_BINDING_PREFIX))
    return guards && (guardedTupleOwner(workspace, indexes, receiver, guards, false)?.def ?? null);
  const context = { scope: receiver.declaredAtScope, position: receiver.lookupPosition, indexes };
  const tag = strictTagGuard(guards);
  if (spelling.includes('|')) {
    if (tag) return strictTagOwner(state, receiver, spelling, context, tag);
    if (unsafeUnionAccess(site, indexes, receiver, workspace, spelling, guards)) return null;
    return narrowGuardedMembers(
      nonNullableArms(spelling),
      guards,
      state,
      context,
      staticOnly,
      site,
    );
  }
  const declared = guardAliasUnion(spelling, context, workspace);
  if (!declared) return;
  if (
    unsafeUnionAccess(
      site,
      indexes,
      receiver,
      workspace,
      declared.nullish ?? declared.union,
      guards,
    )
  )
    return null;
  if (tag) return strictTagOwner(state, declared.alias, declared.union, declared.context, tag);
  return narrowGuardedMembers(declared.union, guards, state, declared.context, staticOnly, site);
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
  const nullish = union.includes('null') || union.includes('undefined') ? union : undefined;
  const names = nullish ? union.filter((name) => name !== 'null' && name !== 'undefined') : union;
  return { alias, union: names, context, nullish };
}
