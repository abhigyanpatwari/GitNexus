import type { ParameterTypeClass, SymbolDefinition } from 'gitnexus-shared';
import { isClosedPredefined } from './conversion-rank.js';
import { hasBuiltinParameterIdentity } from './native-integers.js';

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
  return shape.base.endsWith('[]') ? { ...shape, base: shape.base.slice(0, -2) } : shape;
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
  if (!array?.endsWith('[]') || args.length < index) return def;
  const last = args[index];
  if (
    args.length === index + 1 &&
    (!last || last === 'null' || last.replace(/\?$/u, '').endsWith(']'))
  ) {
    return {
      ...def,
      declaredParameterTypes: params.slice(0, -1),
      parameterTypes: params.slice(0, -1),
    };
  }
  const tail = args.slice(index);
  const types = [...params.slice(0, index), ...tail.map(() => array.slice(0, -2))];
  const shapes = def.parameterTypeClasses?.slice(0, index);
  const element = def.parameterTypeClasses?.[index];
  if (shapes && element) shapes.push(...tail.map(() => elementShape(element)));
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
