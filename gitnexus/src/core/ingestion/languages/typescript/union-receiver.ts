import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import {
  makeScopeId,
  rangesOverlap,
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
  sourcePositionInScope,
} from '../../scope-resolution/scope/walkers.js';
import {
  copiedCallableSource,
  exportedCallableSource,
  namespaceCallableSource,
} from './callable-aliases.js';
import {
  isAnyOrNever,
  isTypeKeyword,
  literalValue,
  literalResultSpelling,
  objectProperty,
  primitiveAlternatives,
} from './argument-evidence.js';
import { callNullModes, callStrictNullChecks } from './global-declarations.js';
import { numericLiteralValue } from './identifiers.js';
import { classMemberSide, classScope, type ReceiverFacts } from './awaited.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import {
  CALLBACK_RESULT_PREFIX,
  classMemberBindings,
  functionFamily,
  interfaceSiblings,
  INTERSECTION_LIMIT,
  projectionDeclarations,
} from './projection-declarations.js';
import { type declarationScope, memberShape, type ParamAccessGuard } from './module-kind.js';
import type { TypeProjections } from './type-projections.js';
import { iterableContainer } from './iteration.js';
import {
  arrayElement,
  boundIndexSignature,
  builtInContainer,
  uniqueDeclaration,
} from './index-signatures.js';
import {
  isNamedType,
  nonNullableArms,
  PROMISE_APPLICATION,
  qualifiedTypeHead,
  tsQualifiedTypeLookupSpelling,
} from './interpret.js';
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

function positionKey(range: SourcePosition) {
  return range.startLine + ':' + range.startCol;
}

