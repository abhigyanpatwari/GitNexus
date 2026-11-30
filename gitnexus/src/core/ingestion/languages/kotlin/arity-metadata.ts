import { canonicalName } from './identifiers.js';
import { kotlinNominalType } from './nullable-heritage.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { kotlinMethodConfig } from '../../method-extractors/configs/jvm.js';
import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';

export interface KotlinArityMetadata {
  readonly variadicParameter?: { readonly index: number; readonly name: string };
  readonly parameterCount: number | undefined;
  readonly requiredParameterCount: number | undefined;
  readonly parameterTypes: readonly string[] | undefined;
  readonly declaredParameterTypes?: readonly string[];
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
    ...(hasVararg
      ? {
          variadicParameter: {
            index: variadicIndex,
            name: canonicalName(params[variadicIndex].name),
          },
        }
      : {}),
    parameterCount: hasVararg ? undefined : params.length,
    requiredParameterCount: required,
    parameterTypes: parameterTypes.length > 0 ? parameterTypes : undefined,
  };
}
