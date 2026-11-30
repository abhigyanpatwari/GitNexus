import type { SymbolDefinition } from 'gitnexus-shared';
import type { ParameterInfo } from '../../method-types.js';
import { canonicalName } from './identifiers.js';
import { kotlinNominalType } from './nullable-heritage.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { kotlinMethodConfig } from '../../method-extractors/configs/jvm.js';
import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';

export interface KotlinArityMetadata {
  readonly variadicParameter?: NonNullable<SymbolDefinition['variadicParameter']>;
  readonly parameterCount: number | undefined;
  readonly requiredParameterCount: number | undefined;
  readonly parameterTypes: readonly string[] | undefined;
  readonly declaredParameterTypes?: readonly string[];
}

// A named type may be a function type alias or a SAM interface. Only rule out
// a trailing lambda for final built-in value types that cannot accept one.
const nonCallableValueType =
  /^(?:kotlin\.)?(?:String|Char|Boolean|U?(?:Byte|Short|Int|Long)|Float|Double|Unit|Nothing)\??$/u;

function variadicParameter(
  params: readonly Readonly<ParameterInfo>[],
  index: number,
): NonNullable<SymbolDefinition['variadicParameter']> {
  const parameter = { index, name: canonicalName(params[index].name) };
  const requiredAfter = params.slice(index + 1).filter((part) => !part.isOptional);
  const last = requiredAfter.at(-1);
  if (!last) return parameter;
  const trailingLambdaName =
    last === params.at(-1) && !nonCallableValueType.test(last.rawType ?? '')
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
    ...(hasVararg ? { variadicParameter: variadicParameter(params, variadicIndex) } : {}),
    parameterCount: hasVararg ? undefined : params.length,
    requiredParameterCount: required,
    parameterTypes: parameterTypes.length > 0 ? parameterTypes : undefined,
  };
}
