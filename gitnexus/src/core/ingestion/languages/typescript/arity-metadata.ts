/**
 * Extract TypeScript arity metadata from a method-like tree-sitter node —
 * `method_definition`, `method_signature`, `abstract_method_signature`,
 * `function_declaration`, `generator_function_declaration`, or
 * `function_signature` (overload signature).
 *
 * Reuses `typescriptMethodConfig.extractParameters` so scope-extracted defs
 * carry the same arity semantics as the legacy parse-worker path:
 *   - Rest parameters (`...args: T[]`) collapse `parameterCount` to
 *     `undefined`, which `typescriptArityCompatibility` treats as
 *     "max unknown" — the candidate stays eligible at
 *     `argCount >= required` (mirrors Python `*args` / C# `params`).
 *   - Optional (`p?: T`) and trailing defaulted (`p: T = …`) parameters
 *     contribute to `optionalCount`. Defaults preceding a required slot
 *     can receive undefined but still count toward the minimum.
 *     `requiredParameterCount = total − optionalCount`.
 *   - `parameterTypes` collects declared type-annotation text for
 *     overload narrowing; TypeScript supports function overloading
 *     (`function f(x: string); function f(x: number); function f(x) {}`),
 *     so populated types let the registry disambiguate same-arity
 *     siblings by declared types.
 *   - A literal `'params'` marker is appended for variadic methods so
 *     `typescriptArityCompatibility` can detect rest params without
 *     re-reading the AST.
 *
 * ## Generics stripping
 *
 * TypeScript parameter types frequently contain generic instantiations
 * (`User<string>`, `Array<User>`, `Promise<User[]>`). For overload
 * narrowing by declared type, we want the "head" name — `User`,
 * `Array`, `Promise` — so `arity-metadata` applies a light strip to
 * each `parameterTypes[i]`:
 *
 *   - `Foo<Bar>`          → `Foo`
 *   - `Foo<Bar, Baz>`     → `Foo`
 *   - `Foo[]`             → `Foo`
 *   - `Foo<Bar>[]`        → `Foo`
 *   - `Foo<Bar<Baz>>`     → `Foo`   (greedy — strip the outermost once)
 *   - plain `Foo`         → `Foo`
 *
 * We do NOT strip unions / intersections at this layer — those stay
 * intact because the registry's overload narrowing is a string
 * equality check; union types shouldn't match anything and we prefer
 * "unknown" to "accidental match". `undefined` / `null` in unions
 * (TS strict mode) is handled by `interpret.ts`'s `stripNullableUnion`
 * when the name would be consumed as a receiver type — that path is
 * separate from this arity-metadata path.
 *
 * Generic type parameters on the function itself (`function f<T>(x: T)`)
 * do NOT enter here — the method extractor reads the `parameters`
 * field only, which contains value parameters, not type parameters.
 */

import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ParameterInfo } from '../../method-types.js';
import { typescriptMethodConfig } from '../../method-extractors/configs/typescript-javascript.js';
import { declarationParameterTypes } from '../../method-extractors/declaration-facts.js';
import { callableFieldSignature, enclosingCallableField } from './callable-fields.js';
import { isWrittenTuple, tupleElements, writtenArrayElement } from './tuple-elements.js';

interface TsArityMetadata {
  readonly parameterCount: number | undefined;
  readonly requiredParameterCount: number | undefined;
  readonly parameterTypes: readonly string[] | undefined;
  readonly declaredParameterTypes?: readonly string[];
}

function overloadParameterType(parameter: ParameterInfo): string {
  if (parameter.rawType != null) return parameter.rawType;
  if (parameter.type) return parameter.type;
  // An unannotated identifier is implicit any. A binding pattern constrains the
  // argument's shape, and a rest parameter represents a sequence of arguments.
  if (parameter.isVariadic || parameter.name.startsWith('{') || parameter.name.startsWith('['))
    return '';
  return 'any';
}

