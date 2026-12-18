import type { ParameterTypeClass, SymbolDefinition } from 'gitnexus-shared';
import { isClosedPredefined } from './conversion-rank.js';
import { hasBuiltinParameterIdentity } from './native-integers.js';
import { csharpArraySuffix } from './heritage-type-shape.js';
import { arrayConversion } from './array-conversions.js';
import { utf8StringLiteral } from './constructor-collections.js';

/** C# expands only a single-dimensional, zero-based outer array. Nullable
 * reference annotations on array ranks do not change the element type. */
export function paramsArrayElement(type: string): string | undefined {
  const array = csharpArraySuffix(type);
  return array?.ranks[0] === '[]' ? array.element + array.ranks.slice(1).join('') : undefined;
}

export interface FrameworkSpan {
  element: string;
  readOnly: boolean;
}

/** Positional scalars use the expanded element. Arrays, spans and the
 * default value can instead supply the single declared collection. */
export function normalSpanArgument(
  type: string,
  target: FrameworkSpan,
  lookup: (type: string) => FrameworkSpan | undefined,
): boolean {
  if (type === 'default' || type === 'null') return true;
  if (type === utf8StringLiteral) return target.readOnly && target.element === 'byte';
  const array = csharpArraySuffix(type);
  if (array)
    return array.ranks.length === 1 && array.ranks[0] === '[]' && array.element === target.element;
  const actual = lookup(type);
  return actual?.element === target.element && (target.readOnly || !actual.readOnly);
}

function builtinSignature(def: SymbolDefinition, arity: number): string | undefined {
  const params = def.declaredParameterTypes ?? def.parameterTypes;
  if (params?.length !== arity) return undefined;
  const known = params.every((type, i) => {
    const target = type.replace(/\?$/u, '');
    return (
      (target === 'object' || isClosedPredefined(target)) &&
      hasBuiltinParameterIdentity(target, def.parameterTypeClasses?.[i])
    );
  });
  return known ? params.join(',') : undefined;
}

function elementShape(shape: ParameterTypeClass): ParameterTypeClass {
  const element = paramsArrayElement(shape.base);
  return element ? { ...shape, base: element } : shape;
}

function formalView(
  def: SymbolDefinition,
  args: readonly string[],
  expanded: Set<SymbolDefinition>,
): SymbolDefinition {
  const params = def.declaredParameterTypes ?? def.parameterTypes;
  if (params?.at(-1) !== 'params') return def;
  const index = params.length - 2;
  const array = params[index];
  const element = array && paramsArrayElement(array);
  if (!element || args.length < index) return def;
  const last = args[index];
  const conversion = last && arrayConversion(last, array);
  if (
    args.length === index + 1 &&
    (!last || last === 'null' || conversion === 'yes' || conversion === 'unknown')
  ) {
    const types = [...params.slice(0, index), array.replace(/\?$/u, '')];
    return {
      ...def,
      declaredParameterTypes: types,
      parameterTypes: types,
    };
  }
  const tail = args.slice(index);
  const types = [...params.slice(0, index), ...tail.map(() => element)];
  const shapes = def.parameterTypeClasses?.slice(0, index);
  const shape = def.parameterTypeClasses?.[index];
  if (shapes && shape) shapes.push(...tail.map(() => elementShape(shape)));
  const view = {
    ...def,
    declaredParameterTypes: types,
    parameterTypes: types,
    parameterTypeClasses: shapes,
  };
  expanded.add(view);
  return view;
}

/** Expand only the variadic tail. When effective built-in formal types are
 * identical, the ordinary form is better than an expanded form. */
export function csharpVariadicOverloads(
  candidates: readonly SymbolDefinition[],
  args: readonly string[],
): readonly SymbolDefinition[] {
  if (!candidates.some((def) => def.parameterTypes?.at(-1) === 'params')) return candidates;
  const expanded = new Set<SymbolDefinition>();
  const views = candidates.map((def) => formalView(def, args, expanded));
  const ordinary = new Set(
    views.filter((def) => !expanded.has(def)).map((def) => builtinSignature(def, args.length)),
  );
  ordinary.delete(undefined);
  return views.filter(
    (def) => !expanded.has(def) || !ordinary.has(builtinSignature(def, args.length)),
  );
}
