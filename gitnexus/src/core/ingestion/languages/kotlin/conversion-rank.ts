/**
 * Kotlin conversion ranking for overload narrowing (#4349).
 *
 * Kotlin has no implicit numeric widening, so between two of its basic types
 * only identity applies, with one exception: an integer literal whose type
 * defaults to `Int` takes `Long` when that is the expected type. `Int`
 * arguments reach this function only from literals. A variable uses
 * `kotlin.Int` to preserve the distinction through the capture format.
 *   - 0: identity
 *   - 1: T to T?, or a nullable type to `Any?`
 *   - 2, 3: an `Int` literal to `Long` or `Long?`, behind even `Int?`
 *   - Infinity: disjoint basic types or a nullable value to a non-null type
 *   - undefined: anything else (class types, `Any`, `Number`, a literal to
 *     `Short` or `Byte`, which depends on its value)
 */

import type { ReferenceSite, SymbolDefinition } from 'gitnexus-shared';
import {
  candidatesByArity,
  type ConversionRankFn,
} from '../../scope-resolution/passes/overload-narrowing.js';
import { KOTLIN_LAMBDA } from './argument-types.js';

export const BASIC_TYPES: ReadonlySet<string> = new Set([
  'Byte',
  'Short',
  'Int',
  'Long',
  'Float',
  'Double',
  'Char',
  'Boolean',
  'String',
  'UByte',
  'UShort',
  'UInt',
  'ULong',
]);

function nullableRank(argument: string, paramType: string): number | undefined {
  if (!paramType.endsWith('?')) return Infinity;
  if (paramType === 'Any?') return 1;
  // Identity was checked first. Sharing null does not make two distinct
  // basic types substitutable, even when both parameters accept null.
  return BASIC_TYPES.has(argument.slice(0, -1)) && BASIC_TYPES.has(paramType.slice(0, -1))
    ? Infinity
    : undefined;
}

function rankKotlinConversion(argType: string, paramType: string): number | undefined {
  const argument = argType === 'kotlin.Int' ? 'Int' : argType;
  if (argument === paramType) return 0;
  if (argument.endsWith('?')) return nullableRank(argument, paramType);
  const parameter = paramType.replace(/\?$/, '');
  if (argument === parameter) return 1;
  // Only a literal can take another integer type from its expected type.
  if (argType === 'Int' && parameter === 'Long') return paramType === 'Long' ? 2 : 3;
  if (argType === 'Int' && (parameter === 'Short' || parameter === 'Byte')) return undefined;
  return BASIC_TYPES.has(argument) && BASIC_TYPES.has(parameter) ? Infinity : undefined;
}

// A simple Unit callback needs no inference about the lambda body. Only
// zero or one parameter (`it`) can be implicit.
function acceptsLambda(type: string, arg: string): boolean {
  const match = /^\(([\w,]*)\)->Unit$/.exec(type.replaceAll(/\s/g, ''));
  if (!match) return false;
  const arity = match[1] ? match[1].split(',').length : 0;
  return arg === KOTLIN_LAMBDA ? arity <= 1 : arg === KOTLIN_LAMBDA + arity;
}

export function isKotlinLambda(arg: string): boolean {
  return arg.startsWith(KOTLIN_LAMBDA);
}

/** A literal lambda has the same context for every overload expecting the
 * same function type. Only then can another slot decide between them. */
export function kotlinOverloadArguments(
  methods: readonly SymbolDefinition[],
  site: ReferenceSite,
): readonly string[] | undefined {
  const args = site.argumentTypes;
  // Named values are not positional evidence. The arity hook binds their
  // labels and verifies required parameters. A spread also ends the prefix
  // whose argument and parameter indexes are known to agree.
  if (methods[0]?.type === 'Function' && site.callForm === 'free') {
    if (site.namedArguments?.length) return;
    const spread = site.spreadArguments?.firstPositional;
    if (spread !== undefined) return args?.slice(0, spread);
  }
  if (!args?.some(isKotlinLambda)) return args;
  const choices = candidatesByArity(methods, site.arity);
  return args.map((arg, index) => {
    if (!isKotlinLambda(arg)) return arg;
    const expected = choices[0]?.parameterTypes?.[index];
    if (!expected || !acceptsLambda(expected, arg)) return '';
    return choices.every((def) => def.parameterTypes?.[index] === expected) ? expected : '';
  });
}

/** An unknown argument can rule out the apparent winner in another slot. */
export const kotlinConversionRank: ConversionRankFn = Object.assign(rankKotlinConversion, {
  ranksDeclaredParameterTypes: true,
  unknownArgumentsAreOpaque: true,
  // A sole member (including a generated setter) needs no overload choice.
  rankOverloadedReceiversOnly: true,
  // A final vararg repeats its element type for every remaining position.
  // The declaration's sentinel is never itself a parameter type.
  variadicOverloads(candidates: readonly SymbolDefinition[], args: readonly string[]) {
    if (!candidates.some((def) => def.variadicParameter)) return candidates;
    return candidates.map((def) => {
      const index = def.variadicParameter?.index;
      const types = def.parameterTypes;
      if (index === undefined || !types?.[index] || index + 1 !== def.parameterNames?.length)
        return def;
      if (args.length <= index + 1) return def;
      const parameterTypes = types.slice(0, index);
      while (parameterTypes.length < args.length) parameterTypes.push(types[index]);
      return { ...def, parameterTypes };
    });
  },
});