export function computeTsArityMetadata(
  fnNode: SyntaxNode,
  isOverloadSignature = false,
): TsArityMetadata {
  const field = enclosingCallableField(fnNode);
  const signature = field ? callableFieldSignature(field, fnNode) : fnNode;
  if (!signature) {
    return {
      parameterCount: undefined,
      requiredParameterCount: undefined,
      parameterTypes: undefined,
    };
  }
  if (field && signature.childForFieldName('parameter')) {
    return { parameterCount: 1, requiredParameterCount: 1, parameterTypes: undefined };
  }
  const params = typescriptMethodConfig.extractParameters?.(signature) ?? [];
  const { hasRest, optionalCount, requiredPrefix, types, needsWrittenTypes } = parameterMetadata(
    params,
    isOverloadSignature,
    signature.type === 'method_definition',
  );
  const markedTypes = hasRest ? [...types, 'params'] : types;

  // Check the required prefix separately from the slots in a tuple rest.
  // Keep the unbounded maximum and the existing graph identity.
  const rest = hasRest ? params.at(-1)?.rawType : undefined;
  const checkedRest =
    hasRest &&
    (isOverloadSignature ||
      isWrittenTuple(rest) ||
      (!!rest && signature.type === 'method_definition'));
  const minimum = hasRest ? undefined : params.length - optionalCount;
  const prefix = checkedRest && rest ? restPrefix(params, requiredPrefix, rest) : requiredPrefix;

  // Only emit parameterTypes when at least one param carries a non-
  // empty type name. An array of all empty strings adds noise to the
  // registry without aiding narrowing — callers treat absence as
  // "types unknown".
  const hasAnyType = types.some((t) => t !== '' && t !== 'params');
  const parameterTypes = hasAnyType || hasRest ? markedTypes : undefined;

  return {
    parameterCount: hasRest ? undefined : params.length,
    requiredParameterCount: field || checkedRest ? prefix : minimum,
    parameterTypes,
    ...(needsWrittenTypes || checkedRest
      ? { declaredParameterTypes: params.map(overloadParameterType) }
      : {}),
  };
}

// The registry checks arity before aliases can be resolved. A written void
// can be omitted only if no required position follows it in the rest tuple.
// Keep the declared types for the full argument check (including type aliases).
function restPrefix(params: readonly ParameterInfo[], count: number, rest: string) {
  if (!count || params[count - 1].rawType !== 'void') return count;
  if (!writtenArrayElement(rest)) {
    const slots = tupleElements(rest, true);
    if (
      !slots?.every(
        (slot) =>
          slot.endsWith('?') ||
          slot === 'void' ||
          (slot.startsWith('...') && writtenArrayElement(slot.slice(3)) !== undefined),
      )
    )
      return count;
  }
  while (count && params[count - 1].rawType === 'void') count--;
  return count;
}

/** Collect parameter counts and normalized types together so overload
 * narrowing and field bounds agree on the same parameter positions. */
function parameterMetadata(
  params: readonly ParameterInfo[],
  isOverloadSignature: boolean,
  method: boolean,
) {
  let hasRest = false;
  let optionalCount = 0;
  let requiredPrefix = 0;
  let needsWrittenTypes = false;
  const sharedTypes = declarationParameterTypes(params);
  let normalized: string[] | undefined;
  let index = 0;
  for (const p of params) {
    if (p.isVariadic) hasRest = true;
    else if (p.isOptional) optionalCount++;
    else requiredPrefix = index + 1;
    const t = stripGenericsAndArraySuffix(p.type ?? '');
    // The receiver-oriented projection can erase a void arm or the
    // undefined accepted by a default before a later required argument.
    // A single class method can implement an overloaded interface. Keep
    // its written annotation when lookup erases a generic or array suffix.
    if ((isOverloadSignature || (method && p.rawType)) && overloadParameterType(p) !== t)
      needsWrittenTypes = true;
    if ((!p.rawType && p.type) || p.rawType?.includes('void') || p.rawType?.includes('undefined'))
      needsWrittenTypes = true;
    // A missing annotation is a wildcard for overload selection. Keep this
    // projection separate even when the graph preserves the same empty slot.
    if (t === '' || t !== sharedTypes[index]) {
      normalized ??= sharedTypes.slice();
      normalized[index] = t;
    }
    index++;
  }
  const types = normalized ?? sharedTypes;
  return { hasRest, optionalCount, requiredPrefix, types, needsWrittenTypes };
}

/**
 * Light generic + array-suffix strip used only for registry overload
 * narrowing. See file-level JSDoc for the exact transformation table.
 *
 * Handles nesting greedily at the outermost level:
 *   `Foo<Bar<Baz>>[]` — strip `[]` → `Foo<Bar<Baz>>`, then strip
 *   outermost `<>` → `Foo`.
 */
function stripGenericsAndArraySuffix(raw: string): string {
  let t = raw.trim();
  // Repeatedly peel trailing `[]` pairs, then peel the outermost `<…>`
  // block once. We don't loop the `<>` peel since nesting is rare and
  // the head name is already reached after one peel.
  while (t.endsWith('[]')) t = t.slice(0, -2).trim();
  const lt = t.indexOf('<');
  if (lt > 0 && t.endsWith('>')) {
    t = t.slice(0, lt).trim();
  }
  return t;
}
