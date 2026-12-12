import type { ReferenceSite } from 'gitnexus-shared';
import { hasImplicitNumericConversion, isCsharpNumericType } from './conversion-rank.js';
import { integralCast } from './constructor-arguments.js';
import { csharpSystemKeyword } from './identifiers.js';
import {
  constructorOperand,
  standardConversion,
  type ConversionContext,
  type Match,
  type Operand,
} from './constructor-conversions.js';

type Conversion = NonNullable<NonNullable<ReferenceSite['argumentDetails']>[number]['conversion']>;
const unknown: Operand = { name: '', category: 'unknown' };

function castOperand(spelling: string, context: ConversionContext): Operand {
  const type = constructorOperand(spelling, context);
  const system = csharpSystemKeyword(spelling.replace(/^global::/u, ''));
  const native = spelling === 'nint' || spelling === 'nuint';
  const contextual = native ? spelling : system;
  if (contextual && type.identity === contextual && !context.isBuiltinType?.(spelling, contextual))
    return unknown;
  for (let element = type.element; element; element = element.element)
    if (element.category === 'ref-like') return unknown;
  if (type.category === 'literal' || type.identity) return type;
  if (type.category !== 'unknown') return unknown;
  const name = spelling.replace(/\?$/u, '');
  const identity = context.classParameterIdentity?.(name);
  return identity ? { name, identity, category: 'reference' } : type;
}

function impossibleCast(from: Operand, to: Operand, conditional: boolean): boolean {
  if (from.category === 'ref-like' && (conditional || to.name === 'object')) return true;
  // A sealed framework string cannot implement an interface declared in source.
  return from.identity === 'string' && to.parts?.[0]?.type === 'Interface';
}

function numericOrEnum(type: Operand): boolean {
  return (
    (type.identity === type.name && isCsharpNumericType(type.name)) ||
    type.parts?.[0]?.type === 'Enum'
  );
}

function conditionalValueCast(from: Operand, to: Operand): Match | undefined {
  if (!to.underlying) return to.category === 'reference' ? undefined : 'inapplicable';
  if (from.category !== 'value') return undefined;
  const source = from.underlying ?? from;
  const target = to.underlying;
  if (source.identity === target.identity) return 'applicable';
  // A predefined numeric or enumeration conversion also permits a nullable type test.
  return numericOrEnum(source) && numericOrEnum(target) ? 'applicable' : 'inapplicable';
}

/** An explicit cast may unwrap a nullable value and convert its underlying
 * type. A null value can throw at runtime without changing overload selection. */
function unwrapsNullableValue(from: Operand, to: Operand): boolean {
  const source = from.underlying;
  if (!source || to.category !== 'value') return false;
  const target = to.underlying ?? to;
  return (
    (source.identity !== undefined && source.identity === target.identity) ||
    (numericOrEnum(source) && numericOrEnum(target))
  );
}

/** A cast from a reference type is a downcast or an unboxing when the implicit reference or boxing
 * conversion runs the other way, from the cast's target to its source. */
const reversesImplicitConversion = (
  source: Operand,
  target: Operand,
  context: ConversionContext,
): boolean =>
  source.category === 'reference' && standardConversion(target, source, context) === 'applicable';

function explicitEnumCast(from: Operand, to: Operand, source?: Conversion): Match | undefined {
  const sourceType = from.underlying ?? from;
  const targetType = to.underlying ?? to;
  const sourceEnum = sourceType.parts?.[0]?.type === 'Enum';
  const targetEnum = targetType.parts?.[0]?.type === 'Enum';
  if (!(sourceEnum || targetEnum) || !numericOrEnum(sourceType) || !numericOrEnum(targetType))
    return undefined;
  if (source?.sourceVariable) return 'applicable';
  // A named enum constant need not carry its value when every value of
  // the underlying type fits. Narrowing can fail in a checked constant.
  const underlying = sourceEnum && sourceType.parts?.[0]?.declaredType;
  if (
    underlying &&
    !targetEnum &&
    (underlying === targetType.name || hasImplicitNumericConversion(underlying, targetType.name))
  )
    return 'applicable';
  const integer = source?.sourceInteger;
  if (integer === undefined) return 'unknown';
  const target = targetEnum ? targetType.parts?.[0]?.declaredType : targetType.name;
  if (!target) return 'unknown';
  const result = integralCast(
    target,
    { type: sourceType.name, constantValue: integer },
    source?.sourceUnchecked === true,
  );
  return result.type ? 'applicable' : 'unknown';
}

function castMatch(
  from: Operand,
  to: Operand,
  conditional: boolean,
  context: ConversionContext,
  source?: Conversion,
): Match {
  if (from.category === 'unknown' || to.category === 'unknown') return 'unknown';
  if (to.underlying?.category === 'ref-like') return 'inapplicable';
  if (from.name === 'default') return conditional ? 'inapplicable' : 'applicable';
  const conditionalMatch = conditional && conditionalValueCast(from, to);
  if (conditionalMatch) return conditionalMatch;
  if (standardConversion(from, to, context) === 'applicable') return 'applicable';
  if (!conditional) {
    if (unwrapsNullableValue(from, to)) return 'applicable';
    const enumeration = explicitEnumCast(from, to, source);
    if (enumeration) return enumeration;
  }
  if (reversesImplicitConversion(from, to, context)) return 'applicable';
  return impossibleCast(from, to, conditional) ? 'inapplicable' : 'unknown';
}

/** Each inner conversion must bind before the outer conversion can supply a constructor argument. */
export function castArgument(
  conversion: Conversion,
  source: string,
  context: ConversionContext,
): { type: Operand; invalidReason?: string } {
  if (conversion.sourceCall) {
    const nested = context.sourceConstruction?.(conversion.sourceCall) ?? { kind: 'unknown' };
    if (nested.kind === 'unknown') return { type: unknown };
    if (nested.kind !== 'resolved')
      return {
        type: unknown,
        invalidReason: nested.detail ?? 'invalid constructor argument conversion',
      };
  }
  let type = castOperand(source, context);
  // An unboxed number is a run-time value even if the box held a literal.
  // A later narrowing conversion can throw without changing the chosen overload.
  const runtime = conversion.sourceVariable || type.category === 'reference';
  for (const [index, step] of conversion.steps.entries()) {
    const target = castOperand(step.target, context);
    if (
      runtime &&
      !step.conditional &&
      numericOrEnum(type) &&
      numericOrEnum(target.underlying ?? target)
    ) {
      type = target;
      continue;
    }
    const match = castMatch(
      type,
      target,
      step.conditional === true,
      context,
      index === 0 ? conversion : undefined,
    );
    if (match === 'inapplicable')
      return { type: unknown, invalidReason: 'invalid constructor argument conversion' };
    if (match === 'unknown') return { type: unknown };
    type = target;
  }
  return { type };
}
