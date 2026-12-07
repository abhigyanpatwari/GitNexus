import type { NameClaimResult } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { extractElementTypeFromString } from '../../type-extractors/shared.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { isCsharpReservedTypeKeyword } from './identifiers.js';
import { incompatibleNumericKey } from './numeric-index.js';
import {
  declaredCsharpIndexer,
  declaredIndexerKey,
  declaredIndexerResult,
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
  if (!isCsharpReservedTypeKeyword(key) || key === 'object' || key === operand) return false;
  if (operand === 'null') return key !== 'string';
  if (!isCsharpReservedTypeKeyword(operand)) return false;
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

function namespaceTiers(via: IndexRoute) {
  const context = via.declarationContext;
  if (!context) return;
  const { scope, indexes } = context;
  const lookup = indexes.namespaceLookupTiersByScope;
  const owner = [scope, ...indexes.scopeTree.getAncestors(scope)].find((id) => lookup?.has(id));
  if (owner) return lookup?.get(owner);
}

/** Search the using directives visible where the container type was declared.
 * A nearer namespace import may supply its own collection, even from an
 * unindexed assembly. A same-named type from a sibling namespace is invisible. */
function importsFrameworkCollection(name: string, via: IndexRoute): boolean {
  const context = via.declarationContext;
  if (!context || via.hasDeclaration?.(name, localCollection)) return false;
  const { indexes } = context;
  const tiers = namespaceTiers(via);
  if (!tiers) return false;
  const enclosing = tiers[0]?.[0] ?? '';
  for (const tier of tiers) {
    if (tier.some((ns) => indexes.namespaceFqnBindings.get(ns)?.has(name))) return false;
    if (tier.includes(GENERIC_NAMESPACE)) return !hasSourceCollection(name, via, enclosing);
    if (tier.some((ns) => ns !== '' && ns !== enclosing && !enclosing.startsWith(ns + '.')))
      return false;
  }
  return false;
}

function hasSourceCollection(name: string, via: IndexRoute, enclosing: string): boolean {
  const namespaces = new Set([GENERIC_NAMESPACE]);
  const parts = enclosing.split('.').filter(Boolean);
  while (parts.length) {
    namespaces.add(`${parts.join('.')}.${GENERIC_NAMESPACE}`);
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
  if (open < 0) return false;
  const absolute = type.startsWith('global::');
  const spelling = type
    .slice(0, open)
    .trim()
    .replace(/^global::/u, '');
  const name = spelling.split('.').at(-1);
  if (!names.has(name)) return false;
  if (spelling === name) return !absolute && importsFrameworkCollection(name, via);
  if (spelling !== GENERIC_NAMESPACE + '.' + name) return false;
  const enclosing = absolute ? '' : (namespaceTiers(via)?.[0]?.[0] ?? '');
  if (hasSourceCollection(name, via, enclosing)) return false;
  return absolute || !via.hasDeclaration?.('System', shadowsNamespace);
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
  const match = rawName.match(
    /^(?:[A-Za-z_][A-Za-z0-9_.]*\.)?(?:Dictionary|IDictionary|IReadOnlyDictionary|SortedDictionary|ConcurrentDictionary|ImmutableDictionary)<(.+)>$/,
  );
  if (match === null) return undefined;
  const inner = match[1]!;
  // Split on the top-level comma (tolerate nested `<...>`).
  let depth = 0;
  let commaIdx = -1;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '<') depth++;
    else if (ch === '>') depth--;
    else if (ch === ',' && depth === 0) {
      commaIdx = i;
      break;
    }
  }
  if (commaIdx === -1) return undefined;
  return { key: inner.slice(0, commaIdx).trim(), value: inner.slice(commaIdx + 1).trim() };
}

function frameworkName(spelling: string, via: IndexRoute): string | undefined {
  const name = spelling
    .split('<', 1)[0]
    .replace(/^global::/u, '')
    .split('.')
    .at(-1);
  const family = FRAMEWORK_LISTS.has(name) ? FRAMEWORK_LISTS : FRAMEWORK_DICTIONARIES;
  if (isFrameworkCollection(spelling, family, via)) return `global::${GENERIC_NAMESPACE}.${name}`;
}

function declaredElement(container: string, via: IndexRoute): string | null | undefined {
  if (!via.operand || !via.declarationContext || container.endsWith('[]')) return;
  if (frameworkName(container, via)) return;
  const indexer = declaredCsharpIndexer(container, via, namespaceTiers(via));
  if (!indexer) return;
  const key = declaredIndexerKey(indexer, via.declarationContext);
  if (!key) return;
  if (incompatibleCollectionKey(key, via)) {
    via.rejectOperand?.();
    return null;
  }
  if (via.operand.value.split(':', 1)[0] === key)
    return declaredIndexerResult(indexer, via.declarationContext, frameworkName);
}

function indexedElement(
  container: string,
  via: IndexRoute,
  nestedArray?: string,
): string | undefined {
  const type = container.replace(/^global::/u, '');
  const args = extractDictionaryArgs(type);
  const collections = args ? FRAMEWORK_DICTIONARIES : FRAMEWORK_LISTS;
  if (
    incompatibleCollectionKey(args?.key ?? 'int', via) &&
    isFrameworkCollection(container, collections, via)
  )
    return via.rejectOperand?.();
  if (args) return args.value;
  const operand = via.operand?.value;
  if (operand && type.endsWith('[]') && NON_INTEGRAL_ARRAY_INDEX_TYPES.has(operand))
    return via.rejectOperand?.();
  return nestedArray ?? extractElementTypeFromString(container);
}

/** Carry written array, framework collection, and declared indexer results into the next subscript. */
export function validateCsharpIndexElement(
  container: string,
  via: ElementAccessRoute,
): string | undefined {
  if (via.kind !== 'index') return;
  if (container.endsWith('[]'))
    return indexedElement(container, via, container.slice(0, -2).trimEnd());
  const declared = declaredElement(container, via);
  if (declared !== undefined) return declared ?? undefined;
  const type = container.replace(/^global::/u, '');
  const args = extractDictionaryArgs(type);
  if (!isFrameworkCollection(container, args ? FRAMEWORK_DICTIONARIES : FRAMEWORK_LISTS, via))
    return;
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
    const declared = declaredElement(containerType, via);
    return declared === undefined ? indexedElement(containerType, via) : (declared ?? undefined);
  }
  if (via.name !== 'Values' && via.name !== 'Keys') return undefined;
  const args = extractDictionaryArgs(containerType);
  if (args === undefined) return undefined;
  return via.name === 'Values' ? args.value : args.key;
}
