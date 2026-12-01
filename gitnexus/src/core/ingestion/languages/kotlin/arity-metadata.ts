import type { SymbolDefinition } from 'gitnexus-shared';
import type { ParameterInfo } from '../../method-types.js';
import { canonicalName } from './identifiers.js';
import { kotlinNominalType } from './nullable-heritage.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { kotlinMethodConfig } from '../../method-extractors/configs/jvm.js';
import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';

export interface KotlinArityMetadata {
  readonly nominalTailType?: string;
  readonly variadicParameter?: NonNullable<SymbolDefinition['variadicParameter']>;
  readonly parameterNames?: readonly string[];
  readonly parameterCount: number | undefined;
  readonly requiredParameterCount: number | undefined;
  readonly parameterTypes: readonly string[] | undefined;
  readonly declaredParameterTypes?: readonly string[];
}

/** Preserve only the outer type. A function inside a generic argument does
 * not make its container callable. Nullable and grouped types keep the same shape. */
export function kotlinLambdaType(parent: SyntaxNode | undefined): string | true | undefined {
  let type = parent;
  while (type) {
    if (type.type === 'function_type') return true;
    if (type.type === 'user_type') {
      return type.namedChildren
        .filter((child) => child.type === 'type_identifier')
        .map((child) => canonicalName(child.text))
        .join('.');
    }
    type = type.namedChildren.find((child) =>
      ['function_type', 'nullable_type', 'parenthesized_type', 'user_type'].includes(child.type),
    );
  }
  return undefined;
}

function variadicFacts(params: readonly Readonly<ParameterInfo>[], index: number, fn: SyntaxNode) {
  const parameter = { index, name: canonicalName(params[index].name) };
  const requiredAfter = params.slice(index + 1).filter((part) => !part.isOptional);
  const last = requiredAfter.at(-1);
  if (!last) return { variadicParameter: parameter };
  const parameters = fn.namedChildren.find((node) => node.type === 'function_value_parameters');
  const type =
    last === params.at(-1)
      ? kotlinLambdaType(
          parameters?.namedChildren.filter((node) => node.type === 'parameter').at(-1),
        )
      : undefined;
  return {
    nominalTailType: typeof type === 'string' ? type : undefined,
    variadicParameter: {
      ...parameter,
      requiredAfter: requiredAfter.map((part) => canonicalName(part.name)),
      trailingLambdaName: type === true ? canonicalName(last.name) : undefined,
    },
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
    ...(hasVararg ? variadicFacts(params, variadicIndex, fnNode) : {}),
    parameterCount: hasVararg ? undefined : params.length,
    requiredParameterCount: required,
    parameterTypes: parameterTypes.length > 0 ? parameterTypes : undefined,
  };
}
