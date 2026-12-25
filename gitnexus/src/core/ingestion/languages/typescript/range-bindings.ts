import {
  makeScopeId,
  soleBindingDefinition,
  type CallResultAssignmentSite,
  type ParsedFile,
  type ReferenceSite,
  type ScopeId,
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
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { PROMISE_APPLICATION, awaitedBinding } from './awaited.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { canonicalTypeScriptName } from './identifiers.js';
import { declarationScope } from './module-kind.js';
import { MAP_APPLICATION, projectedFieldType, projectedMapAlias } from './type-projections.js';
import { boundIndexSignature, uniqueDeclaration } from './index-signatures.js';
import { isNamedType, tsAppliedName, tsQualifiedTypeLookupSpelling } from './interpret.js';
import { ITERABLE_FIELD_PREFIX, ITERATOR_ALIAS_PREFIX, iterableContainer } from './iteration.js';
import {
  TUPLE_BINDING_PREFIX,
  tupleElement,
  tupleElements,
  writtenArrayElement,
} from './tuple-elements.js';

function builtInContainer(name: string, source: TypeRef, indexes: ScopeResolutionIndexes): boolean {
  const lookup = { purpose: 'type' as const, position: source.lookupPosition };
  return (
    !bindsTypeParameter(source.declaredAtScope, name, indexes) &&
    lookupNameClaim(source.declaredAtScope, name, indexes, lookup).status === 'absent' &&
    // Following a local constructor alias can replace constructor-inferred
    // with assignment-inferred while retaining the original spelling.
    ((source.source !== 'constructor-inferred' && source.source !== 'assignment-inferred') ||
      lookupNameClaim(source.declaredAtScope, name, indexes, { ...lookup, purpose: 'value' })
        .status === 'absent')
  );
}

function arrayElement(
  spelling: string,
  source: TypeRef,
  indexes: ScopeResolutionIndexes,
): string | undefined {
  if (spelling.endsWith('[]')) return writtenArrayElement(spelling);
  const name = /^(Array|ReadonlyArray)\s*</u.exec(spelling)?.[1];
  if (!name || !builtInContainer(name, source, indexes)) return;
  const args = typeApplicationArguments(spelling);
  if (args?.length === 1) return tupleElement(args, 0);
}

function atSource(
  binding: TypeRef,
  source: Pick<TypeRef, 'declaredAtScope' | 'lookupPosition'>,
  rawName: string,
): TypeRef {
  const optional = rawName.endsWith('?');
  return {
    ...binding,
    rawName: optional ? rawName.slice(0, -1) : rawName,
    declaredSpelling: optional ? rawName : undefined,
    declaredAtScope: source.declaredAtScope,
    lookupPosition: source.lookupPosition,
    lookupPurpose: 'type',
  };
}

/** Read an alias at its declaration. Its element names may be shadowed at the use site. */
function projectedSlot(
  binding: TypeRef,
  source: TypeRef,
  spelling: string,
  index: number,
  rest: boolean,
  indexes: ScopeResolutionIndexes,
  projection?: { inlineTuples: Map<string, readonly string[]>; indexed: boolean },
): TypeRef | undefined {
  const inlineTuples = projection?.inlineTuples;
  const indexed = projection?.indexed;
  function projectedTuple(name: string) {
    const array = arrayElement(name, source, indexes);
    if (array)
      return bindsTypeParameter(source.declaredAtScope, array, indexes) ? undefined : array;
    if (bindsTypeParameter(source.declaredAtScope, name, indexes)) return;
    const signature = boundIndexSignature(tsAppliedName(name) ?? name, {
      scope: source.declaredAtScope,
      position: source.lookupPosition,
      indexes,
    });
    if (!signature) return;
    if (
      (signature.array || (indexed && signature.key === 'number' && !signature.namedProperties)) &&
      signature.value
    ) {
      const parameter =
        signature.def.typeParameters?.findIndex(({ name }) => name === signature.value) ?? -1;
      if (parameter >= 0) return typeApplicationArguments(name)?.[parameter];
    } else if (!signature.tuple || signature.def.typeParameters?.length) return;
    source = {
      ...source,
      declaredAtScope: signature.scope,
      lookupPosition: signature.def.declarationRange,
    };
    return signature.tuple ?? signature.value;
  }
  const prior = inlineTuples?.get(spelling);
  const elements = prior ?? tupleElements(spelling);
  if (!prior && elements) inlineTuples?.set(spelling, elements);
  const slots = elements ?? projectedTuple(spelling);
  if (!slots) return;
  if (typeof slots === 'string') return atSource(binding, source, rest ? spelling : slots);
  const element = tupleElement(slots, index, rest, projectedTuple);
  if (!element) return;
  const result = atSource(binding, source, element);
  if (!bindsTypeParameter(source.declaredAtScope, result.rawName, indexes)) return result;
}

/** A constructor default must supply the same owner, even across an imported alias. */
function matchingDefault(
  fallback: string,
  binding: TypeRef,
  source: TypeRef,
  indexes: ScopeResolutionIndexes,
): boolean {
  if (!fallback) return false;
  const value = lookupNameClaim(binding.declaredAtScope, fallback, indexes, {
    purpose: 'value',
    position: binding.lookupPosition,
  }).bindings;
  const declared = lookupNameClaim(source.declaredAtScope, source.rawName, indexes, {
    purpose: 'type',
    position: source.lookupPosition,
  }).bindings;
  const owner = soleBindingDefinition(declared)?.nodeId;
  return !!owner && soleBindingDefinition(value)?.nodeId === owner;
}

function projectedBinding(
  scope: ScopeId,
  binding: TypeRef,
  marker: string,
  indexes: ScopeResolutionIndexes,
  inlineTuples: Map<string, readonly string[]>,
): TypeRef | undefined {
  const colon = marker.indexOf(':');
  const rest = marker.startsWith('*');
  const indexed = marker.startsWith('@');
  const [positions, fallback] = marker.slice(rest || indexed ? 1 : 0, colon).split('=');
  const path = positions ? positions.split(',').map(Number) : [];
  const name = canonicalTypeScriptName(marker.slice(colon + 1));
  const byValue = binding.source === 'assignment-inferred';
  let source = binding;
  if (byValue) {
    source = parseMapTupleSentinel(name)
      ? iteratedBinding(scope, { ...binding, rawName: name }, indexes)
      : findReceiverTypeBinding(scope, name, indexes, {
          purpose: 'value',
          position: binding.lookupPosition,
        });
  }
  if (!source) return;
  let spelling = byValue ? (source.declaredSpelling ?? source.rawName) : name;
  const projection = { inlineTuples, indexed };
  for (const [depth, index] of path.entries()) {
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
  if (fallback === undefined) return source;
  if (matchingDefault(fallback, binding, source, indexes))
    return { ...source, declaredSpelling: undefined };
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
  const spelling = source.declaredSpelling ?? source.rawName;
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
  if (operation === 'call') {
    const source = findReceiverTypeBinding(scope, name, indexes, { purpose: 'value', position });
    if (source?.source === 'return-annotation')
      return asIterationElement(binding, source, slot, '', indexes);
    return;
  }
  const source = tsIterableSource(scope, name, position, indexes);
  if (source) return asIterationElement(binding, source, slot, operation, indexes);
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

/** Only the original const declaration can carry a saved result. */
export function saveMemberResult(
  use: CallResultAssignmentSite,
  site: ReferenceSite,
  source: Pick<TypeRef, 'declaredAtScope' | 'lookupPosition'>,
  name: string,
  indexes: ScopeResolutionIndexes,
) {
  const bindings = indexes.scopeTree.getScope(use.inScope)?.typeBindings as Map<string, TypeRef>;
  const binding = bindings?.get(use.lhs);
  if (
    binding?.source === 'assignment-inferred' &&
    binding.rawName === site.explicitReceiver?.name + '.' + site.name &&
    binding.bindingRange?.endLine === site.atRange.endLine &&
    binding.bindingRange?.endCol === site.atRange.endCol
  ) {
    const result = atSource(binding, source, name);
    bindings.set(
      use.lhs,
      binding.awaited ? { ...result, awaited: undefined, source: 'receiver-propagated' } : result,
    );
  }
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
  const source = findReceiverTypeBinding(binding.declaredAtScope, name, indexes, {
    position: binding.lookupPosition,
    purpose: 'value',
  });
  const result = source && projectedFieldType(source, key, indexes);
  if (result)
    return {
      ...binding,
      rawName: result.declaredSpelling,
      lookupPurpose: 'type' as const,
      declaredAtScope: result.scope,
      lookupPosition: result.position,
    };
}

function populateFileRangeBindings(file: ParsedFile, indexes: ScopeResolutionIndexes) {
  const aliases = declarationScope(file.captureSideChannel)?.valueAliases;
  // Siblings in `const [a, b] = row` read the same written tuple. Share only
  // its syntax within this file. Alias and type parameter lookups depend on scope.
  let inlineTuples: Map<string, readonly string[]> | undefined;
  for (const scope of file.scopes) {
    const bindings = scope.typeBindings as Map<string, TypeRef>;
    for (const [name, binding] of bindings) {
      const spelling = binding.declaredSpelling ?? binding.rawName;
      const sentinel = spelling.startsWith('__');
      let resolved: TypeRef | undefined;
      if (!sentinel) resolved = aliases && savedField(binding, aliases, indexes);
      else if (spelling.startsWith(TUPLE_BINDING_PREFIX)) {
        inlineTuples ??= new Map();
        resolved = projectedBinding(
          scope.id,
          binding,
          spelling.slice(TUPLE_BINDING_PREFIX.length),
          indexes,
          inlineTuples,
        );
      } else resolved = iteratedBinding(scope.id, binding, indexes);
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
}

/** Resolve positional binding facts once the iterable and type aliases have been bound. */
export const populateTsRangeBindings = ((files, indexes) => {
  for (const file of files) populateFileRangeBindings(file, indexes);
}) satisfies NonNullable<ScopeResolver['populateRangeBindings']>;
