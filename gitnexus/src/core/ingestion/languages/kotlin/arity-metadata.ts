import { kotlinNominalType } from './nullable-heritage.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { kotlinMethodConfig } from '../../method-extractors/configs/jvm.js';
import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';

export interface KotlinArityMetadata {
  readonly parameterCount: number | undefined;
  readonly requiredParameterCount: number | undefined;
  readonly parameterTypes: readonly string[] | undefined;
  readonly declaredParameterTypes?: readonly string[];
}

export function computeKotlinArityMetadata(fnNode: SyntaxNode): KotlinArityMetadata {
  const params = kotlinMethodConfig.extractParameters?.(fnNode) ?? [];
  let hasVararg = false;
  let parameterTypes = declarationParameterTypes(params);
  for (const param of params) {
    if (param.isVariadic) hasVararg = true;
  }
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
    parameterCount: hasVararg ? undefined : params.length,
    requiredParameterCount: required,
    parameterTypes: parameterTypes.length > 0 ? parameterTypes : undefined,
  };
}

/** Extension receivers participate in overload identity without adding an argument. */
export function kotlinExtensionIdSuffix(node: SyntaxNode, arity: number): string | undefined {
  const receiver = node.childForFieldName('receiver');
  if (!receiver || node.parent?.type !== 'source_file') return;
  const types = computeKotlinArityMetadata(node).parameterTypes;
  const owner = kotlinNominalType(receiver.text) ?? receiver.text.trim();
  return `#${arity}${types?.length ? '~' + types.join(',') : ''}~receiver:${owner}`;
}
