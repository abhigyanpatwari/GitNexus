/**
 * Extract C# arity metadata from a method-like tree-sitter node —
 * `method_declaration`, `constructor_declaration`, `destructor_declaration`,
 * `operator_declaration`, `conversion_operator_declaration`, or
 * `local_function_statement`.
 *
 * Reuses `csharpMethodConfig.extractParameters` so scope-extracted defs
 * carry the same arity semantics as the legacy parse-worker path:
 *   - `params` variadic collapses `parameterCount` to `undefined`,
 *     which `csharpArityCompatibility` then treats as "max unknown" —
 *     the candidate stays eligible at `argCount >= required`.
 *   - A defaulted parameter (`= expr`) is excluded from `requiredParameterCount`.
 *   - `parameterTypes` collects declared type names (with `ref`/`out`/
 *     `in` prefix) for overload narrowing; a literal `'params'` marker
 *     is appended for variadic methods so `csharpArityCompatibility`
 *     can detect them without re-reading the AST.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { csharpMethodConfig } from '../../method-extractors/configs/csharp.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';

import { csharpParameterMode } from './nullable-heritage.js';
import { csharpScalarType, renderCsharpHeritageType } from './heritage-type-shape.js';

interface CsharpArityMetadata {
  readonly parameterNames?: readonly string[];
  readonly declaredParameterTypes?: readonly string[];
  readonly parameterCount: number | undefined;
  readonly requiredParameterCount: number | undefined;
  readonly parameterTypes: readonly string[] | undefined;
}

function declaredParameterSpelling(
  type: string,
  rawType: string | null | undefined,
): string | undefined {
  if (!rawType) return undefined;
  const outputShape = type.startsWith('out ') && (rawType.includes('[') || rawType.includes('('));
  if (!outputShape && !/[<.?:]/u.test(rawType)) return undefined;
  const written = withoutTypeComments(rawType);
  const prefix = csharpParameterMode.exec(written)?.[0] ?? '';
  const raw = written.slice(prefix.length);
  const scalar = csharpScalarType(raw);
  let spelling: string | undefined;
  if (scalar) spelling = scalar.name + (scalar.nullable ? '?' : '');
  else spelling = renderCsharpHeritageType(raw);
  if (!spelling) return undefined;
  const mode = prefix || csharpParameterMode.exec(type)?.[0] || '';
  return mode + spelling;
}

export function computeCsharpArityMetadata(fnNode: SyntaxNode): CsharpArityMetadata {
  const params = csharpMethodConfig.extractParameters?.(fnNode) ?? [];

  const hasVariadic = params.some((param) => param.isVariadic);
  let types = declarationParameterTypes(params);
  // The call matcher erases qualifications, generic arguments and nullability.
  // Keep the declared spelling and passing mode for inherited signatures.
  let declaredParameterTypes: string[] | undefined;
  const isMethod = fnNode.type === 'method_declaration';
  let typeIndex = 0;
  for (const p of params) {
    if (p.type === null) continue;
    const spelling = isMethod && declaredParameterSpelling(p.type, p.rawType);
    if (spelling && spelling !== p.type) {
      declaredParameterTypes ??= [...types];
      declaredParameterTypes[typeIndex] = spelling;
    }
    typeIndex++;
  }
  if (hasVariadic) {
    types = [...types, 'params'];
    declaredParameterTypes?.push('params');
  }

  // `params int[] args` declares one formal param but accepts any arg
  // count ≥ required — mirror Python's treatment of `*args` and leave
  // `parameterCount` undefined so the registry treats max as unknown.
  const parameterCount = hasVariadic ? undefined : params.length;
  const requiredParameterCount = hasVariadic
    ? undefined
    : params.filter((param) => !param.isOptional).length;

  return {
    ...((isMethod || fnNode.type === 'local_function_statement') &&
      params.length > 0 && { parameterNames: params.map((p) => p.name) }),
    ...(declaredParameterTypes && { declaredParameterTypes }),
    parameterCount,
    requiredParameterCount,
    parameterTypes: types.length > 0 ? types : undefined,
  };
}
