import { isCapturedSpanUse } from './indexer-bases.js';
import { csharpStaticIndexRoute } from './static-index-values.js';
import type { NameClaimResult, ScopeId } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { extractElementTypeFromString } from '../../type-extractors/shared.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { isCsharpReservedTypeKeyword } from './identifiers.js';
import { incompatibleNumericKey } from './numeric-index.js';
import {
  declaredCsharpIndexer,
  declaredIndexerKey,
  mayUseCsharpRangePattern,
  declaredRootSliceResult,
  declaredIndexerResult,
  excludesCsharpPrimitiveConversion,
  incompatibleCsharpDeclaredKey,
} from './declared-indexers.js';

// Other named types can define an implicit conversion to an array index.
const NON_INTEGRAL_ARRAY_INDEX_TYPES = new Set([
  'bool',
  'decimal',
  'double',
  'float',
  'null',
  'object',
  'string',
]);

function incompatibleCollectionKey(key: string, via: IndexRoute): boolean {
  if (!via.operand) return false;
  const [operand, literalValue] =
    via.operand.kind === 'literal' ? via.operand.value.split(':') : [via.operand.value];
  if (key === operand) return false;
  const tiers = (scope: ScopeId) => namespaceTiers(via, scope);
  if (!isCsharpReservedTypeKeyword(key)) return incompatibleCsharpDeclaredKey(key, via, tiers);
  if (operand.endsWith('*')) return true;
  if (key === 'object') return false;
  if (operand === '<lambda>' || operand === '<method>') return true;
  if (operand === '<from-end>') return key !== 'int';
  if (operand === 'null') return key !== 'string';
  if (!isCsharpReservedTypeKeyword(operand))
    return excludesCsharpPrimitiveConversion(via, tiers, undefined, [key]);
  const parameter = via.declarationContext?.operandBinding?.source === 'parameter-annotation';
  return (
    key === 'bool' ||
    key === 'string' ||
    operand === 'bool' ||
    operand === 'string' ||
    operand === 'object' ||
    incompatibleNumericKey(key, operand, literalValue, parameter)
  );
}

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
const GENERIC_NAMESPACE = 'System.Collections.Generic';
const FRAMEWORK_SPANS = new Set(['Span', 'ReadOnlySpan']);
const FRAMEWORK_DELEGATES = new Set(['Func', 'Action']);
function frameworkNamespace(name: string): string {
  return FRAMEWORK_SPANS.has(name) || FRAMEWORK_DELEGATES.has(name) ? 'System' : GENERIC_NAMESPACE;
}
const FRAMEWORK_LISTS = new Set(['List', 'IList', 'IReadOnlyList']);
const FRAMEWORK_DICTIONARIES = new Set(['Dictionary', 'IDictionary', 'IReadOnlyDictionary']);

function shadowsNamespace(claim: NameClaimResult): boolean {
  return (
    claim.imports.some((edge) => edge.kind === 'alias') ||
    claim.bindings.some(({ def }) => def.type !== 'Namespace')
  );
}

function localCollection(claim: NameClaimResult): boolean {
  return (
    claim.imports.some((edge) => edge.kind === 'alias') ||
    claim.bindings.some(
      ({ def, origin }) =>
        !def.namespacePrefix ||
        def.qualifiedName?.includes('.') ||
        (origin === 'local' && claim.scope?.kind === 'Namespace'),
    )
  );
}

function namespaceTiers(via: IndexRoute, scope = via.declarationContext?.scope) {
  const context = via.declarationContext;
  if (!context || !scope) return;
  const { indexes } = context;
  const lookup = indexes.namespaceLookupTiersByScope;
  const owner = [scope, ...indexes.scopeTree.getAncestors(scope)].find((id) => lookup?.has(id));
  if (owner) return lookup?.get(owner);
}

/** Search the using directives visible where the container type was declared.
 * A nearer namespace import may supply its own collection, even from an
 * unindexed assembly. A same-named type from a sibling namespace is invisible. */
function importsFrameworkCollection(name: string, via: IndexRoute): boolean {
  const namespace = frameworkNamespace(name);
  const context = via.declarationContext;
  if (!context || via.hasDeclaration?.(name, localCollection)) return false;
  const { indexes } = context;
  const tiers = namespaceTiers(via);
  if (!tiers) return false;
  const enclosing = tiers[0]?.[0] ?? '';
  for (const tier of tiers) {
    if (tier.some((ns) => indexes.namespaceFqnBindings.get(ns)?.has(name))) return false;
    if (tier.includes(namespace)) return !hasSourceCollection(name, via, enclosing);
    if (tier.some((ns) => ns !== '' && ns !== enclosing && !enclosing.startsWith(ns + '.')))
      return false;
  }
  return false;
}

