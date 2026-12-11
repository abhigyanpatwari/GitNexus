/**
 * Extract Swift arity metadata from a function-like tree-sitter node —
 * `function_declaration`, `protocol_function_declaration`, or
 * `init_declaration`.
 *
 * Reuses `swiftMethodConfig.extractParameters` so scope-extracted defs
 * carry the same arity semantics as the legacy parse-worker path:
 *   - Variadic params (`xs: Int...`) collapse `parameterCount` to
 *     `undefined`, which `swiftArityCompatibility` treats as "max
 *     unknown" — the candidate stays eligible at `argCount >= required`.
 *   - Defaulted params (`= expr`) contribute to `optionalCount`;
 *     `requiredParameterCount = total − optionalCount`.
 *   - `parameterTypes` retains one slot per parameter, with an empty string
 *     for an unknown type so signature comparisons cannot compress it away; a
 *     literal `'variadic'` marker is appended for variadic methods so
 *     `swiftArityCompatibility` can detect them without re-reading AST.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';

interface SwiftArityMetadata {
  readonly parameterCount: number | undefined;
  readonly requiredParameterCount: number | undefined;
  readonly parameterTypes: readonly string[] | undefined;
  readonly parameterLabels: readonly string[] | undefined;
}

function extractSwiftParameterLabels(fnNode: SyntaxNode): readonly string[] | undefined {
  const labels: string[] = [];
  for (let i = 0; i < fnNode.namedChildCount; i++) {
    const child = fnNode.namedChild(i);
    if (child === null || child.type !== 'parameter') continue;
    let externalLabel: string | undefined;
    for (let j = 0; j < child.namedChildCount; j++) {
      const part = child.namedChild(j);
      if (part?.type === 'simple_identifier') {
        externalLabel = part.text;
        break;
      }
    }
    if (externalLabel === undefined) return undefined;
    labels.push(externalLabel);
  }
  return labels.length > 0 ? labels : undefined;
}

export function computeSwiftArityMetadata(fnNode: SyntaxNode): SwiftArityMetadata {
  const params = swiftMethodConfig.extractParameters?.(fnNode) ?? [];

  let hasVariadic = false;
  let optionalCount = 0;
  const sharedTypes = declarationParameterTypes(params);
  // Scope signatures keep unknown positional slots; graph metadata omits them.
  let types =
    sharedTypes.length === params.length
      ? sharedTypes
      : params.map((parameter) => parameter.type ?? '');
  for (const p of params) {
    if (p.isVariadic) hasVariadic = true;
    else if (p.isOptional) optionalCount++;
  }
  if (hasVariadic) types = [...types, 'variadic'];

  const total = params.length;
  const parameterCount = hasVariadic ? undefined : total;
  const requiredParameterCount = hasVariadic ? undefined : total - optionalCount;
  const parameterLabels = extractSwiftParameterLabels(fnNode);

  return {
    parameterCount,
    requiredParameterCount,
    parameterTypes: types.length > 0 ? types : undefined,
    parameterLabels:
      parameterLabels !== undefined && parameterLabels.length === total
        ? parameterLabels
        : undefined,
  };
}
