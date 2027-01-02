/**
 * C++ conversion-rank scoring for overload resolution (#1578, #1637).
 *
 * Operates on normalized type strings (output of `normalizeCppParamType`
 * in `arity-metadata.ts`) plus optional shape sidecars from #1630.
 * Normalization intentionally collapses cv/ref/pointer spelling for stable
 * graph IDs, so pointer/nullptr rules must consult `ParameterTypeClass`.
 *
 * Post-normalization ranking:
 *   - rank 0: exact (same normalized type, matching shape & qualifiers)
 *   - rank (0, 1): qualification adjustment (+0.25 per added const/volatile)
 *   - rank 1: integral promotion (char -> int, bool -> int)
 *   - rank 2 (+cv): standard conversion (arithmetic, nullptr -> T*, T* -> bool,
 *             T* -> void*)
 *   - NaN: applicability depends on unresolved type information
 *   - rank 4: user-defined conversion (one-step, conservative)
 *   - rank 5: ellipsis conversion (worst viable)
 *   - Infinity: mismatch (cv loss, string -> int, user types, unsupported shapes)
 *
 * This function is intentionally C++-specific. Other languages may define
 * their own `ConversionRankFn` in the future.
 */

import type { ParameterTypeClass } from 'gitnexus-shared';
import type { ConversionRankFn } from '../../scope-resolution/passes/overload-narrowing.js';
import { normalizeCppParamType } from './arity-metadata.js';
import {
  cppNestedConversionType,
  hasIndexedCppNestedClass,
  sameCppConversionClass,
  takesEveryCppInstance,
  withoutCppClassAlias,
} from './member-lookup.js';
import {
  arrayReferenceBindingRank,
  compareCppConversions,
  cppStandardConversionRank,
  isArithmeticType,
  isOpenStandardConversion,
  isSameConversionType,
  standardStringViewRank,
  withoutEnumKind,
} from './standard-conversions.js';
import {
  cppUserDefinedConversionOrder,
  cppUserDefinedConversionRank,
  hasUniqueCppConversionClass,
  isAmbiguousCppConversionClass,
  isInvalidCppConversion,
  isOpenUserDefinedConversion,
  mayHaveOtherCppConversion,
} from './user-defined-conversions.js';
import { cppTemplateTokens } from './template-parameters.js';
import { isCppTemplateParameterName } from './workspace-types.js';

export const CPP_BRACED_INIT_TYPE_PREFIX = 'braced-init:';
export const CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES = [CPP_BRACED_INIT_TYPE_PREFIX] as const;

const BRACED_INIT_CONTAINER_TYPES = new Set([
  'array',
  'deque',
  'list',
  'set',
  'std::array',
  'std::deque',
  'std::list',
  'std::set',
  'std::unordered_set',
  'std::vector',
  'unordered_set',
  'vector',
]);

interface BracedInitArgType {
  elementType: string;
  elementCount?: number;
}

/**
 * Return the conversion rank from `argType` to `paramType`.
 *
 * @returns 0 for exact match, (0, 1) for added cv-qualification, 1 for
 *          integral promotion, 2 (+cv) for standard conversion,
 *          4 for user-defined conversion, 5 for ellipsis, Infinity for mismatch.
 */
export const cppConversionRank: ConversionRankFn & {
  compare: typeof compareCppConversions;
  mayConvert: typeof mayConvertClass;
} = Object.assign(
  (argType: string, paramType: string, arg?: ParameterTypeClass, param?: ParameterTypeClass) => {
    const argument = arg && withoutCppClassAlias(arg);
    const parameter = param && withoutCppClassAlias(param);
    return rankConversion(
      argument === arg ? argType : argument.base,
      parameter === param ? paramType : parameter.base,
      argument,
      parameter,
    );
  },
  {
    compare: (left: number, right: number, ...shapes: (ParameterTypeClass | undefined)[]) =>
      compareConversions(
        left,
        right,
        ...shapes.map((shape) => shape && withoutCppClassAlias(shape)),
      ),
    rejects: (argument: ParameterTypeClass, parameter: ParameterTypeClass) =>
      knownMismatch(withoutCppClassAlias(argument), withoutCppClassAlias(parameter)),
    mayConvert: (argument: ParameterTypeClass, parameter: ParameterTypeClass) =>
      mayConvertClass(withoutCppClassAlias(argument), withoutCppClassAlias(parameter)),
  },
);