function hasSourceCollection(name: string, via: IndexRoute, enclosing: string): boolean {
  const namespace = frameworkNamespace(name);
  const namespaces = new Set([namespace]);
  const parts = enclosing.split('.').filter(Boolean);
  while (parts.length) {
    namespaces.add(`${parts.join('.')}.${namespace}`);
    parts.pop();
  }
  const bindings = via.declarationContext?.indexes.namespaceFqnBindings;
  if ([...namespaces].some((ns) => bindings?.get(ns)?.has(name))) return true;
  return (
    via.hasDeclaration?.(name, (claim) =>
      claim.bindings.some(({ def }) => namespaces.has(def.namespacePrefix ?? '')),
    ) ?? false
  );
}

function isFrameworkCollection(type: string, names: ReadonlySet<string>, via: IndexRoute): boolean {
  const open = type.indexOf('<');
  return open >= 0 && isFrameworkType(type.slice(0, open).trim(), names, via);
}

function isFrameworkType(type: string, names: ReadonlySet<string>, via: IndexRoute): boolean {
  const absolute = type.startsWith('global::');
  const spelling = type.replace(/^global::/u, '');
  const name = spelling.split('.').at(-1);
  if (!names.has(name)) return false;
  if (spelling === name) return !absolute && importsFrameworkCollection(name, via);
  if (spelling !== frameworkNamespace(name) + '.' + name) return false;
  const enclosing = absolute ? '' : (namespaceTiers(via)?.[0]?.[0] ?? '');
  if (hasSourceCollection(name, via, enclosing)) return false;
  return absolute || !via.hasDeclaration?.('System', shadowsNamespace);
}

/** Resolve the delegate at its field declaration. Only Action has a non-generic form. */
export function csharpFrameworkDelegateArity(type: string, via: IndexRoute): number | undefined {
  type = type.trim().replace(/\?$/u, '');
  const open = type.indexOf('<');
  const name = (open < 0 ? type : type.slice(0, open)).trimEnd();
  if (!isFrameworkType(name, FRAMEWORK_DELEGATES, via)) return;
  if (open < 0) return name.endsWith('Action') ? 0 : undefined;
  const args = typeApplicationArguments(type);
  if (!args?.length) return;
  return name.endsWith('Func') ? args.length - 1 : args.length;
}

/**
 * C# container element-type unwrapping.
 *
 * When the compound-receiver resolver encounters a trailing
 * `.Values` / `.Keys` on a dotted member-access chain, it calls the
 * provider's `elementTypeOf` hook to find the element
 * type. This module supplies the C# implementation — recognizing
 * Dictionary-family generics and returning the value or key type.
 *
 * Other languages (Python, Java, TypeScript) use method-call syntax for the
 * same access (`.values()` / `.keys()`), which the compound-receiver's
 * call-expression branch already handles; they answer only the `index` route.
 */

/** Extract (K, V) from `Dictionary<K, V>` / `IDictionary<K, V>` /
 *  `IReadOnlyDictionary<K, V>` / `SortedDictionary<K, V>` /
 *  `ConcurrentDictionary<K, V>` / `ImmutableDictionary<K, V>`.
 *  Returns undefined if the type name doesn't match or the argument
 *  list isn't exactly two top-level args. */
function extractDictionaryArgs(rawName: string): { key: string; value: string } | undefined {
  if (
    !/^(?:[A-Za-z_][A-Za-z0-9_.]*\.)?(?:Dictionary|IDictionary|IReadOnlyDictionary|SortedDictionary|ConcurrentDictionary|ImmutableDictionary)</u.test(
      rawName,
    )
  )
    return;
  const args = typeApplicationArguments(rawName);
  if (args?.length === 2) return { key: args[0], value: args[1] };
}

function frameworkName(spelling: string, via: IndexRoute): string | undefined {
  const name = spelling
    .split('<', 1)[0]
    .replace(/^global::/u, '')
    .split('.')
    .at(-1);
  if (FRAMEWORK_SPANS.has(name))
    return isFrameworkCollection(spelling, FRAMEWORK_SPANS, via)
      ? `global::System.${name}`
      : undefined;
  const family = FRAMEWORK_LISTS.has(name) ? FRAMEWORK_LISTS : FRAMEWORK_DICTIONARIES;
  if (isFrameworkCollection(spelling, family, via)) return `global::${GENERIC_NAMESPACE}.${name}`;
}

function rangeWithoutPrimitiveIndexer(key: string, via: IndexRoute): boolean {
  return via.operand?.value === '<range>' && key !== 'object' && isCsharpReservedTypeKeyword(key);
}

function usesRangePattern(container: string, key: string, via: IndexRoute): boolean {
  return (
    !!via.declarationContext &&
    rangeWithoutPrimitiveIndexer(key, via) &&
    mayUseCsharpRangePattern(container, via.declarationContext, (scope) =>
      namespaceTiers(via, scope),
    )
  );
}