type Workspace = Map<string, NonNullable<ReturnType<typeof declarationScope>>>;
type TagOwners = Map<string, SymbolDefinition | null>;
// A restricted member carries its declaring class instead of a structural type.
type ReceiverConstraint = string | SymbolDefinition | ReadonlyMap<string, string>;
type MethodInput = { types: readonly string[]; required: number; rest?: true };
type ReceiverMethod = {
  overloads?: readonly ReceiverMethod[];
  receiver?: ReceiverConstraint;
  input?: MethodInput;
  signature: string;
  missing?: 'null' | 'undefined';
};
type PredicateMember = string | SymbolDefinition | ReceiverMethod;
interface GuardIndex {
  instanceWrites?: Set<string>;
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

/** A replaced Symbol.hasInstance invalidates a predicate even if its declared type is unchanged. */
export function registerInstanceWrite(id: string, indexes: ScopeResolutionIndexes) {
  const state = workspaces.get(indexes.scopeTree);
  if (!state) return;
  state.instanceWrites ??= new Set();
  state.instanceWrites.add(id);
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

// Follow one closed alias in its own scope. An application, open alias or
// union needs more evidence than a single declaration.
function predicateAlias(
  owner: SymbolDefinition,
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
) {
  const { filePath, declarationRange: position } = owner;
  if (!position || owner.typeParameters?.length) return;
  const fact = workspace.get(filePath)?.projections?.[positionKey(position)];
  if (fact?.kind !== 'alias' && fact?.kind !== 'application') return;
  const name = qualifiedUnionArm(fact.type);
  if (!name) return;
  const scope = makeScopeId({ filePath, range: position, kind: 'Class' });
  if (bindsTypeParameter(scope, name, indexes)) return;
  const declared = uniqueDeclaration(name, { scope, position, indexes });
  if (declared?.type === 'Class' || declared?.type === 'Interface')
    return { owner: declared, name, scope, position };
}

export function predicateTarget(
  test: Extract<Guard['test'], { kind: 'predicate' }>,
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
) {
  return predicateDeclarationTarget(
    predicateSignature(test, workspace, indexes),
    test.argument,
    test.assertion,
    workspace,
    indexes,
  );
}

function predicateDeclarationTarget(
  fn: ReturnType<typeof predicateSignature>,
  argument: number,
  assertion: true | undefined,
  workspace: Workspace,
  indexes: ScopeResolutionIndexes,
) {
  if (!fn) return;
  const target = fn.predicate;
  if (target?.argument !== argument || target.assertion !== assertion) return;
  const scope = makeScopeId({
    filePath: fn.filePath,
    range: fn.declarationRange,
    kind: 'Function',
  });
  if (bindsTypeParameter(scope, target.target, indexes)) return;
  const owner = uniqueDeclaration(target.target, { scope, indexes, position: fn.declarationRange });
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
  const alias = owner.type === 'TypeAlias' ? predicateAlias(owner, workspace, indexes) : undefined;
  const type: TypeRef = {
    rawName: alias?.name ?? target.target,
    declaredAtScope: alias?.scope ?? scope,
    lookupPosition: alias?.position ?? fn.declarationRange,
    lookupPurpose: 'type',
    source: 'assignment-inferred',
  };
  return { owner: alias?.owner ?? owner, type };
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

function qualifiedUnionArm(name: string) {
  if (simpleUnionArm(name)) return name;
  if (!name.includes('.') || name.includes('<')) return;
  const qualified = qualifiedTypeHead(name);
  if (isNamedType(qualified)) return qualified;
}

function collectTagOwners(
  workspace: Workspace,
  union: string | readonly string[],
  context: Parameters<typeof uniqueDeclaration>[1],
  key: string,
): TagOwners | null | undefined {
  const names = typeof union === 'string' ? nonNullableArms(union) : union;
  const owners: TagOwners = new Map();
  for (const raw of names) {
    const name = qualifiedUnionArm(raw);
    if (!name) return;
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
  const qualified = type.rawName.includes('.')
    ? tsQualifiedTypeLookupSpelling(
        { ...type, declaredSpelling: type.rawName, lookupPurpose: 'value' },
        indexes,
      )
    : undefined;
  if (qualified === null) return;
  const tested = findClassBindingInScope(
    qualified?.scope ?? type.declaredAtScope,
    qualified?.spelling ?? type.rawName,
    indexes,
    undefined,
    {
      purpose: 'value',
      position: sourcePositionInScope(
        type.lookupPosition,
        type.declaredAtScope,
        qualified?.scope,
        indexes,
      ),
      uniqueQualifiedNameFallback: false,
    },
  );
  if (tested?.type !== 'Class') return;
  const predicate = instancePredicate(tested, indexes, files);
  if (predicate === undefined) return tested;
  if (predicate?.type === 'Class') return predicate;
}

// Undefined means the prototype test is intact. A custom check either
// supplies a type predicate or leaves both outcomes open.
export function instancePredicate(
  owner: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  files = projectionDeclarations(indexes),
) {
  const own = customInstanceCheck(owner.nodeId, files, indexes);
  if (own !== undefined) return own;
  for (const id of indexes.methodDispatch.mroFor(owner.nodeId)) {
    const inherited = customInstanceCheck(id, files, indexes);
    if (inherited !== undefined) return inherited;
  }
}

// A positive test can refine a declared owner to a descendant, but it
// cannot replace it with an unrelated class.
function instanceOwner(
  owner: SymbolDefinition,
  target: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
) {
  if (
    target.nodeId === owner.nodeId ||
    indexes.methodDispatch.mroFor(target.nodeId).includes(owner.nodeId)
  )
    return target;
  if (indexes.methodDispatch.mroFor(owner.nodeId).includes(target.nodeId)) return owner;
}

export function guardedAliasOwner(
  owner: SymbolDefinition,
  receiver: TypeRef | undefined,
  site: ReferenceSite | null,
  indexes: ScopeResolutionIndexes,
  current?: TypeRef,
  selected?: readonly Guard[],
) {
  const workspace = workspaces.get(indexes.scopeTree)?.files;
  const guards =
    selected ?? (workspace && site && guardsForSite(site, indexes, receiver, workspace));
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
    const narrowed = instanceOwner(owner, target, indexes);
    if (!narrowed) return null;
    owner = narrowed;
  }
  return owner;
}

type PredicateProjection = Extract<TypeProjections[string], { kind: 'shape' }>;

interface PredicateContext {
  strictNullChecks: boolean | 'mixed';
  site?: ReferenceSite;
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

function primitiveResultUnion(arms: readonly string[]) {
  if (arms.length > INTERSECTION_LIMIT) return;
  const simple = primitiveUnionResult(arms);
  if (simple) return simple;
  const result: string[] = [];
  for (const arm of arms) {
    if (sequencePrimitive(arm) || arm === 'null' || arm === 'undefined') result.push(arm);
    else {
      const literal = literalResultSpelling(arm);
      if (!literal) return;
      result.push(literal);
    }
  }
  return result.join('|');
}

// Only the standard wrappers have the library's structural relationship.
// Resolve them in the declaring scope, including method type parameters.
function libraryResultArguments(
  spelling: string,
  wrapper: string,
  member: SymbolDefinition,
  { indexes }: PredicateContext,
) {
  if (spelling.length > 4096) return;
  const { filePath, declarationRange: range } = member;
  const declaredAtScope = makeScopeId({ filePath, range, kind: 'Function' });
  if (!indexes.scopeTree.has(declaredAtScope)) return;
  const result = { rawName: spelling, declaredAtScope, source: 'annotation' as const };
  if (builtInContainer(wrapper, result, indexes)) return typeApplicationArguments(spelling);
}

function scalarResultArgument(argument: string, nullable = false) {
  const arms = primitiveAlternatives(argument);
  if (!nullable && arms.some((arm) => arm === 'null' || arm === 'undefined')) return;
  return arms.length === 1 && isTypeKeyword(arms[0]) ? arms[0] : primitiveResultUnion(arms);
}

function promisedResult(
  spelling: string,
  wrapper: string,
  member: SymbolDefinition,
  context: PredicateContext,
) {
  const args = libraryResultArguments(spelling, wrapper, member, context);
  if (args?.length !== 1) return;
  const [arg] = args;
  if (arg === '?undefined' && !freeUndefined(member, context)) return;
  const value = arg === '?null' || arg === '?undefined' ? arg : scalarResultArgument(arg, true);
  if (value) return wrapper + '<' + value + '>';
}

// The library defaults the return and next() parameters to any. A method
// with an inferred generator body records its own concrete defaults.
function generatorMethodResult(
  spelling: string,
  wrapper: string,
  member: SymbolDefinition,
  context: PredicateContext,
) {
  const args = libraryResultArguments(spelling, wrapper, member, context);
  if (!args?.length || args.length > 3) return;
  const yielded = scalarResultArgument(args[0]);
  const final = scalarResultArgument(args[1] ?? 'any');
  const next = scalarResultArgument(args[2] ?? 'any');
  if (yielded && final && next) return wrapper + '<' + yielded + ',' + final + ',' + next + '>';
}

// Resolve an alias in the signature's scope. A consuming file can have a
// different declaration of that name, or no binding for the name at all.
function predicateResultType(
  spelling: string,
  member: SymbolDefinition,
  context: PredicateContext,
) {
  if (isTypeKeyword(spelling)) return spelling;
  const wrapper = PROMISE_APPLICATION.exec(spelling)?.[1];
  if (wrapper) return promisedResult(spelling, wrapper, member, context);
  const iterable = iterableContainer.exec(spelling)?.[1];
  if (iterable === 'Generator' || iterable === 'AsyncGenerator')
    return generatorMethodResult(spelling, iterable, member, context);
  // Only an independent result can be inferred solely from the target.
  if (member.parameterCount === 0 && freeMethodParameter(spelling, member)) return '<T>';
  const arms = primitiveAlternatives(spelling);
  if (arms.length !== 1) return primitiveResultUnion(arms);
  if (isTypeKeyword(arms[0])) return arms[0];
  const literal = literalResultSpelling(arms[0]);
  if (literal) return literal;
  if (arms[0].endsWith('[]') || arms[0].endsWith('>'))
    return predicateArrayResult(arms[0], member, context);
  if (arms[0].endsWith(']') && arms[0].length <= 4096 && isWrittenTuple(arms[0]))
    return predicateTupleResult(tupleElements(arms[0]), isReadonlySequence(arms[0]));
  return aliasResultType(arms[0], member, context);
}

function aliasResultType(spelling: string, member: SymbolDefinition, context: PredicateContext) {
  const owner = predicateTypeOwner(spelling, member, context);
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
    return predicateArrayResult(spelling, member, context, owner);
}

function freeMethodParameter(name: string, member: SymbolDefinition) {
  return member.typeParameters?.some((p) => p.name === name && !p.bound);
}

function broadInput(type: string) {
  return type === 'unknown' || type === 'any';
}

function restInput(types: readonly string[], required: number): MethodInput | null | undefined {
  const type = types.at(-1);
  if (!type || type.length > 4096) return;
  const tuple = tupleElements(type);
  const prefix = types.slice(0, -1);
  if (tuple) {
    if (tuple.length + prefix.length > INTERSECTION_LIMIT || !tuple.every(sequencePrimitive))
      return;
    const fixed = methodInputs([...prefix, ...tuple]);
    if (fixed) return fixed.length ? { types: fixed, required: required + tuple.length } : null;
    return;
  }
  if (!type.endsWith('[]')) return;
  const element = type.slice(0, -2);
  const item = element.startsWith('(') ? primitiveAlternatives(element).join('|') : element;
  const inputs = methodInputs([...prefix, item]);
  if (inputs) return { types: inputs, required, rest: true };
}

function knownMethodInput(type: string) {
  return (
    sequencePrimitive(type) ||
    type === 'never' ||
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
  if (member.parameterCount === undefined && member.parameterTypes?.at(-1) === 'params')
    return restInput(types, required);
  if (member.parameterCount !== types.length) return;
  const inputs = methodInputs(types);
  if (inputs) return { types: inputs, required };
  // A single unconstrained slot can take its type from the matching argument.
  if (types.length === 1 && freeMethodParameter(types[0], member))
    return { types: ['<T>'], required };
}

function freeUndefined(member: SymbolDefinition, { indexes }: PredicateContext) {
  const { filePath, declarationRange: position } = member;
  const scope = makeScopeId({ filePath, range: position, kind: 'Function' });
  return (
    indexes.scopeTree.has(scope) &&
    lookupNameClaim(scope, 'undefined', indexes, { position, purpose: 'value' }).status === 'absent'
  );
}

function callbackResult(signature: string) {
  if (signature.startsWith(CALLBACK_RESULT_PREFIX))
    return signature.slice(CALLBACK_RESULT_PREFIX.length);
  // Older parse caches stored a function-type spelling.
  if (signature.startsWith(':()=>')) return signature.slice(5);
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
  const captured = shape.methodResults?.[at];
  if (captured && (callbackResult(captured) !== undefined || captured.startsWith(':this is ')))
    return predicateField(shape, name, captured, shape.optionalFields?.[at]);
  const result = member.returnType || (captured?.endsWith('>') && captured);
  if (result) {
    const type = predicateResultType(result, member, context);
    if (!type) return;
    return predicateField(shape, name, ':' + type, shape.optionalFields?.[at]);
  }
  if (member.isOverloadSignature) return;
  const inferred =
    captured ?? (name === 'constructor' ? undefined : shape.methodResults?.[':' + name]);
  if (inferred === ':?undefined' && !freeUndefined(member, context)) return;
  const signature = inferred === 'void' ? ':void' : inferred;
  if (signature?.startsWith(':'))
    return predicateField(shape, name, signature, shape.optionalFields?.[at]);
}

/** Named receiver constraints are compared by declaration identity.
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

function predicateProperty(
  owner: SymbolDefinition,
  member: SymbolDefinition,
  shape: PredicateProjection,
  context: PredicateContext,
  name: string,
  at: string,
) {
  const { files } = context.state;
  const accessor = shape.accessors?.[at];
  const tag = accessor ? undefined : declaredTag(owner, files, name);
  if (tag !== undefined) return predicateField(shape, name, '=' + tag);
  const callable = shape.methodResults?.[at];
  if (callable?.startsWith(':')) {
    if (accessor) return '~' + callable;
    return predicateField(shape, name, callable, shape.optionalFields?.[at]);
  }
  // Mutable initializers widen to primitive types. Keep optional fields
  // distinct from required ones and from exact literal discriminants.
  const field = memberShape(member, files.get(owner.filePath)?.indexedInvocations);
  if (typeof field !== 'string' || field === 'object' || field === 'primitive')
    return member.nodeId;
  // A getter without a setter contributes a required, readonly property.
  if (accessor) return '~#' + field;
  return predicateField(shape, name, '#' + field, shape.nonRequired?.includes(name));
}

function explicitAbsence(absent: ParamAccessGuard | 'optional' | undefined) {
  if (absent === 'optional') return;
  return absent === true ? 'null' : absent;
}

function predicateMemberType(
  owner: SymbolDefinition,
  name: string,
  member: SymbolDefinition,
  shape: PredicateProjection,
  context: PredicateContext,
  multiple = false,
) {
  const { files } = context.state;
  const at = positionKey(member.declarationRange);
  if (shape.restrictions?.[at]) return owner;
  if (member.type === 'Property' || shape.accessors?.[at])
    return predicateProperty(owner, member, shape, context, name, at);
  const facts = files.get(owner.filePath)?.indexedInvocations;
  const input = predicateInput(member);
  const erased =
    multiple &&
    input !== undefined &&
    member.returnType &&
    freeMethodParameter(member.returnType, member);
  let signature = erased ? ':any' : predicateMethodResult(name, member, shape, context, input);
  if (!signature && member.isOverloadSignature) signature = predicateMethodSignature(member);
  if (!signature) return member.nodeId;
  // A question mark is already represented by the signature. Keep the
  // explicit nullish arm independent of the consuming project's options.
  const absent = facts?.nullableMembers?.[at];
  const missing = explicitAbsence(absent);
  const receiver = facts?.contractReceivers?.[at];
  if (receiver && receiver !== 'unknown' && !isAnyOrNever(receiver))
    return {
      receiver: receiverConstraint(receiver, member, context),
      signature,
      missing,
      input: input ?? undefined,
    };
  return input || missing ? { signature, input: input ?? undefined, missing } : signature;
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

/** The implementation signature is invisible to consumers. Admit only a
 * complete list of public instance signatures. The containing
 * shape already bounds the number of declarations by INTERSECTION_LIMIT. */
function predicateOverloads(
  owner: SymbolDefinition,
  name: string,
  entries: readonly BindingRef[],
  shape: PredicateProjection,
  context: PredicateContext,
): ReceiverMethod | undefined {
  if (name.startsWith('#') || name === 'constructor' || shape.nonRequired?.includes(name)) return;
  const overloads: ReceiverMethod[] = [];
  for (const { def } of entries) {
    if (def.type !== 'Method' || !def.declarationRange) return;
    if (!def.isOverloadSignature) {
      if (def !== entries.at(-1)?.def) return;
      break;
    }
    const type = predicateMemberType(owner, name, def, shape, context, true);
    const method = typeof type === 'string' ? { signature: type } : type;
    if (!('signature' in method) || 'receiver' in method || !method.signature.startsWith(':'))
      return;
    overloads.push(method);
  }
  if (overloads.length > 1) return { signature: overloads[0].signature, overloads };
}

function recordPredicateBinding(
  owner: SymbolDefinition,
  members: Map<string, PredicateMember>,
  name: string,
  entries: readonly BindingRef[],
  shape: PredicateProjection,
  context: PredicateContext,
) {
  const member = predicateBinding(name, entries, shape, owner, context);
  if (member === null) return true;
  if (member?.declarationRange) {
    members.set(
      predicateMemberKey(name, member),
      predicateMemberType(owner, name, member, shape, context),
    );
    return true;
  }
  if (entries.length < 2) return false;
  const exposed = predicateOverloads(owner, name, entries, shape, context);
  if (!exposed) return false;
  members.set(name, exposed);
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
    if (!recordPredicateBinding(owner, members, name, entries, shape, context)) return;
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
  const options = new Set(primitiveAlternatives(target.slice(1)));
  let nullable = false;
  for (const arm of primitiveAlternatives(source.slice(1))) {
    if (options.has(arm)) continue;
    const literal = literalValue(arm);
    if (literal !== undefined && options.has(typeof literal)) continue;
    if (arm !== 'null' && arm !== 'undefined') return true;
    nullable = true;
  }
  return nullable ? stricterNullableResult(target, context) : false;
}

// An unconstrained result can be instantiated as never.
function universalMethodResult(result: string) {
  return result === ':never' || result === ':<T>';
}

// A void callback can discard any return value. A Promise<void> still
// requires a compatible fulfillment. PromiseLike lacks Promise's methods.
function comparePromisedResult(target: string, source: string, context: PredicateContext) {
  if (target === ':object') return false;
  if (!target.startsWith(':Promise') || !source.startsWith(':Promise')) return true;
  if (target.startsWith(':Promise<') && source.startsWith(':PromiseLike<')) return true;
  const want = target.slice(target.indexOf('<') + 1, -1);
  const got = source.slice(source.indexOf('<') + 1, -1);
  if (want === 'never') return got !== 'never';
  if (want === 'void' && got === 'undefined') return false;
  return compareResultArgument(want, got, context);
}

function compareResultArgument(want: string, got: string, context: PredicateContext) {
  if (want === got || got === 'never') return false;
  if (want === 'unknown' && got === 'any') return 'narrower';
  if (broadInput(want)) return false;
  return stricterPrimitiveUnion(':' + want, ':' + got, context);
}

function generatorSignature(result: string) {
  return result.startsWith(':Generator<') || result.startsWith(':AsyncGenerator<');
}

function compareGeneratorResult(target: string, source: string, context: PredicateContext) {
  if (target === ':object') return false;
  if (!generatorSignature(target) || !generatorSignature(source) || target[1] !== source[1])
    return true;
  const want = typeApplicationArguments(target.slice(1)),
    got = typeApplicationArguments(source.slice(1));
  if (!want || !got) return;
  // next() is a method. Its parameter types can be related in either
  // direction, unlike the yielded and returned values.
  if (
    compareResultArgument(want[2], got[2], context) === true &&
    compareResultArgument(got[2], want[2], context) === true
  )
    return true;
  const item = compareResultArgument(want[0], got[0], context);
  const final = compareResultArgument(want[1], got[1], context);
  if (item === true || final === true) return true;
  if (item === undefined || final === undefined) return;
  if (item === 'narrower' && final === 'narrower') return 'narrower';
  if (want[0] === got[0]) return final;
  if (want[1] === got[1]) return item;
  return false;
}

// A void target discards the result. A method that never returns meets any
// result contract. Null and undefined also depend on the consuming program.
function stricterPredicateResult(target: string, source: string, context: PredicateContext) {
  // A receiver predicate has to match as a predicate, even when the peer
  // returns never. Outside that contract its observable result is boolean.
  if (target.startsWith(':this is ')) return source !== ':this is this' && source !== target;
  if (source.startsWith(':this is ')) {
    if (target === ':boolean') return false;
    source = ':boolean';
  }
  // Both outer methods return callables. The inner return follows normal
  // function compatibility, including a consumer that discards it.
  const want = callbackResult(target);
  const got = callbackResult(source);
  if (want !== undefined && got !== undefined)
    return compareMethodResult(':' + want, ':' + got, context);
  if (target === ':object' && got !== undefined) return false;
  return compareMethodResult(target, source, context);
}

// In a loose program consumingResult removes nullish arms from every union
// with a non-nullish alternative. The remaining nullish values can also
// satisfy a promise or generator result.
function looseNullishResult(source: string, context: PredicateContext) {
  return (
    context.strictNullChecks === false &&
    (source.startsWith(':null') || source.startsWith(':undefined'))
  );
}

function compareMethodResult(target: string, source: string, context: PredicateContext) {
  if (target === ':void') return source === ':any' || source === ':unknown' ? 'equivalent' : false;
  // For otherwise equivalent shapes, TypeScript prefers unknown over any.
  if (target === ':unknown' && source === ':any') return 'narrower';
  if (target === ':any' || target === ':unknown') return source === ':void' ? 'equivalent' : false;
  if (universalMethodResult(source)) return universalMethodResult(target) ? 'equivalent' : false;
  if (target === ':never') return true;
  if (looseNullishResult(source, context)) return stricterNullableResult(target, context);
  if (generatorSignature(source) || generatorSignature(target))
    return compareGeneratorResult(target, source, context);
  if (source.startsWith(':Promise') || target.startsWith(':Promise'))
    return comparePromisedResult(target, source, context);
  return compareScalarResult(target, source, context);
}

function compareScalarResult(target: string, source: string, context: PredicateContext) {
  if (source.includes('|') || target.includes('|'))
    return stricterPrimitiveUnion(target, source, context);
  if (source === ':null' || source === ':undefined') return stricterNullableResult(target, context);
  const value = literalValue(source.slice(1));
  if (value !== undefined) return target !== ':' + typeof value;
  return !acceptsPredicateArray(target, source);
}

// The same cached shape can belong to strict and loose programs. Apply
// null widening and union reduction before comparing readonly modifiers.
function consumingResult(value: string, context: PredicateContext) {
  const prefix = value.startsWith('?:') ? '?:' : ':';
  if (!value.startsWith(prefix)) return value;
  // Widen only the fulfillment type. An inferred Promise<null> becomes
  // Promise<any> without strict null checks, while an annotation stays exact.
  const promised = value.startsWith('Promise', prefix.length);
  const start = promised ? value.indexOf('<') + 1 : prefix.length;
  const end = promised ? value.length - 1 : value.length;
  if (value.startsWith('?', start)) {
    if (context.strictNullChecks === 'mixed') return;
    const result = context.strictNullChecks ? value.slice(start + 1, end) : 'any';
    return value.slice(0, start) + result + value.slice(end);
  }
  if (context.strictNullChecks !== false || !value.includes('|')) return value;
  const arms = primitiveAlternatives(value.slice(start, end));
  const nonNull = arms.filter((x) => x !== 'null' && x !== 'undefined');
  return nonNull.length && nonNull.length < arms.length
    ? value.slice(0, start) + nonNull.join('|') + value.slice(end)
    : value;
}

/** True excludes this peer and false admits it. Missing evidence stays unknown. */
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
  return input.types[index] ?? (input.rest ? input.types.at(-1) : undefined);
}

// Rest positions can be omitted, but a supplied element must satisfy the
// declared element type. Only optional positional parameters add undefined.
function optionalInputSlot(input: MethodInput, index: number) {
  return index >= input.required && (!input.rest || index < input.types.length - 1);
}

function slotAlternatives(type: string, optional: boolean, strict: boolean) {
  const arms = type === 'never' ? [] : type.split('|');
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
  omitted: boolean,
  strictNullChecks: boolean,
) {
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
  if (source !== 'never' && target !== 'never' && !source.includes('|') && !target.includes('|'))
    return false;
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
      optionalInputSlot(source, i),
      optionalInputSlot(target, i),
      i >= source.required && i < target.required,
      strictNullChecks,
    );
    if (!relation) return false;
    if (relation === 'ordinary') strict = false;
  }
  return strict ? 'strict' : 'ordinary';
}

function methodInputRelation(
  source: MethodInput | undefined,
  target: MethodInput | undefined,
  context: PredicateContext,
) {
  if (!source) return 'strict';
  if (!target) return source.required ? false : 'ordinary';
  if (context.strictNullChecks !== 'mixed')
    return inputRelation(source, target, context.strictNullChecks);
}

function compareMethodInputs(
  target: ReceiverMethod | undefined,
  source: ReceiverMethod | undefined,
  context: PredicateContext,
) {
  const forward = methodInputRelation(source?.input, target?.input, context);
  if (forward === undefined) return;
  if (!forward) return true;
  const reverse = methodInputRelation(target?.input, source?.input, context);
  if (reverse !== 'strict') return false;
  return forward === 'strict' ? 'equivalent' : 'narrower';
}

// Required and optional properties can expose the same callable
// signature. Only the consumer determines if a present undefined fits.
function acceptsMissing(
  target: string,
  source: ReceiverMethod['missing'],
  context: PredicateContext,
) {
  if (!source || !context.strictNullChecks) return true;
  if (context.strictNullChecks === 'mixed') return;
  if (source !== 'undefined' || !target.startsWith('?')) return false;
  if (!context.site) return;
  const modes = callNullModes(context.site, context.indexes);
  if (!modes.includes('exact')) return true;
  if (!modes.includes('strict')) return false;
}

function methodSignatureRelation(
  name: string,
  target: string,
  source: string | undefined,
  context: PredicateContext,
  left?: ReceiverMethod,
  right?: ReceiverMethod,
) {
  const readOnly = target.startsWith('~');
  const peerReadonly = !!source?.startsWith('~');
  const want = consumingResult(readOnly ? target.slice(1) : target, context);
  const got = source && consumingResult(peerReadonly ? source.slice(1) : source, context);
  if (!want || (source && !got)) return;
  let order: ReturnType<typeof stricterPredicateMember>;
  if (want !== got) order = stricterPredicateMember(name, want, got, context);
  else if (readOnly === peerReadonly) order = 'equivalent';
  else order = peerReadonly ? 'narrower' : false;
  return compareCallableAbsence(order, want, got, left, right, context);
}

function compareCallableAbsence(
  order: ReturnType<typeof stricterPredicateMember>,
  want: string,
  got: string | undefined,
  left: ReceiverMethod | undefined,
  right: ReceiverMethod | undefined,
  context: PredicateContext,
) {
  if (!got || order === true || order === undefined || left?.missing === right?.missing)
    return order;
  const accepts = acceptsMissing(want, right?.missing, context);
  if (accepts === undefined) return;
  if (!accepts) return true;
  // A wider nullish arm prevents an otherwise equivalent signature from
  // making the tested class more specific.
  const reverse = acceptsMissing(got, left?.missing, context);
  if (reverse === undefined && order === 'narrower') return;
  return reverse ? order : false;
}

// For overloaded methods the checker erases unconstrained type parameters
// and requires a matching source signature for every target signature.
function overloadResult(type: string) {
  return type === ':<T>' ? ':any' : type;
}

function overloadInput(method: ReceiverMethod) {
  const { input } = method;
  return input?.types[0] === '<T>' ? { types: ['any'], required: input.required } : input;
}

function overloadMatch(
  name: string,
  target: ReceiverMethod,
  source: ReceiverMethod,
  context: PredicateContext,
) {
  // A return match on a different overload cannot satisfy these inputs.
  const inputs = methodInputRelation(overloadInput(source), overloadInput(target), context);
  if (inputs === false) return false;
  const result = methodSignatureRelation(
    name,
    overloadResult(target.signature),
    overloadResult(source.signature),
    context,
    target,
    source,
  );
  if (result === true) return false;
  if (result === undefined || inputs === undefined) return;
  return result === 'narrower' ? 'ordinary' : inputs;
}

function overloadRelation(
  name: string,
  targets: readonly ReceiverMethod[],
  sources: readonly ReceiverMethod[],
  context: PredicateContext,
) {
  let relation: ReturnType<typeof overloadMatch> = 'strict';
  for (const target of targets) {
    let best: ReturnType<typeof overloadMatch> = false;
    for (const source of sources) {
      const match = overloadMatch(name, target, source, context);
      if (match === 'strict') {
        best = match;
        break;
      }
      if (match || best === false) best = match;
    }
    if (best === false) return false;
    if (best === undefined || relation === 'strict') relation = best;
  }
  return relation;
}

function compareOverloads(
  name: string,
  left: ReceiverMethod,
  right: ReceiverMethod,
  context: PredicateContext,
) {
  const required = left.overloads ?? [left];
  const supplied = right.overloads ?? [right];
  const forward = overloadRelation(name, required, supplied, context);
  if (forward === undefined) return;
  if (!forward) return true;
  const reverse = overloadRelation(name, supplied, required, context);
  if (reverse === undefined) return;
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
  const left = typeof member === 'object' ? member : undefined;
  const right = typeof peer === 'object' ? peer : undefined;
  if (source && (left?.overloads || right?.overloads))
    return compareOverloads(
      name,
      left ?? { signature: target },
      right ?? { signature: source },
      context,
    );
  const result = methodSignatureRelation(name, target, source, context, left, right);
  if (result === true || result === undefined) return result;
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

// True excludes the peer. Return no answer for an opaque signature.
type AssignmentCheck = (
  name: string,
  member: SymbolDefinition,
  peer: SymbolDefinition,
) => boolean | undefined;

function comparePredicateMember(
  name: string,
  member: PredicateMember,
  peer: PredicateMember | undefined,
  ancestors: readonly string[],
  context: PredicateContext,
  assignment: AssignmentCheck | undefined,
) {
  if (assignment && !peer && optionalAssignmentKey(member)) return 'omitted';
  // A descendant may widen a protected member to public. A sibling
  // override has its own declaring class, even with the same name.
  if (typeof member === 'object' && 'nodeId' in member) return !ancestors.includes(member.nodeId);
  if (typeof peer === 'object' && 'nodeId' in peer) return true;
  if (typeof member === 'object' || typeof peer === 'object')
    return comparePredicateMethod(name, member, peer, context);
  if (assignment && peer) {
    const left = context.indexes.defs.get(member);
    const right = left && context.indexes.defs.get(peer);
    if (left && right) return assignment(name, left, right);
  }
  return methodSignatureRelation(name, member, peer, context);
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

function optionalAssignmentKey(member: PredicateMember) {
  const value = typeof member === 'string' ? member : 'signature' in member && member.signature;
  return value && (value.startsWith('?') || value.startsWith('~?'));
}

/** A candidate may already match the tested shape without naming its class.
 * Distinguish conflicting discriminants from incomplete member evidence. */
function stricterPredicate(
  target: SymbolDefinition,
  owner: SymbolDefinition,
  context: PredicateContext,
  ancestors: readonly string[],
  assignment: AssignmentCheck | undefined = undefined,
) {
  const child = predicateShape(target, context);
  const base = predicateShape(owner, context);
  if (!child || !base) return;
  // A mutable field or a safer method result can make an otherwise
  // equivalent target more specific. Extra keys on the peer prevent that.
  let sameShape = child.size === base.size;
  let narrower = false;
  let unknown = false;
  let omitted = 0;
  for (const [name, member] of child) {
    const peer = base.get(name);
    if (member === peer) continue;
    const result = comparePredicateMember(
      name,
      instanceMethod(member, peer, target, context.indexes),
      peer && instanceMethod(peer, member, owner, context.indexes),
      ancestors,
      context,
      assignment,
    );
    switch (result) {
      case true:
        return true;
      case 'omitted':
        omitted++;
        break;
      case 'narrower':
        narrower = true;
        break;
      case false:
        sameShape = false;
        break;
      case undefined:
        unknown = true;
        break;
    }
  }
  if (unknown) return;
  // Structural assignment ignores readonly preference. A nonempty source
  // must still share a key with an all-optional destination.
  if (assignment) return omitted > 0 && omitted === child.size && base.size > 0;
  return sameShape && narrower;
}

export function assignmentClassEvidence(
  target: SymbolDefinition,
  source: SymbolDefinition,
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  input: boolean,
  check: AssignmentCheck = () => undefined,
) {
  const state = workspaces.get(indexes.scopeTree);
  if (!state) return;
  const context: PredicateContext = {
    indexes,
    state,
    site,
    strictNullChecks: callStrictNullChecks(site, indexes),
    staticOnly: (member) =>
      !!member.ownerId && classMemberSide(member, member.ownerId, indexes) === 'static',
  };
  function accepts(left: SymbolDefinition, right: SymbolDefinition) {
    const ancestors = indexes.methodDispatch.mroFor(right.nodeId);
    if (ancestors.includes(left.nodeId)) return true;
    const mismatch = stricterPredicate(left, right, context, ancestors, check);
    if (mismatch !== undefined) return !mismatch;
  }
  const forward = accepts(target, source);
  if (!input || forward) return forward;
  const reverse = accepts(source, target);
  if (reverse || forward !== undefined) return reverse;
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

function customInstanceCheck(
  id: string,
  files: Workspace | undefined,
  indexes: ScopeResolutionIndexes,
) {
  const body = classScope(indexes, id);
  if (!body || workspaces.get(indexes.scopeTree)?.instanceWrites?.has(id)) return null;
  const blocked = files?.get(body.filePath)?.staticMemberBlockers;
  if (blocked && hasOpaqueStatic(blocked, body.id)) return null;
  const entries = body.bindings
    .get('[Symbol.hasInstance]')
    ?.filter(({ def }) => classMemberSide(def, id, indexes) !== 'instance');
  if (!entries?.length) return;
  const method = entries[0].def;
  if (
    !files ||
    entries.length !== 1 ||
    method.type !== 'Method' ||
    !method.declarationRange ||
    classMemberSide(method, id, indexes) !== 'static'
  )
    return null;
  const { filePath, declarationRange } = method;
  const predicate =
    files.get(filePath)?.receiverGuards?.predicates?.[positionKey(declarationRange)];
  const target = predicateDeclarationTarget(
    { filePath, declarationRange, predicate },
    0,
    undefined,
    files,
    indexes,
  )?.owner;
  return target?.type === 'Class' || target?.type === 'Interface' ? target : null;
}

function hasOpaqueStatic(
  blocked: NonNullable<ReceiverFacts['staticMemberBlockers']>,
  scope: ScopeId,
) {
  // A computed static key can be an alias for Symbol.hasInstance. Index it
  // only when testing a class from a file with opaque static declarations.
  let classes = opaqueStatics.get(blocked);
  if (!classes) {
    classes = new Set();
    for (const { scope, key } of blocked) if (key === null) classes.add(scope);
    opaqueStatics.set(blocked, classes);
  }
  return classes.has(scope);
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
    member.signature !== peer.signature ||
    member.overloads !== peer.overloads ||
    member.missing !== peer.missing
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

export function unionDeclarations(
  names: readonly string[],
  context: Parameters<typeof uniqueDeclaration>[1],
) {
  const owners: SymbolDefinition[] = [];
  for (const raw of names) {
    const name = qualifiedUnionArm(raw);
    if (!name) return;
    const owner = uniqueDeclaration(name, context);
    if (
      !owner ||
      !isShapeLike(owner.type) ||
      bindsTypeParameter(context.scope, name, context.indexes)
    )
      return null;
    owners.push(owner);
  }
  return owners;
}

// A test can refine one arm while retaining another. For example, testing
// Root | Leaf against an intermediate class still admits both it and Leaf.
function selectedInstance(
  owners: SymbolDefinition[],
  tested: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
  negate: boolean,
) {
  let selected: SymbolDefinition | undefined;
  for (const owner of owners) {
    if (owner.type !== 'Class') return;
    let candidate = instanceOwner(owner, tested, indexes);
    if (negate) candidate = candidate?.nodeId === owner.nodeId ? undefined : owner;
    if (!candidate) continue;
    if (selected && selected.nodeId !== candidate.nodeId) return;
    selected = candidate;
  }
  return selected;
}

// A predicate naming a base still preserves the receiver’s own subtype.
export function positiveInstancePredicate(
  target: SymbolDefinition,
  receiver: TypeRef | undefined,
  indexes: ScopeResolutionIndexes,
) {
  if (!receiver) return target;
  const state = workspaces.get(indexes.scopeTree);
  if (!state) return null;
  const context = { scope: receiver.declaredAtScope, position: receiver.lookupPosition, indexes };
  const spelling = receiver.declaredSpelling ?? receiver.rawName;
  const alias = spelling.includes('|')
    ? undefined
    : guardAliasUnion(spelling, context, state.files);
  const names = alias?.union ?? nonNullableArms(spelling);
  if (names.length > INTERSECTION_LIMIT) return null;
  const owners = unionDeclarations(names, alias?.context ?? context);
  if (!owners) return null;
  return selectedInstance(owners, target, indexes, false) ?? null;
}

/** A guarded field belongs to the declaration where its type was written.
 * The constructor in the guard belongs to the caller's lexical scope. */
export function guardedInstanceField(
  spelling: string,
  site: Pick<ReferenceSite, 'inScope' | 'nameRange'>,
  context: Parameters<typeof uniqueDeclaration>[1],
  field?: TypeRef,
) {
  const { indexes } = context;
  const files = workspaces.get(indexes.scopeTree)?.files;
  if (!files || !site.nameRange) return;
  const file = indexes.scopeTree.getScope(site.inScope)?.filePath;
  const facts = file ? files.get(file)?.receiverGuards : undefined;
  const key = positionKey(site.nameRange);
  const at = facts?.directInstanceAccess?.[key];
  const guards = facts?.uses?.[key];
  if (!at || guards?.length !== 1) return;
  const [{ test, negate }] = guards;
  if (test.kind !== 'instanceof' || test.whenPresent) return;
  if (!test.type.lookupPosition || positionKey(test.type.lookupPosition) !== at) return;
  if (field && unsafeUnionAccess(site, indexes, field, files, spelling, guards)) return;
  const names = nonNullableArms(spelling);
  if (names.length > INTERSECTION_LIMIT || !names.every(simpleUnionArm)) return;
  const owners = unionDeclarations(names, context);
  if (!owners) return;
  const tested = testedConstructor(test.type, indexes, files);
  if (tested) return selectedInstance(owners, tested, indexes, negate);
}

// Opaque and restricted members carry declaration identities instead of
// signatures. Their optional markers belong to the declaring shape.
function optionalPresence(
  member: PredicateMember,
  key: string,
  { indexes, state }: PredicateContext,
) {
  if (optionalAssignmentKey(member)) return true;
  const def = typeof member === 'string' ? indexes.defs.get(member) : 'nodeId' in member && member;
  if (!def) return false;
  const owner = isShapeLike(def.type) ? def : def.ownerId && indexes.defs.get(def.ownerId);
  if (!owner?.declarationRange) return false;
  const shape = state.files.get(owner.filePath)?.projections?.[positionKey(owner.declarationRange)];
  if (shape?.kind !== 'shape') return false;
  if (shape.optionalParameterProperties?.[':' + key] !== undefined) return true;
  if (!shape.nonRequired?.includes(key)) return false;
  if (owner.type === 'Interface') return true;
  // Static declarations also appear in nonRequired.
  const entries = classScope(indexes, owner.nodeId)?.bindings.get(key);
  return entries?.some(
    ({ def }) => def.declarationRange && shape.optionalFields?.[positionKey(def.declarationRange)],
  );
}

function declaredPresence(owner: SymbolDefinition, key: string, context: PredicateContext) {
  const members = predicateShape(owner, context);
  if (members) {
    const member = members.get(key);
    if (member === undefined) return 'absent';
    return optionalPresence(member, key, context) ? 'optional' : 'required';
  }
  // A string index admits both branches, unless a named property constrains it.
  const index =
    owner.declarationRange &&
    context.state.files.get(owner.filePath)?.indexSignatures?.[positionKey(owner.declarationRange)];
  if (
    index?.key !== 'string' ||
    index.base ||
    key.startsWith('[Symbol.') ||
    index.namedProperties?.some((property) => property.name === key)
  )
    return;
  const body = classMemberBindings(owner.nodeId, context.indexes, 1);
  if (body && !body.namespace && !body.bindings.has(key)) return 'optional';
}

function presenceOf(owner: SymbolDefinition, key: string, context: PredicateContext) {
  const siblings = interfaceSiblings(owner, context.indexes, true);
  if (!siblings) return declaredPresence(owner, key, context);
  if (siblings.length > INTERSECTION_LIMIT) return;
  let presence: 'absent' | 'required' | 'optional' = 'absent';
  for (const sibling of siblings) {
    const member = declaredPresence(sibling, key, context);
    if (!member) return;
    if (member === 'absent') continue;
    if (presence !== 'absent' && presence !== member) return;
    presence = member;
  }
  return presence;
}

// A required member excludes the owner from the absent branch. An optional
// member permits both outcomes. Missing shape evidence cannot prove absence.
function presenceMembers(
  owners: SymbolDefinition[],
  key: string,
  negate: boolean,
  context: PredicateContext,
) {
  const selected: SymbolDefinition[] = [];
  for (const owner of owners) {
    const presence = presenceOf(owner, key, context);
    if (!presence) return [];
    if (presence === 'optional' || (presence === 'absent') === negate) selected.push(owner);
  }
  // With no listed key the true branch acquires an unknown property on every arm.
  return !negate && !selected.length ? owners : selected;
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
  const owners = unionDeclarations(names, context);
  if (owners === null) return null;
  if (!owners) return;
  let candidates = owners;
  const comparison = {
    site,
    indexes,
    state,
    staticOnly,
    strictNullChecks: callStrictNullChecks(site, indexes),
  };
  if (guards === undefined) return equivalentAliasMembers(candidates, comparison);
  let narrowed = false;
  let predicate = false;
  let unknownTag = false;
  function applyGuard({ test, negate }: Guard) {
    if (test.kind === 'presence') {
      candidates = presenceMembers(candidates, test.key, negate, comparison);
      predicate = true;
    } else if (test.kind === 'predicate') {
      const target = predicateTarget(test, workspace, indexes)?.owner;
      // An ordinary boolean function contributes no type fact.
      if (!target) return;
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
  site: Pick<ReferenceSite, 'inScope' | 'nameRange'>,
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
  const name = qualifiedUnionArm(spelling);
  if (!name || bindsTypeParameter(context.scope, name, indexes)) return;
  const alias = uniqueDeclaration(name, context);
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