function knownConversionType(type: ParameterTypeClass): boolean {
  if (type.indirection === 'unknown') return false;
  return (
    isArithmeticType(type.typeIdentity ?? type.base) ||
    // The size constructor is explicit and numeric element specializations do not interconvert.
    (type.base === 'std::vector' && type.templateArguments?.every(isArithmeticType) === true) ||
    type.base === 'null' ||
    type.base === 'void' ||
    type.base.startsWith('enum:') ||
    type.pointeeKind === 'function' ||
    hasUniqueCppConversionClass(type.base) ||
    hasIndexedCppNestedClass(cppNestedConversionType(type.typeIdentity ?? type.base, type))
  );
}

function knownMismatch(argument: ParameterTypeClass, parameter: ParameterTypeClass): boolean {
  const arrayRank = arrayReferenceBindingRank(argument, parameter);
  if (arrayRank !== undefined) return arrayRank === Infinity;
  if (!knownConversionType(argument) || !knownConversionType(parameter)) return false;
  const rank = rankConversion(argument.base, parameter.base, argument, parameter);
  const fails = Number.isNaN(rank)
    ? isInvalidCppConversion(argument, parameter)
    : rank === Infinity;
  return fails && !mayHaveOtherCppConversion(argument.base, parameter.base, knownConversionType);
}

/** Ptr<Derived> can convert to Ptr<Base> through a template constructor, and a
 * class outside the index can have any constructor. */
function mayConvertClass(argument: ParameterTypeClass, parameter: ParameterTypeClass): boolean {
  return (
    !knownConversionType(argument) ||
    !knownConversionType(parameter) ||
    mayHaveOtherCppConversion(argument.base, parameter.base, knownConversionType)
  );
}

/** Rank 4 is a user-defined conversion; ranks from 5 up are the ellipsis. */
function isUserDefinedRank(rank: number): boolean {
  return rank >= 4 && rank < 5;
}

/** Box<T> takes every Box, but f(Box<Alias>) next to it can be the better overload. */
function takesEveryInstance(
  argument: ParameterTypeClass,
  param: ParameterTypeClass,
  other: ParameterTypeClass,
): boolean {
  return (
    !isAmbiguousCppConversionClass(param.base) &&
    !sameCppConversionClass(param.base, other.base) &&
    takesEveryCppInstance(param, argument)
  );
}

function isOpenConversion(
  rank: number,
  argument: ParameterTypeClass,
  param: ParameterTypeClass,
  other: ParameterTypeClass,
): boolean {
  if (rank < 4)
    return isOpenStandardConversion(argument, param) && !takesEveryInstance(argument, param, other);
  return isUserDefinedRank(rank) && isOpenUserDefinedConversion(argument, param, other);
}

/** Box<T> takes the type of the argument if T can be deduced. */
function deducesArguments({ templateArguments }: ParameterTypeClass): boolean {
  // The T in ext::T is a member of ext.
  const tokens = templateArguments?.flatMap((argument) => [...cppTemplateTokens(argument)]);
  return !!tokens?.some(([name, bindable]) => bindable && isCppTemplateParameterName(name));
}

/** The order of an open conversion relative to a proven one. Positive if it is worse.
 * The name A can stand for a class A and for n::A. An argument that is proven to be of
 * one overload's type cannot also have the type of the other one. That reasoning needs
 * two classes, because a single class can have an alias that names it twice. */
