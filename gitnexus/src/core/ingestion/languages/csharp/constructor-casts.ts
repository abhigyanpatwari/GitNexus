import type { ReferenceSite } from 'gitnexus-shared';
import { isCsharpNumericType } from './conversion-rank.js';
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
  return isCsharpNumericType(type.name) || type.parts?.[0]?.type === 'Enum';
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

/** A cast from a reference type is a downcast or an unboxing when the implicit reference or boxing
 * conversion runs the other way, from the cast's target to its source. */
const reversesImplicitConversion = (
  source: Operand,
  target: Operand,
  context: ConversionContext,
): boolean =>
  source.category === 'reference' && standardConversion(target, source, context) === 'applicable';

function castMatch(
  from: Operand,
  to: Operand,
  conditional: boolean,
  context: ConversionContext,
): Match {
  if (from.category === 'unknown' || to.category === 'unknown') return 'unknown';
  if (to.underlying?.category === 'ref-like') return 'inapplicable';
  if (from.name === 'default') return conditional ? 'inapplicable' : 'applicable';
  const conditionalMatch = conditional && conditionalValueCast(from, to);
  if (conditionalMatch) return conditionalMatch;
  if (standardConversion(from, to, context) === 'applicable') return 'applicable';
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
  for (const step of conversion.steps) {
    const target = castOperand(step.target, context);
    const match = castMatch(type, target, step.conditional === true, context);
    if (match === 'inapplicable')
      return { type: unknown, invalidReason: 'invalid constructor argument conversion' };
    if (match === 'unknown') return { type: unknown };
    type = target;
  }
  return { type };
}
