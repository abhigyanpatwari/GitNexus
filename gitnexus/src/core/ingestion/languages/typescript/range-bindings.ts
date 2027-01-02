import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import {
  declarationSlotsAt,
  makeScopeId,
  type TypeBindingTakeover,
  type CallResultAssignmentSite,
  type IndexOperand,
  type MixedChainStep,
  type ParsedFile,
  type Range,
  type ReferenceSite,
  type ScopeId,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { parseMapTupleSentinel } from '../../scope-resolution/passes/compound-receiver.js';
import {
  bindsTypeParameter,
  findClassBindingInScope,
  findReceiverTypeBinding,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import {
  matchingOpenParen,
  splitTopLevelArguments,
  typeApplicationArguments,
} from '../../utils/template-arguments.js';
import { isArrayElementIndex } from '../../utils/ecmascript-literals.js';
import { awaitedBinding } from './awaited.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { normalizeDestructureParamType } from './param-destructuring.js';
import { canonicalTypeScriptName } from './identifiers.js';
import { declarationScope, type ParamAccessGuard } from './module-kind.js';
import {
  classArgumentMatch,
  inlineFieldBinding,
  MAP_APPLICATION,
  projectedCollectionAlias,
  projectedFieldType,
  projectedMapAlias,
  savedFieldGuard,
} from './type-projections.js';
import { INTERSECTION_LIMIT, projectionDeclarations } from './projection-declarations.js';
import type { ReceiverGuards } from './receiver-guards.js';
import { collectionGuard, guardedObjectMember } from './union-receiver.js';
import { checksIndexedReads, projectAugmentsArray } from './global-declarations.js';
import { validateTsIndexElement } from './index-operand.js';
import {
  arrayElement,
  atSource,
  boundIndexSignature,
  builtInContainer,
  projectedSlot,
  uniqueDeclaration,
} from './index-signatures.js';
import {
  PROMISE_APPLICATION,
  isNamedType,
  nonNullableArms,
  stripNullableUnion,
  stripQualifier,
  tsAppliedName,
  tsQualifiedTypeLookupSpelling,
} from './interpret.js';
import {
  copiedCallableSource,
  exportedCallableSource,
  originalCallable,
} from './callable-aliases.js';
import {
  ITERABLE_FIELD_PREFIX,
  ITERATOR_ALIAS_PREFIX,
  generatorResultKey,
  type GeneratorRead,
  iterableContainer,
} from './iteration.js';
import {
  TUPLE_BINDING_PREFIX,
  isReadonlySequence,
  tupleElements,
  writtenArrayElement,
  widenedIndex,
} from './tuple-elements.js';

function slotOwner(source: TypeRef, indexes: ScopeResolutionIndexes) {
  if (bindsTypeParameter(source.declaredAtScope, source.rawName, indexes)) return;
  return uniqueDeclaration(source.rawName, {
    scope: source.declaredAtScope,
    position: source.lookupPosition,
    indexes,
  });
}

type TupleDefault = 'null' | 'undefined' | { owner: SymbolDefinition; optional: boolean };

function annotatedDefault(annotation: TypeRef, indexes: ScopeResolutionIndexes) {
  const spelling = annotation.declaredSpelling ?? annotation.rawName;
  if (normalizeDestructureParamType(spelling, true) !== annotation.rawName) return;
  const owner = slotOwner(annotation, indexes);
  if (owner?.type === 'Class') return { owner, optional: spelling.includes('|') };
}

/** Only a directly named constructor, annotated value or unambiguous
 * zero-argument factory can establish a default's class. */
function defaultValue(
  fallback: string,
  binding: TypeRef,
  indexes: ScopeResolutionIndexes,
): TupleDefault | undefined {
  if (!fallback) return;
  if (fallback === 'void') return 'undefined';
  if (fallback === 'null') return fallback;
  const call = fallback.endsWith('()');
  const saved = fallback.startsWith('typeof ');
  const name = fallback.slice(saved ? 7 : 0, call ? -2 : undefined);
  const claim = lookupNameClaim(binding.declaredAtScope, name, indexes, {
    purpose: 'value',
    position: binding.lookupPosition,
  });
  const annotation = claim.typeBinding;
  if (saved) {
    if (annotation?.source === 'annotation' || annotation?.source === 'parameter-annotation')
      return annotatedDefault(annotation, indexes);
    return;
  }
  const def = soleBindingDefinition(claim.bindings);
  if (!call) return def?.type === 'Class' ? { owner: def, optional: false } : undefined;
  if (
    def?.type !== 'Function' ||
    def.typeParameters?.length ||
    (def.requiredParameterCount ?? def.parameterCount) !== 0
  )
    return;
  if (def.returnType === 'null' || def.returnType === 'undefined') return def.returnType;
  if (annotation?.source === 'return-annotation') return annotatedDefault(annotation, indexes);
}

/** A subclass preserves the declared type. For explicitly annotated slots
 * we can also check equivalent closed class declarations. Inferred locals
 * can retain distinct declaration owners even for identical shapes. */
function matchingDefault(
  actual: SymbolDefinition,
  source: TypeRef,
  indexes: ScopeResolutionIndexes,
  inferred: boolean,
): boolean {
  const owner = slotOwner(source, indexes);
  if (owner?.type !== 'Class') return false;
  if (
    owner.nodeId === actual.nodeId ||
    indexes.methodDispatch.mroFor(actual.nodeId).includes(owner.nodeId)
  )
    return true;
  return (
    !inferred &&
    classArgumentMatch(owner, actual, indexes) === true &&
    classArgumentMatch(actual, owner, indexes) === true
  );
}

// Keep the alias in its declaration scope. A matching initializer can
// supply the undefined arm of a tuple element, never its null arm.
function defaultedAliasSlot(
  source: TypeRef,
  actual: Extract<TupleDefault, object> | undefined,
  indexes: ScopeResolutionIndexes,
) {
  if (!actual || actual.optional) return source;
  const alias = projectedCollectionAlias(source.rawName, source, indexes);
  if (alias?.kind === 'union') {
    const matches = nonNullableArms(alias.source.rawName).some((rawName) =>
      matchingDefault(actual.owner, { ...alias.source, rawName }, indexes, false),
    );
    if (!matches) return;
  } else if (alias?.kind === 'nullable') {
    if (!matchingDefault(actual.owner, alias.source, indexes, false)) return;
    if ('undefinedOnly' in alias && alias.undefinedOnly)
      return atSource(source, alias.source, alias.source.rawName);
  } else return source;
  return { ...source, definedTupleDefault: true };
}

function defaultedSlot(
  fallback: string,
  binding: TypeRef,
  source: TypeRef,
  indexes: ScopeResolutionIndexes,
) {
  const spelling = source.declaredSpelling;
  const inferred = binding.source === 'assignment-inferred';
  const value = defaultValue(fallback, binding, indexes);
  const actual = typeof value === 'object' ? value : undefined;
  // An inferred default can introduce another owner. A nullish-only
  // initializer contributes no competing member declarations.
  if (value === 'undefined' && spelling?.endsWith('?')) return source;
  if (spelling?.includes('|')) {
    if (inferred && (typeof value !== 'string' || !spelling.split(' | ').includes(value))) return;
    const declaredSpelling =
      normalizeDestructureParamType(spelling, actual?.optional === false, true) ?? spelling;
    return { ...source, declaredSpelling, nullableTuple: true };
  }
  if (!inferred && !spelling) return defaultedAliasSlot(source, actual, indexes);
  if (!actual || !matchingDefault(actual.owner, source, indexes, inferred)) return;
  return actual.optional ? source : { ...source, declaredSpelling: undefined };
}

function assignedTupleSource(
  scope: ScopeId,
  binding: TypeRef,
  name: string,
  indexed: boolean,
  indexes: ScopeResolutionIndexes,
  inlineTuples: Map<string, readonly string[]>,
): TypeRef | undefined {
  // In `const [x] = table[i]`, only the initializer can use an index
  // signature. The pattern still requires an iterable. The inner marker
  // is always indexed, so this projection can nest only once.
  if (!indexed && name.startsWith(TUPLE_BINDING_PREFIX + '@')) {
    const value = projectedBinding(
      scope,
      binding,
      name.slice(TUPLE_BINDING_PREFIX.length),
      indexes,
      inlineTuples,
    );
    return value?.declaredSpelling?.endsWith('?') ? undefined : value;
  }
  return parseMapTupleSentinel(name)
    ? iteratedBinding(scope, { ...binding, rawName: name }, indexes)
    : findReceiverTypeBinding(scope, name, indexes, {
        purpose: 'value',
        position: binding.lookupPosition,
      });
}

function ungroupArrayType(type: string) {
  // Avoid repeated scans on arbitrarily nested annotations.
  for (let i = 0; i < 8 && type.startsWith('(') && matchingOpenParen(type) === 0; i++)
    type = type.slice(1, -1).trim();
  return type;
}

function parameterArrayType(source: TypeRef, guard: ParamAccessGuard | false | undefined) {
  if (source.source !== 'parameter-annotation' || !source.declaredSpelling) return;
  const type = ungroupArrayType(source.declaredSpelling);
  if (!type.includes('|')) return type;
  if (!guard) return;
  if (
    guard !== true &&
    splitTopLevelArguments(type, '|').includes(guard === 'undefined' ? 'null' : 'undefined')
  )
    return;
  return ungroupArrayType(stripNullableUnion(type));
}

function guardedArraySpelling(
  source: TypeRef,
  guard: ParamAccessGuard,
  indexes: ScopeResolutionIndexes,
) {
  const array = parameterArrayType(source, guard);
  return array && arrayElement(array, source, indexes) ? array : undefined;
}

function projectedBinding(
  scope: ScopeId,
  binding: TypeRef,
  marker: string,
  indexes: ScopeResolutionIndexes,
  inlineTuples?: Map<string, readonly string[]>,
  parameter?: string,
  guard?: ParamAccessGuard | false,
): TypeRef | undefined {
  const colon = marker.indexOf(':');
  const rest = marker.startsWith('*');
  const indexed = marker.startsWith('@');
  const [positions, fallback] = marker.slice(rest || indexed ? 1 : 0, colon).split('=');
  const path = positions
    ? positions
        .split(',')
        .map((part) => (part === 'number' || widenedIndex(part) ? part : Number(part)))
    : [];
  const name = canonicalTypeScriptName(marker.slice(colon + 1));
  const byValue = binding.source === 'assignment-inferred';
  let source = byValue
    ? assignedTupleSource(scope, binding, name, indexed, indexes, inlineTuples)
    : binding;
  if (!source) return;
  let spelling = byValue ? (source.declaredSpelling ?? source.rawName) : name;
  if (byValue && indexed && guard)
    spelling = guardedArraySpelling(source, guard, indexes) ?? spelling;
  const projection = {
    inlineTuples,
    indexed,
    nullable: false,
    checked: checksIndexedReads(scope, indexes),
    parameter,
  };
  for (const [depth, index] of path.entries()) {
    projection.nullable = fallback !== undefined && depth === path.length - 1;
    source = projectedSlot(
      binding,
      source,
      spelling,
      index,
      rest && depth === path.length - 1,
      indexes,
      projection,
    );
    if (!source) return;
    spelling = source.declaredSpelling ?? source.rawName;
  }
  if (fallback !== undefined) return defaultedSlot(fallback, binding, source, indexes);
  return storedTupleReceiver(source);
}

// A destructured value can retain a type parameter even though it cannot
// identify a concrete receiver. Its declaration is checked at the call.
export function destructuredArgument(
  binding: TypeRef,
  parameter: string,
  indexes: ScopeResolutionIndexes,
  alias: string | undefined,
  guarded: boolean,
) {
  const { declaredAtScope: scope, rawName } = binding;
  // Indexed bindings are recorded only for unannotated const declarations.
  if (rawName !== alias && !rawName.startsWith(TUPLE_BINDING_PREFIX + '@')) return;
  if (rawName.startsWith(TUPLE_BINDING_PREFIX))
    return projectedBinding(
      scope,
      binding,
      rawName.slice(TUPLE_BINDING_PREFIX.length),
      indexes,
      undefined,
      parameter,
    );
  const [name, key, suffix] = rawName.split('.');
  if (!key || suffix) return;
  const source = findReceiverTypeBinding(scope, name, indexes, {
    purpose: 'value',
    position: binding.lookupPosition,
  });
  return source && inlineFieldBinding(source, key, indexes, guarded);
}

// Keep the lookup name separate from the application, which belongs to the
// declaration even when the caller reuses its namespace. Optional slots
// need the same guard as a tuple element explicitly unioned with undefined.
function storedTupleReceiver(source: TypeRef) {
  const owner = tsAppliedName(source.rawName);
  if (!owner?.includes('.')) return source;
  const rawName = owner.slice(owner.lastIndexOf('.') + 1);
  if (!source.declaredSpelling) return { ...source, rawName, declaredSpelling: source.rawName };
  if (source.declaredSpelling === source.rawName + '?')
    return {
      ...source,
      rawName,
      declaredSpelling: source.rawName + ' | undefined',
      nullableTuple: true,
    };
  return source;
}

/** A pair stays positional until we know whether the consumer destructures it. */
function mapIterationType(args: readonly string[], operation: string) {
  if (args.length !== 2) return;
  if (operation === 'keys') return args[0];
  if (operation === 'values') return args[1];
  return args;
}

function iterationType(
  args: readonly string[],
  container: string,
  operation: string,
): string | readonly string[] | undefined {
  const array = container === 'Array' || container === 'ReadonlyArray';
  if (operation === 'filter?' || (operation === 'filter' && !array)) return;
  if (container === 'Map' || container === 'ReadonlyMap') return mapIterationType(args, operation);
  const set = container === 'Set' || container === 'ReadonlySet';
  if (set || array) {
    if (args.length !== 1) return;
    // Set keys and values are identical. Array keys are numeric positions.
    const key = set ? args[0] : 'number';
    if (operation === 'keys') return key;
    if (operation === 'entries') return [key, args[0]];
    return args[0];
  }
  if (!operation) return args[0];
}

const scalarIteration = /^__(ASYNC_)?ITEM__:(.+)$/u;

function parseIteration(text: string) {
  const scalar = scalarIteration.exec(text);
  return scalar
    ? { rhs: scalar[2], asynchronous: !!scalar[1], tupleIdx: undefined }
    : parseMapTupleSentinel(text);
}

function iteratorValue(
  source: TypeRef,
  operation: string,
  asynchronous: boolean,
  indexes: ScopeResolutionIndexes,
): string | readonly string[] | TypeRef | undefined {
  // A nullish arm cannot supply an iteration value. Keep competing containers unresolved.
  const spelling = stripNullableUnion(source.declaredSpelling ?? source.rawName);
  let array: string | undefined;
  if (spelling.endsWith('[]')) {
    array = writtenArrayElement(spelling);
    if (array === undefined && PROMISE_APPLICATION.test(spelling)) array = spelling.slice(0, -2);
  }
  const container = array ? 'Array' : iterableContainer.exec(spelling)?.[1];
  if (!container || (!array && !builtInContainer(container, source, indexes))) return;
  const args = array ? [array] : typeApplicationArguments(spelling);
  if (!args?.length) return;
  const item = iterationType(args, container, operation);
  // Async iterators supply a value directly. Only a synchronous iterator adapted
  // by for-await-of unwraps a promise stored in the collection.
  if (container.startsWith('Async')) return asynchronous ? item : undefined;
  if (!asynchronous || typeof item !== 'string') return item;
  return awaitedBinding(
    atSource(source, source, item),
    indexes,
    (name) => !builtInContainer(name, source, indexes),
  );
}

function asIterationElement(
  binding: TypeRef,
  source: TypeRef,
  slot: NonNullable<ReturnType<typeof parseIteration>>,
  operation: string,
  indexes: ScopeResolutionIndexes,
): TypeRef | undefined {
  let item = iteratorValue(source, operation, slot.asynchronous, indexes);
  if (!item) return;
  if (typeof item !== 'string' && 'rawName' in item) {
    source = item;
    item = item.rawName;
  }
  if (typeof item !== 'string') {
    item = slot.tupleIdx === undefined ? '[' + item.join(', ') + ']' : item[slot.tupleIdx];
  } else if (slot.tupleIdx !== undefined) {
    return projectedSlot(binding, source, item, slot.tupleIdx, false, indexes);
  }
  if (item && !bindsTypeParameter(source.declaredAtScope, item, indexes))
    return atSource(binding, source, item);
}

/** Read a field from its owner's class scope. A same-named local variable
 * is unrelated to a selection such as this.items.values(). */
function tsIterableSource(
  scope: ScopeId,
  name: string,
  position: TypeRef['lookupPosition'],
  indexes: ScopeResolutionIndexes,
): TypeRef | undefined {
  const [receiver, member] = name.split('.');
  const claim = lookupNameClaim(scope, receiver, indexes, { purpose: 'value', position });
  if (member) {
    const inline = claim.scope?.typeBindings.get(ITERABLE_FIELD_PREFIX + name);
    if (inline) return inline;
  }
  const source = claim.typeBinding;
  if (!source || claim.bindings.some(({ def }) => def.type === 'Function')) return;
  if (!member) return source;
  const qualified = tsQualifiedTypeLookupSpelling(source, indexes);
  if (qualified === null) return;
  const owner = findClassBindingInScope(
    qualified?.scope ?? source.declaredAtScope,
    qualified?.spelling ?? source.rawName,
    indexes,
    undefined,
    {
      position: source.lookupPosition,
      purpose: source.lookupPurpose ?? 'type',
      uniqueQualifiedNameFallback: false,
    },
  );
  if (!owner?.declarationRange) return;
  const id = makeScopeId({
    filePath: owner.filePath,
    range: owner.declarationRange,
    kind: 'Class',
  });
  return indexes.scopeTree.getScope(id)?.typeBindings.get(member);
}

function absentStepType(type: string | undefined, read: GeneratorRead) {
  if (type === 'null') return read === 'present' || read === 'non-null';
  if (type === 'undefined' || type === 'void') return read === 'present' || read === 'defined';
  return type === 'never';
}

/** A done guard selects one arm. Optional access can discard a nullish
 * value, but it cannot distinguish two different concrete owners. */
function stepType(args: readonly string[], read: GeneratorRead) {
  const [item, returned] = args;
  if (read === 'yield' || item === returned) return item;
  if (read === 'return') return returned;
  if (absentStepType(returned, read)) return item;
  if (absentStepType(item, read)) return returned;
}

function declaredStep(
  source: TypeRef,
  read: GeneratorRead,
  asynchronous: boolean,
  indexes: ScopeResolutionIndexes,
) {
  const spelling = source.declaredSpelling ?? source.rawName;
  // An Iterator supports next() even when it has no iteration protocol.
  const container = /^((?:Async)?(?:Generator|IterableIterator|Iterator(?:Object)?))\s*</u.exec(
    spelling,
  )?.[1];
  if (
    !container ||
    (!asynchronous && container.startsWith('Async')) ||
    !builtInContainer(container, source, indexes)
  )
    return;
  const args = typeApplicationArguments(spelling);
  const item = args && stepType(args, read);
  if (item && !bindsTypeParameter(source.declaredAtScope, item, indexes))
    return atSource(source, source, item);
}

/** Follow only immutable copies. A written callable annotation can change
 * the apparent return type independently of the copied implementation. */
function generatorDeclaration(
  claim: ReturnType<typeof lookupNameClaim>,
  indexes: ScopeResolutionIndexes,
) {
  if (claim.status === 'blocked') return;
  let fn = originalCallable(claim.bindings);
  if (fn?.type === 'Function') return fn;
  const files = projectionDeclarations(indexes);
  if (!files) return;
  const inferred = (file: string, at: Range) =>
    !files.get(file)?.annotatedCallables?.[sourceRangeKey(at)];
  if (!claim.imports.length) {
    const at = claim.typeBinding?.bindingRange;
    if (!claim.scope || !at) return;
    fn = copiedCallableSource(claim.scope, at, files.get(claim.scope.filePath), indexes, inferred);
  }
  if (fn?.type === 'Const' || fn?.type === 'Variable')
    return exportedCallableSource(fn, files, indexes, inferred);
  return fn;
}

export function generatorElement(
  scope: ScopeId,
  name: string,
  asynchronous: boolean,
  indexes: ScopeResolutionIndexes,
  position: TypeRef['lookupPosition'],
  read?: GeneratorRead,
) {
  const claim = lookupNameClaim(scope, name, indexes, {
    purpose: 'value',
    position,
  });
  return generatorValue(claim, asynchronous, indexes, read);
}

function generatorOrigin(
  claim: ReturnType<typeof lookupNameClaim>,
  indexes: ScopeResolutionIndexes,
) {
  const fn = generatorDeclaration(claim, indexes);
  if (fn?.type !== 'Function' || !fn.declarationRange || fn.isOverloadSignature) return;
  const id = makeScopeId({ filePath: fn.filePath, range: fn.declarationRange, kind: 'Function' });
  const results = indexes.scopeTree.getParent(id)?.typeBindings;
  if (!results) return;
  // A copied typeof query describes the function. Its return is written
  // at the producer and may refer to declarations private to that scope.
  const source = results.get(fn.qualifiedName) ?? claim.typeBinding;
  return { fn, id, results, source };
}

function generatorValue(
  claim: ReturnType<typeof lookupNameClaim>,
  asynchronous: boolean,
  indexes: ScopeResolutionIndexes,
  read?: GeneratorRead,
) {
  const origin = generatorOrigin(claim, indexes);
  if (!origin) return;
  const { fn, id, results, source } = origin;
  if (read && source?.source === 'return-annotation') {
    const element = declaredStep(source, read, asynchronous, indexes);
    return element && { fn, element };
  }
  function item(asyncIterator: boolean) {
    const slot = read === 'defined' ? 'present' : (read ?? 'yield');
    const direct = results?.get(generatorResultKey(id, asyncIterator, slot));
    if (direct || slot === 'unchecked') return direct;
    // A yield is present when the implicit return is undefined. A uniform
    // value can also be used without checking either arm.
    if (slot === 'yield') {
      const present = results?.get(generatorResultKey(id, asyncIterator, 'present'));
      if (present) return present;
    }
    return results?.get(generatorResultKey(id, asyncIterator, 'unchecked'));
  }
  const sync = item(false);
  const value = sync ?? (asynchronous && item(true));
  if (!value) return;
  const element = asynchronous && (!read || !sync) ? awaitedBinding(value, indexes) : value;
  return element && { fn, element };
}

function iteratedBinding(
  scope: ScopeId,
  binding: TypeRef,
  indexes: ScopeResolutionIndexes,
): TypeRef | undefined {
  const slot = parseIteration(binding.declaredSpelling ?? binding.rawName);
  if (!slot) return;
  let rhs = canonicalTypeScriptName(slot.rhs);
  let position = binding.lookupPosition;
  if (!rhs.includes(':')) {
    const source = tsIterableSource(scope, rhs, position, indexes);
    if (!source) return;
    if (!source.declaredSpelling?.startsWith(ITERATOR_ALIAS_PREFIX))
      return asIterationElement(binding, source, slot, '', indexes);
    rhs = source.declaredSpelling.slice(ITERATOR_ALIAS_PREFIX.length);
    scope = source.declaredAtScope;
    position = source.lookupPosition;
  }
  const [operation, name] = rhs.split(':');
  if (operation !== 'call') {
    const source = tsIterableSource(scope, name, position, indexes);
    return source && asIterationElement(binding, source, slot, operation, indexes);
  }
  const claim = lookupNameClaim(scope, name, indexes, { purpose: 'value', position });
  const source = claim.typeBinding;
  if (source?.source === 'return-annotation') {
    // Import propagation can copy a producer's return into an alias.
    // A written signature on that alias still takes precedence.
    const copy = claim.bindings.some(({ def }) => def.type === 'Variable' || def.type === 'Const');
    const declared = copy ? generatorOrigin(claim, indexes)?.source : source;
    return declared && asIterationElement(binding, declared, slot, '', indexes);
  }
  if (
    (source && source.source !== 'assignment-inferred') ||
    slot.tupleIdx !== undefined ||
    name.includes('.')
  )
    return;
  const result = generatorValue(claim, slot.asynchronous, indexes);
  return result && { ...result.element, bindingRange: binding.bindingRange };
}

/** Preserve an alias's lexical scope unless the value comes from the
 * supplied type arguments, which are written at the use site. */
function mapArguments(source: TypeRef, indexes: ScopeResolutionIndexes) {
  const spelling = source.declaredSpelling ?? source.rawName;
  const container = MAP_APPLICATION.exec(spelling)?.[1];
  const args = typeApplicationArguments(spelling);
  if (container && builtInContainer(container, source, indexes)) {
    if (args?.length === 2) return { source, key: args[0], value: args[1] };
    return;
  }
  const alias = projectedMapAlias(tsAppliedName(spelling) ?? spelling, source, indexes);
  if (!alias || !builtInContainer(alias.type, alias.source, indexes)) return;
  if ((args?.length ?? 0) !== (alias.parameters?.length ?? 0)) return;
  const parameter = (name: string) =>
    alias.parameters?.findIndex((p) => canonicalTypeScriptName(p.name) === name) ?? -1;
  const index = parameter(alias.value);
  return {
    source: index < 0 ? alias.source : source,
    key: args?.[parameter(alias.key)] ?? alias.key,
    value: args?.[index] ?? alias.value,
  };
}

function intrinsicArray(source: TypeRef, name: string, indexes: ScopeResolutionIndexes) {
  const signature = boundIndexSignature(name, {
    scope: source.declaredAtScope,
    position: source.lookupPosition,
    indexes,
  });
  if (
    signature?.def.type === 'TypeAlias' &&
    (signature.array === true || signature.tuple) &&
    !projectAugmentsArray(signature.scope, indexes)
  )
    return 'Array';
}

function externalCollection(
  name: string,
  binding: TypeRef,
  indexes: ScopeResolutionIndexes,
  externalNames: Pick<ReadonlySet<string>, 'has'>,
) {
  if (writtenArrayElement(name) || tupleElements(name))
    return projectAugmentsArray(binding.declaredAtScope, indexes) ? undefined : 'Array';
  const global = name.startsWith('globalThis.');
  const host = global ? name.slice('globalThis.'.length) : name;
  if (externalNames.has(host) && builtInContainer(global ? 'globalThis' : name, binding, indexes))
    return host;
}

function collectionArm(
  binding: TypeRef,
  indexes: ScopeResolutionIndexes,
  externalNames: Pick<ReadonlySet<string>, 'has'>,
) {
  const spelling = binding.declaredSpelling ?? binding.rawName;
  const arms = spelling.includes('|') ? nonNullableArms(spelling) : undefined;
  if (arms && arms.length > 1) return arms;
  const type = arms?.[0] ?? spelling;
  const name = tsAppliedName(type) ?? type;
  const host = externalCollection(name, binding, indexes, externalNames);
  if (host) return host;
  if (!isNamedType(name) || bindsTypeParameter(binding.declaredAtScope, name, indexes)) return;
  return (
    projectedCollectionAlias(name, binding, indexes)?.source ??
    intrinsicArray(binding, name, indexes)
  );
}

/** Share one bound across nested unions. A generic registration is unsafe
 * with any host arm. A proven guard can return the surviving application arms. */
function declaredCollection(
  binding: TypeRef,
  indexes: ScopeResolutionIndexes,
  externalNames: Pick<ReadonlySet<string>, 'has'>,
  excludes?: (host: string) => boolean,
) {
  let pending: TypeRef[] | undefined;
  let candidates: TypeRef[] | undefined;
  let surviving: TypeRef[] | undefined;
  function queue(arms: string[], remaining: number) {
    pending ??= [];
    if (arms.length + pending.length >= remaining) return false;
    for (const type of arms) pending.push(atSource(binding, binding, type));
    return true;
  }
  function hostResult(host: string) {
    if (!pending) return host;
    if (!excludes?.(host)) return null;
    candidates ??= [];
    surviving = candidates;
  }
  for (let remaining = INTERSECTION_LIMIT; remaining > 0; remaining--) {
    const arm = collectionArm(binding, indexes, externalNames);
    if (Array.isArray(arm)) {
      if (!queue(arm, remaining)) return null;
    } else if (typeof arm === 'string') {
      const result = hostResult(arm);
      if (result !== undefined) return result;
    } else if (arm) {
      binding = arm;
      continue;
    } else if (excludes) {
      candidates ??= [];
      candidates.push(binding);
    }
    const next = pending?.pop();
    if (!next) return surviving;
    binding = next;
  }
  return null;
}

/** A remaining key must agree on the same declaration in every surviving object. */
export const tsGuardedLiteralMember: NonNullable<ScopeResolver['resolveDeclaredReceiverMember']> = (
  binding,
  memberName,
  site,
  indexes,
) => {
  if (
    site.kind !== 'call' ||
    memberName !== site.name ||
    (binding.source !== 'parameter-annotation' && binding.source !== 'annotation')
  )
    return;
  const guard = collectionGuard(binding, site, indexes);
  if (!guard) return;
  const objects = declaredCollection(binding, indexes, guard.keys, guard.excludes);
  if (!Array.isArray(objects)) return;
  let definition;
  for (const object of objects) {
    const name = object.rawName;
    if (!name.startsWith('typeof ')) return;
    const member = guardedObjectMember(name.slice(7), object, site, indexes, guard);
    if (member === undefined || (member && definition && definition.nodeId !== member.nodeId))
      return;
    if (member) definition = member;
  }
  if (definition) return { kind: 'resolved', definition };
};

function collectionIndex(
  source: TypeRef,
  type: string,
  index: IndexOperand | undefined,
  indexes: ScopeResolutionIndexes,
) {
  if (index?.kind === 'rejected') return;
  const operand = index?.kind === 'literal' ? { kind: index.kind, value: index.value } : undefined;
  const item = validateTsIndexElement(
    type,
    {
      kind: 'index',
      operand,
      hasDeclaration: (name) => !builtInContainer(name, source, indexes),
    },
    'runtime',
  );
  if (item) return atSource(source, source, item);
}

function collectionStep(
  source: TypeRef,
  step: MixedChainStep,
  indexes: ScopeResolutionIndexes,
  externalNames: ReadonlySet<string>,
) {
  const spelling = source.declaredSpelling ?? source.rawName;
  const type = stripNullableUnion(spelling);
  if (step.kind === 'index') return collectionIndex(source, type, step.operand, indexes);
  if (step.kind !== 'call') return;
  if (step.name === 'get') {
    const map = mapArguments(type === spelling ? source : atSource(source, source, type), indexes);
    if (map) return atSource(source, map.source, map.value);
    return;
  }
  if (step.name !== 'add' && step.name !== 'set') return;
  const host = declaredCollection(source, indexes, externalNames);
  if (step.name === 'add' && (host === 'Set' || host === 'WeakSet')) return source;
  if (step.name === 'set' && (host === 'Map' || host === 'WeakMap')) return source;
}

/** Aliases use the names in the declaring module. A map value supplied as
 * a type argument instead keeps the caller's bindings. */
export const tsDeclaredReceiverType: NonNullable<ScopeResolver['declaredReceiverType']> = (
  binding,
  steps,
  indexes,
  externalNames,
) => {
  if (binding.source === 'constructor-inferred' && !binding.rawName.startsWith('globalThis.'))
    return;
  if (steps) {
    for (const step of steps) {
      const next = collectionStep(binding, step, indexes, externalNames);
      if (!next) return;
      binding = next;
    }
  }
  const result = declaredCollection(binding, indexes, externalNames);
  return typeof result === 'object' ? null : result;
};

function mapLookupValue(source: TypeRef, indexes: ScopeResolutionIndexes, actual?: string) {
  const resolved = mapArguments(source, indexes);
  if (!resolved) return;
  const { key, value } = resolved;
  if (actual && /^(string|number|boolean|bigint|symbol)$/u.test(key) && key !== actual) return;
  if (!isNamedType(value)) return;
  const name = tsAppliedName(value) ?? value;
  if (bindsTypeParameter(resolved.source.declaredAtScope, name, indexes)) return;
  const def = uniqueDeclaration(name, {
    scope: resolved.source.declaredAtScope,
    position: resolved.source.lookupPosition,
    indexes,
  });
  if (def?.type !== 'Class' && def?.type !== 'Interface') return;
  return { def, declaredSpelling: value, source: resolved.source };
}

function arrayMethodReceiver(site: ReferenceSite) {
  if (site.name !== 'slice' && site.name !== 'reverse') return;
  if (site.receiverChain || site.spreadArguments || site.arity > (site.name === 'slice' ? 2 : 0))
    return;
  if (
    site.arity &&
    (site.argumentTypes?.length !== site.arity ||
      site.argumentTypes.some((value) => value !== 'number' && value !== 'undefined'))
  )
    return;
  return site.explicitReceiver?.name;
}

// A built-in slice or reverse preserves the array element type without a
// project method to select. Keep project-defined calls on the normal path.
export function bindSavedArrayElement(
  site: ReferenceSite,
  uses: readonly (ReferenceSite | CallResultAssignmentSite)[],
  indexes: ScopeResolutionIndexes,
  facts: ReturnType<typeof declarationScope>,
) {
  const name = arrayMethodReceiver(site);
  if (!name) return false;
  const use = uses[0];
  if (
    uses.length !== 1 ||
    !('callSite' in use) ||
    (use.element !== 'index' && use.element !== 'index-access')
  )
    return false;
  const path = facts?.indexedResults?.[sourceRangeKey(site.atRange)];
  if (path?.length !== 1 || path[0].kind !== 'literal') return false;
  const key = path[0].value;
  if (!key.startsWith('n:p:')) return false;
  const index = Number(key.slice(4));
  if (!isArrayElementIndex(index)) return false;
  const source = findReceiverTypeBinding(site.inScope, name, indexes, {
    purpose: 'value',
    position: site.atRange,
  });
  if (!source?.bindingRange || projectAugmentsArray(source.declaredAtScope, indexes)) return false;
  const guard = facts.savedIndexGuards?.[site.atRange.startLine + ':' + site.atRange.startCol];
  if (guard === undefined) return false;
  const parameter = source.bindingRange.startLine + ':' + source.bindingRange.startCol;
  if (
    facts.receiverGuards?.optionalParameters?.[parameter] &&
    guard !== true &&
    guard !== 'undefined'
  )
    return false;
  const type = parameterArrayType(source, guard);
  if (
    !type ||
    !arrayElement(type, source, indexes) ||
    (site.name === 'reverse' && isReadonlySequence(type))
  )
    return false;
  const scope = indexes.scopeTree.getScope(use.inScope);
  if (!scope || scope.typeBindingTakeovers?.has(use.lhs) || scope.typeBindings.has(use.lhs))
    return false;
  const result = projectedSlot(
    {
      rawName: name,
      declaredAtScope: use.inScope,
      source: 'assignment-inferred',
      bindingRange: use.callSite,
    },
    source,
    type,
    index,
    false,
    indexes,
    { indexed: true, checked: checksIndexedReads(use.inScope, indexes) },
  );
  if (!result) return false;
  (scope.typeBindings as Map<string, TypeRef>).set(use.lhs, storedTupleReceiver(result));
  return true;
}

export function mapLookupResult(
  site: ReferenceSite,
  indexes: ScopeResolutionIndexes,
  key?: string,
) {
  const receiver = site.explicitReceiver?.name;
  if (!receiver || receiver.indexOf('.') !== receiver.lastIndexOf('.')) return;
  const source = tsIterableSource(site.inScope, receiver, site.atRange, indexes);
  if (source) return mapLookupValue(source, indexes, key);
}

function endsAtCall(binding: TypeRef, call: Range): boolean {
  return (
    binding.bindingRange?.endLine === call.endLine && binding.bindingRange.endCol === call.endCol
  );
}

/** A propagated annotation belongs to the factory. Check its result against
 * the local binding at the write, keeping the factory's type lookup scope. */
function bindAssignedReturn(use: CallResultAssignmentSite, indexes: ScopeResolutionIndexes) {
  if (use.element) return;
  const scope = indexes.scopeTree.getScope(use.inScope);
  const spans = scope?.typeBindingTakeovers?.get(use.lhs) as TypeBindingTakeover[] | undefined;
  if (!spans) return;
  const slots = declarationSlotsAt(spans, use.callSite);
  if (!slots) return;
  const binding = spans[slots[0]].type;
  if (binding?.source !== 'return-annotation' || !endsAtCall(binding, use.callSite)) return;
  const type: TypeRef = { ...binding, source: 'assignment-inferred' };
  for (const i of slots) spans[i] = { ...spans[i], type };
}

/** Only the binding whose initializer ends at this call can carry its result. */
export function saveMemberResult(
  use: CallResultAssignmentSite,
  site: ReferenceSite,
  source: Pick<TypeRef, 'declaredAtScope' | 'lookupPosition' | 'lookupPurpose'>,
  name: string,
  indexes: ScopeResolutionIndexes,
): TypeRef | undefined {
  const scope = indexes.scopeTree.getScope(use.inScope);
  if (!scope) return;
  const bindings = scope.typeBindings as Map<string, TypeRef>;
  const spans = scope.typeBindingTakeovers?.get(use.lhs) as TypeBindingTakeover[] | undefined;
  const slots = spans && declarationSlotsAt(spans, site.atRange);
  const slot = spans && slots && spans[slots[0]];
  const binding = slot ? slot.type : bindings.get(use.lhs);
  const result = memberResultBinding(binding, site, source, name, slot?.declaration);
  if (!result) return;
  if (spans && slots) {
    for (const i of slots) spans[i] = { ...spans[i], type: result };
  } else bindings.set(use.lhs, result);
  return result;
}

function memberResultBinding(
  binding: TypeRef | undefined,
  site: ReferenceSite,
  source: Pick<TypeRef, 'declaredAtScope' | 'lookupPosition' | 'lookupPurpose'>,
  name: string,
  declaration: Range | undefined,
): TypeRef | undefined {
  // A namespace call reserves its span without assuming the public member
  // is a factory. Fill it only from the invocation selected at that span.
  if (!binding) {
    if (!declaration || !site.explicitReceiver) return;
    const selected: TypeRef = {
      rawName: name,
      bindingRange: declaration,
      declaredAtScope: source.declaredAtScope,
      lookupPosition: source.lookupPosition,
      source: 'assignment-inferred',
      lookupPurpose: 'type',
    };
    return endsAtCall(selected, site.atRange) ? selected : undefined;
  }
  if (!endsAtCall(binding, site.atRange)) return;
  // A call through a parameter starts with the propagated type of the
  // parameter itself. Only its initializer can supply a different result.
  if (!site.explicitReceiver && binding.source === 'parameter-annotation')
    return { ...atSource(binding, source, name), source: 'receiver-propagated' };
  if (
    binding.source !== 'assignment-inferred' ||
    binding.rawName !==
      (site.explicitReceiver ? site.explicitReceiver.name + '.' + site.name : site.name)
  )
    return;
  const result = atSource(binding, source, name);
  // The claim walker checks a write against the owner at its assignment.
  // A receiver-propagated declaration would instead have to overlap the let.
  if (declaration && !binding.awaited) {
    // An inferred constructor argument is a value even when a type parameter
    // with the same name supplies a different constraint.
    return source.lookupPurpose === 'value' ? { ...result, lookupPurpose: 'value' } : result;
  }
  return binding.awaited || !site.explicitReceiver
    ? { ...result, awaited: undefined, source: 'receiver-propagated' }
    : result;
}

/** A proven built-in projection takes precedence. A custom receiver needs
 * the exact selected call before its declared iterable result can be used. */
export const tsIterationAssignment: ScopeResolver['callResultAssignmentApplies'] = (
  site,
  indexes,
) => {
  if (!site.element || !parseIteration(site.element)) return false;
  const binding = indexes.scopeTree.getScope(site.inScope)?.typeBindings.get(site.lhs);
  return !binding || binding.rawName === site.element;
};

export const resolveIterationResult: ScopeResolver['callResultElementType'] = (
  _callee,
  returned,
  route,
  indexes,
) => {
  const slot = parseIteration(route);
  if (slot) return asIterationElement(returned, returned, slot, '', indexes);
};

/** A rejected built-in operation cannot use a same-named method from another
 * class. Leave ordinary getters and inherited fields to member resolution. */
function rejectIterationAlias(scope: ScopeId, binding: TypeRef, indexes: ScopeResolutionIndexes) {
  if (!binding.declaredSpelling || !scalarIteration.test(binding.declaredSpelling)) return false;
  const dot = binding.rawName.lastIndexOf('.');
  if (dot < 0) return true;
  const parent = tsIterableSource(
    scope,
    binding.rawName.slice(0, dot),
    binding.lookupPosition,
    indexes,
  );
  if (!parent) return true;
  const type = parent.declaredSpelling ?? parent.rawName;
  if (type.endsWith('[]')) return true;
  const container = iterableContainer.exec(type)?.[1];
  return !!container && builtInContainer(container, parent, indexes);
}

function savedField(
  binding: TypeRef,
  aliases: Record<string, string>,
  indexes: ScopeResolutionIndexes,
  projectTuple: (scope: ScopeId, binding: TypeRef, spelling: string) => TypeRef | undefined,
  guards?: ReceiverGuards,
) {
  if (
    binding.source !== 'assignment-inferred' ||
    !binding.bindingRange ||
    !binding.rawName.includes('.')
  )
    return;
  const path = aliases[sourceRangeKey(binding.bindingRange)];
  if (!path) return;
  const [name, key, suffix] = path.split('.');
  if (!key || suffix) return;
  let source = findReceiverTypeBinding(binding.declaredAtScope, name, indexes, {
    position: binding.lookupPosition,
    purpose: 'value',
  });
  // A saved field can precede the synthesized tuple binding in the map.
  // Project only the immutable slot recorded at this exact local declaration.
  const slot = source?.bindingRange && aliases[sourceRangeKey(source.bindingRange)];
  if (
    source &&
    slot?.startsWith(TUPLE_BINDING_PREFIX) &&
    slot === (source.declaredSpelling ?? source.rawName)
  )
    source = projectTuple(source.declaredAtScope, source, slot);
  const projected =
    source &&
    projectedFieldType(
      source,
      key,
      indexes,
      binding.declaredAtScope,
      undefined,
      binding.rawName.includes('?.'),
    );
  const result = savedFieldGuard(projected, binding, indexes, guards);
  if (!result) return;
  const { declaredSpelling } = result;
  const selected = stripNullableUnion(declaredSpelling);
  // Match annotation lookup without exposing a qualification in a type argument.
  const rawName = selected.includes('<') ? stripQualifier(selected) : selected;
  return {
    ...binding,
    rawName,
    ...(rawName !== declaredSpelling ? { declaredSpelling } : {}),
    ...(selected !== declaredSpelling ? { nullableField: true } : {}),
    lookupPurpose: 'type' as const,
    declaredAtScope: result.scope,
    lookupPosition: result.position,
  };
}

function populateFileRangeBindings(file: ParsedFile, indexes: ScopeResolutionIndexes) {
  const declarations = declarationScope(file.captureSideChannel);
  const aliases = declarations?.valueAliases;
  // Siblings in `const [a, b] = row` read the same written tuple. Share only
  // its syntax within this file. Alias and type parameter lookups depend on scope.
  let inlineTuples: Map<string, readonly string[]> | undefined;
  function projectTuple(scope: ScopeId, binding: TypeRef, spelling: string) {
    inlineTuples ??= new Map();
    const range = binding.bindingRange;
    return projectedBinding(
      scope,
      binding,
      spelling.slice(TUPLE_BINDING_PREFIX.length),
      indexes,
      inlineTuples,
      undefined,
      range ? declarations?.savedIndexGuards?.[range.startLine + ':' + range.startCol] : undefined,
    );
  }
  let positional = false;
  for (const scope of file.scopes) {
    positional ||= !!scope.typeBindingTakeovers;
    const bindings = scope.typeBindings as Map<string, TypeRef>;
    for (const [name, binding] of bindings) {
      const spelling = binding.declaredSpelling ?? binding.rawName;
      const sentinel = spelling.startsWith('__');
      let resolved: TypeRef | undefined;
      if (!sentinel)
        resolved =
          aliases &&
          savedField(binding, aliases, indexes, projectTuple, declarations?.receiverGuards);
      else if (spelling.startsWith(TUPLE_BINDING_PREFIX))
        resolved = projectTuple(scope.id, binding, spelling);
      else resolved = iteratedBinding(scope.id, binding, indexes);
      if (resolved) bindings.set(name, resolved);
      else if (
        sentinel &&
        (parseMapTupleSentinel(spelling) || rejectIterationAlias(scope.id, binding, indexes))
      ) {
        // Retain the lexical name claim, without an unsupported receiver.
        bindings.delete(name);
      }
    }
  }
  if (positional)
    file.callResultAssignmentSites?.forEach((use) => bindAssignedReturn(use, indexes));
}

/** Resolve positional binding facts once the iterable and type aliases have been bound. */
export const populateTsRangeBindings = ((files, indexes) => {
  for (const file of files) populateFileRangeBindings(file, indexes);
}) satisfies NonNullable<ScopeResolver['populateRangeBindings']>;