function declaredElement(container: string, via: IndexRoute): string | null | undefined {
  if (!via.operand || !via.declarationContext || container.endsWith('[]')) return;
  if (frameworkName(container, via)) return;
  for (const indexer of declaredCsharpIndexer(container, via, (scope) =>
    namespaceTiers(via, scope),
  )) {
    if (!indexer) {
      via.rejectOperand?.();
      return null;
    }
    const key = declaredIndexerKey(indexer, via.declarationContext);
    if (!key) return;
    if (via.operand.value.split(':', 1)[0] === key)
      return declaredIndexerResult(indexer, via.declarationContext, frameworkName);
    if (usesRangePattern(container, key, via))
      return declaredRootSliceResult(indexer, via.declarationContext);
    if (!rangeWithoutPrimitiveIndexer(key, via) && !incompatibleCollectionKey(key, via)) return;
  }
}

function rejectsFrameworkKey(key: string | undefined, via: IndexRoute): boolean {
  const operand = via.operand?.value;
  // Unlike the sequence pattern, a dictionary takes its declared key for ^ and ranges.
  if (
    key &&
    (operand === '<range>' || operand === '<from-end>') &&
    key !== 'object' &&
    isCsharpReservedTypeKeyword(key)
  )
    return true;
  return incompatibleCollectionKey(key ?? 'int', via);
}

function incompatibleArrayKey(operand: string | undefined, via: IndexRoute): boolean {
  if (!operand) return false;
  return (
    NON_INTEGRAL_ARRAY_INDEX_TYPES.has(
      via.operand?.kind === 'literal' ? operand.split(':', 1)[0] : operand,
    ) ||
    operand === '<lambda>' ||
    operand === '<method>' ||
    operand.endsWith('*') ||
    excludesCsharpPrimitiveConversion(via, (scope) => namespaceTiers(via, scope), undefined, [
      'int',
      'uint',
      'long',
      'ulong',
    ])
  );
}

function indexedElement(
  container: string,
  via: IndexRoute,
  nestedArray?: string,
): string | undefined {
  const type = container.replace(/^global::/u, '');
  const args = extractDictionaryArgs(type);
  const framework = frameworkName(container, via);
  const operand = via.operand?.value;
  if (framework && !args && operand === '<range>') {
    // List<T> and the framework spans return a slice; the list interfaces have no Slice.
    return framework.endsWith('.List') || framework.endsWith('Span')
      ? container
      : via.rejectOperand?.();
  }
  if (framework && rejectsFrameworkKey(args?.key, via)) return via.rejectOperand?.();
  if (args) return args.value;
  if (operand === '<range>' && type.endsWith('[]')) return container;
  if (type.endsWith('[]') && incompatibleArrayKey(operand, via)) return via.rejectOperand?.();
  return nestedArray ?? extractElementTypeFromString(container);
}

/** Carry written array, framework collection, and declared indexer results into the next subscript. */
export function validateCsharpIndexElement(
  container: string,
  via: ElementAccessRoute,
): string | undefined {
  if (via.kind !== 'index') return;
  via = csharpStaticIndexRoute(via);
  // The flattened method scope can hold a local from a sibling closure.
  // Check the parameter spelling captured at the actual use before routing.
  if (isCapturedSpanUse(via, (type) => isFrameworkCollection(type, FRAMEWORK_SPANS, via)))
    via.markMemberlessElement?.();
  if (container.endsWith('[]'))
    return indexedElement(container, via, container.slice(0, -2).trimEnd());
  const declared = declaredElement(container, via);
  if (declared !== undefined) return declared ?? undefined;
  const type = container.replace(/^global::/u, '');
  const args = extractDictionaryArgs(type);
  const framework = frameworkName(container, via);
  if (!framework) return;
  return indexedElement(container, via, args?.value ?? typeApplicationArguments(type)?.[0]);
}

/**
 * Resolve `data.Values` / `data.Keys` on a Dictionary-like receiver
 * to its element-type simple name. Returns `undefined` for any
 * receiver / accessor combination we don't recognize, letting the
 * compound-receiver pass fall through to the regular field walk.
 */
export function unwrapCsharpElementType(
  containerType: string,
  via: ElementAccessRoute,
): string | undefined {
  if (via.kind === 'index') {
    via = csharpStaticIndexRoute(via);
    const declared = declaredElement(containerType, via);
    return declared === undefined ? indexedElement(containerType, via) : (declared ?? undefined);
  }
  if (via.name !== 'Values' && via.name !== 'Keys') return undefined;
  const args = extractDictionaryArgs(containerType);
  if (args === undefined) return undefined;
  return via.name === 'Values' ? args.value : args.key;
}