function openOrder(order: number, provenRank: number, open: ParameterTypeClass): number {
  if (order > 0) return 1;
  const isOther = order === 0 || isAmbiguousCppConversionClass(open.base);
  if (provenRank < 1 && isOther) return deducesArguments(open) ? 0 : 1;
  return Number.NaN;
}

/** A conversion that assumes the same class is either as good as it looks or not
 * viable at all. It loses against a better proven one, and against an identity,
 * because two overloads cannot both take the type of the argument. If f(Box<A>) and
 * f(Box<B>&) do so on a target where A is B, the call does not compile there. */
function compareConversions(
  leftRank: number,
  rightRank: number,
  argument?: ParameterTypeClass,
  left?: ParameterTypeClass,
  right?: ParameterTypeClass,
): number {
  const order = conversionOrder(leftRank, rightRank, argument, left, right);
  if (!argument || !left || !right) return order;
  const openLeft = isOpenConversion(leftRank, argument, left, right);
  const openRight = isOpenConversion(rightRank, argument, right, left);
  if (openLeft && openRight) return isSameConversionType(left, right) ? order : Number.NaN;
  if (openLeft) return openOrder(order, rightRank, left);
  if (openRight) return 0 - openOrder(0 - order, leftRank, right);
  return order;
}

/** Even an ambiguous or deleted user-defined sequence ranks below a standard conversion. */
function conversionOrder(
  leftRank: number,
  rightRank: number,
  argument?: ParameterTypeClass,
  left?: ParameterTypeClass,
  right?: ParameterTypeClass,
): number {
  const unresolvedUserConversion = (rank: number, param?: ParameterTypeClass) =>
    Number.isNaN(rank) &&
    argument &&
    param &&
    Number.isNaN(cppUserDefinedConversionRank(argument.base, param.base, argument, param));
  if (rightRank < 4 && unresolvedUserConversion(leftRank, left)) return 1;
  if (leftRank < 4 && unresolvedUserConversion(rightRank, right)) return -1;
  if (argument && left && right && isUserDefinedRank(leftRank) && isUserDefinedRank(rightRank)) {
    const order = cppUserDefinedConversionOrder(argument, left, right);
    if (order !== undefined) return order;
  }
  // Equivalent specializations can have different spellings. Once the
  // conversion sequences tie, the other arguments must decide the call.
  return compareCppConversions(leftRank, rightRank, argument, left, right);
}

function rankConversion(
  argType: string,
  paramType: string,
  argTypeClass?: ParameterTypeClass,
  paramTypeClass?: ParameterTypeClass,
): number {
  const bracedInitType = parseBracedInitArgType(argType);
  if (bracedInitType !== undefined) {
    if (bracedInitType.elementType === 'unknown') return Infinity;
    if (bracedInitType.elementCount === 1) {
      const scalarRank = cppConversionRank(
        bracedInitType.elementType,
        paramType,
        undefined,
        paramTypeClass,
      );
      if (isFinite(scalarRank)) return scalarRank;
    }
    return bracedInitConversionRank(paramType, bracedInitType, paramTypeClass);
  }
  // The lexical binding may retain the namespace that the receiver name omitted.
  const from = qualifiedConversionName(argType, argTypeClass);
  // A caller's class T and the template parameter T can have the same spelling.
  // Even then an exact match requires a deducible forwarding reference.
  if (paramTypeClass?.forwardingReference) {
    return forwardingReferenceRank(from, paramTypeClass, argTypeClass);
  }
  const to = qualifiedConversionName(paramType, paramTypeClass);
  const standard = cppStandardConversionRank(from, to, argTypeClass, paramTypeClass);
  if (standard !== Infinity) return standard;
  return Math.min(
    standardStringViewRank(from, to, argTypeClass, paramTypeClass),
    cppUserDefinedConversionRank(
      templateName(from, argTypeClass),
      to,
      argTypeClass,
      paramTypeClass,
    ),
  );
}

