import type { SymbolDefinition } from 'gitnexus-shared';
import type { ParameterInfo } from '../../method-types.js';
import { canonicalName } from './identifiers.js';
import { kotlinNominalType } from './nullable-heritage.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { kotlinMethodConfig } from '../../method-extractors/configs/jvm.js';
import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';

export interface KotlinArityMetadata {
  readonly variadicParameter?: NonNullable<SymbolDefinition['variadicParameter']>;
  readonly parameterNames?: readonly string[];
  readonly parameterCount: number | undefined;
  readonly requiredParameterCount: number | undefined;
  readonly parameterTypes: readonly string[] | undefined;
  readonly declaredParameterTypes?: readonly string[];
}

const primitiveTypes = [
  'Boolean',
  'Byte',
  'Short',
  'Int',
  'Long',
  'Char',
  'Float',
  'Double',
  'UByte',
  'UShort',
  'UInt',
  'ULong',
];
const nonCallableValueTypes = new Set([
  'String',
  'Unit',
  'Nothing',
  'Array',
  'Iterable',
  'Collection',
  'List',
  'Set',
  'Map',
  'MutableIterable',
  'MutableCollection',
  'MutableList',
  'MutableSet',
  'MutableMap',
  ...primitiveTypes,
  ...primitiveTypes.map((type) => type + 'Array'),
]);

function acceptsTrailingLambda(rawType: string): boolean {
  // Inspect the outer type. For example, an Array of callbacks is still an
  // Array. An unclassified name may accept a lambda through a type alias or
  // SAM conversion. Kotlin also accepts a function value at a parameter of type Any.
  const outerType = rawType.split('<', 1)[0].trim().replace(/\?$/u, '').trim();
  return !nonCallableValueTypes.has(outerType.replace(/^kotlin\.(?:collections\.)?/u, ''));
}

function variadicParameter(
  params: readonly Readonly<ParameterInfo>[],
  index: number,
): NonNullable<SymbolDefinition['variadicParameter']> {
  const parameter = { index, name: canonicalName(params[index].name) };
  const requiredAfter = params.slice(index + 1).filter((part) => !part.isOptional);
  const last = requiredAfter.at(-1);
  if (!last) return parameter;
  const trailingLambdaName =
    last === params.at(-1) && acceptsTrailingLambda(last.rawType ?? '')
      ? canonicalName(last.name)
      : undefined;
  return {
    ...parameter,
    requiredAfter: requiredAfter.map((part) => canonicalName(part.name)),
    trailingLambdaName,
  };
}

export function computeKotlinArityMetadata(fnNode: SyntaxNode): KotlinArityMetadata {
  const params = kotlinMethodConfig.extractParameters?.(fnNode) ?? [];
  const variadicIndex = params.findIndex((param) => param.isVariadic);
  const hasVararg = variadicIndex >= 0;
  let parameterTypes = declarationParameterTypes(params);
  if (hasVararg) parameterTypes = [...parameterTypes, 'vararg'];

  const required = params.filter((p) => !p.isOptional && !p.isVariadic).length;
  // Keep each position: an opaque callback must not erase a nullable nominal sibling.
  const declaredParameterTypes =
    !hasVararg &&
    params.some((p) => p.rawType?.endsWith('?') && kotlinNominalType(p.rawType) !== null) &&
    params.every((p) => p.rawType)
      ? params.map((p) => p.rawType!)
      : undefined;
  return {
    declaredParameterTypes,
    parameterNames:
      params.length && params.every((part) => part.name)
        ? params.map((part) => canonicalName(part.name))
        : undefined,
    ...(hasVararg ? { variadicParameter: variadicParameter(params, variadicIndex) } : {}),
    parameterCount: hasVararg ? undefined : params.length,
    requiredParameterCount: required,
    parameterTypes: parameterTypes.length > 0 ? parameterTypes : undefined,
  };
}