/** The conversions of Box<int> are listed under Box. */
function templateName(type: string, shape?: ParameterTypeClass): string {
  return shape && type.startsWith(shape.base + '<') ? shape.base : type;
}

function forwardingReferenceRank(
  from: string,
  parameter: ParameterTypeClass,
  argument?: ParameterTypeClass,
): number {
  if (
    !parameter.singleArgumentDeduction ||
    !argument?.singleArgumentDeduction ||
    !argument.valueCategory
  )
    return Number.NaN;
  // Deduction binds the object directly, including pointers and class objects
  // declared outside this file. It does not need a conversion registration.
  if (argument.indirection === 'pointer' && argument.pointerDepth > 0) return 0;
  // A named T& or T&& is an lvalue expression. Its declaration retains the
  // reference, but deduction uses the expression's recorded category.
  if (!from || from === '?') return Number.NaN;
  switch (argument.indirection) {
    case 'value':
    case 'lvalue-ref':
    case 'rvalue-ref':
      return 0;
    default:
      return Number.NaN;
  }
}

function qualifiedConversionName(name: string, shape?: ParameterTypeClass): string {
  // Compare the enclosing specialization even when the string path lost it.
  // The terminal arguments can still contain slots to be deduced.
  if (shape?.base.includes('>::')) return shape.base;
  const written = withoutEnumKind(shape?.base ?? name);
  return written.endsWith('::' + name) ? written : name;
}

function parseBracedInitArgType(argType: string): BracedInitArgType | undefined {
  if (!argType.startsWith(CPP_BRACED_INIT_TYPE_PREFIX)) return undefined;
  const payload = argType.slice(CPP_BRACED_INIT_TYPE_PREFIX.length);
  if (payload === '') return undefined;
  const separator = payload.lastIndexOf(':');
  if (separator > 0) {
    const countText = payload.slice(separator + 1);
    if (/^\d+$/.test(countText)) {
      return {
        elementType: payload.slice(0, separator),
        elementCount: Number(countText),
      };
    }
  }
  return { elementType: payload };
}

function bracedInitConversionRank(
  paramType: string,
  argType: BracedInitArgType,
  paramTypeClass?: ParameterTypeClass,
): number {
  const targetBase = bracedInitTargetBase(paramType);
  if (targetBase === 'initializer_list' || targetBase === 'std::initializer_list') {
    return bracedInitValueTypeMatches(paramType, argType, paramTypeClass) ? 0 : Infinity;
  }
  if (BRACED_INIT_CONTAINER_TYPES.has(targetBase)) {
    return bracedInitValueTypeMatches(paramType, argType, paramTypeClass) ? 4 : Infinity;
  }
  return Infinity;
}

function bracedInitValueTypeMatches(
  paramType: string,
  argType: BracedInitArgType,
  paramTypeClass?: ParameterTypeClass,
): boolean {
  const valueType = bracedInitTargetValueType(paramType, paramTypeClass);
  if (valueType === undefined) return false;
  return isFinite(cppConversionRank(argType.elementType, valueType));
}

function bracedInitTargetValueType(
  paramType: string,
  paramTypeClass?: ParameterTypeClass,
): string | undefined {
  return firstTemplateArgument(paramType) ?? paramTypeClass?.templateArguments?.[0];
}

function firstTemplateArgument(rawType: string): string | undefined {
  const start = rawType.indexOf('<');
  if (start < 0) return undefined;

  let depth = 0;
  for (let i = start + 1; i < rawType.length; i++) {
    const ch = rawType[i];
    if (ch === '<') {
      depth++;
    } else if (ch === '>') {
      if (depth === 0) return bracedInitTargetBase(rawType.slice(start + 1, i));
      depth--;
    } else if (ch === ',' && depth === 0) {
      return bracedInitTargetBase(rawType.slice(start + 1, i));
    }
  }

  return undefined;
}

function bracedInitTargetBase(paramType: string): string {
  return normalizeCppParamType(paramType);
}
