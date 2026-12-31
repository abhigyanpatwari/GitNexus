import { goInstantiatedFieldKey } from './index-field.js';
import type { IndexOperand } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';

import {
  goArrayLength,
  goElementType,
  goIndexType,
  goIndexParameter,
  shadowsGoIndexValue,
  type GoIndexType,
} from './index-scalar.js';
import {
  GO_PREDECLARED_VALUES,
  calledGoOperand,
  namedGoOperand,
  signedGoOperand,
  writtenGoType,
} from './index-expression.js';
import { goConstantNode, integerLiteral, runeValue } from './index-constant.js';
import { goInterfaceNeedsMethod, goMissingRequiredMethod } from './index-methods.js';
import { compatibleGoTypes } from './index-structure.js';

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
export { GO_PREDECLARED_VALUES };
const INTEGER_TYPE = /^(u?)int(8|16|32|64)?$/;
const MAX_UINT64 = (1n << 64n) - 1n;
// At this midpoint, rounding to nearest-even overflows the largest finite value.
const FLOAT32_OVERFLOW = (1n << 128n) - (1n << 103n);
const FLOAT64_OVERFLOW = (1n << 1024n) - (1n << 970n);

/** Preserve exact integrality and the overflow thresholds of Go's real and complex key types. */
function integralFloat(text: string): bigint | undefined {
  const hex = text.startsWith('0x');
  const unsignedSpelling = hex ? text.slice(2) : text;
  const [mantissa, exponent = '0'] = unsignedSpelling.split(hex ? 'p' : 'e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = BigInt((hex ? '0x' : '') + whole + fraction);
  if (digits === 0n) return 0n;
  const shift = Number(exponent) - fraction.length * (hex ? 4 : 1);
  if (shift > 1024) return FLOAT64_OVERFLOW;
  // Up to four bits per input digit. A divisor larger than that cannot divide this nonzero mantissa.
  if (shift < -4 * text.length) return undefined;
  const factor = (hex ? 2n : 10n) ** BigInt(Math.abs(shift));
  if (shift >= 0) return digits * factor;
  const quotient = digits / factor;
  // Above this limit every integer key overflows. Only floating-point width still matters.
  return quotient >= FLOAT32_OVERFLOW || digits % factor === 0n ? quotient : undefined;
}

function numericMagnitude(text: string, type: string): bigint | undefined {
  if (type === 'int_literal') return integerLiteral(text);
  if (type === 'float_literal') return integralFloat(text);
  // Imaginary constants made of decimal digits use base ten, even after a leading zero.
  if (/^\d+$/.test(text)) return BigInt(text);
  const float = text.startsWith('0x') ? /[.p]/.test(text) : /[.e]/.test(text);
  return float ? integralFloat(text) : integerLiteral(text);
}

/** Store a bounded numeric fact in the receiver chain. */
function numberOperand(node: SyntaxNode, negative: boolean): string | undefined {
  if (node.endIndex - node.startIndex > 128) return undefined;
  const text = node.text.replaceAll('_', '').toLowerCase();
  const imaginary = node.type === 'imaginary_literal';
  const number = numericMagnitude(imaginary ? text.slice(0, -1) : text, node.type);
  if (number !== undefined && number >= FLOAT64_OVERFLOW) return 'overflow';
  if (number !== undefined && number >= FLOAT32_OVERFLOW)
    return imaginary ? 'wide-imaginary' : 'wide-real';
  if (imaginary) return number === 0n ? '0' : 'imaginary';
  if (number === undefined) return 'fraction';
  const bounded = number > MAX_UINT64 ? MAX_UINT64 + 1n : number;
  return String(negative ? -bounded : bounded);
}

export function goIndexOperand(subscript: SyntaxNode): IndexOperand | undefined {
  // Recovery can split an unfinished numeric literal into a valid prefix and an error.
  if (subscript.hasError) return undefined;
  return captureGoOperand(subscript.childForFieldName('index'));
}

function signedGoExpression(expression: SyntaxNode | null) {
  let node = expression;
  let signed = false;
  let negative = false;
  while (node?.type === 'parenthesized_expression' || node?.type === 'unary_expression') {
    if (node.type === 'parenthesized_expression') {
      node = node.namedChildren.find((child) => !child.isExtra) ?? null;
      continue;
    }
    const sign = node.childForFieldName('operator')?.type;
    if (sign !== '+' && sign !== '-') return;
    signed = true;
    if (sign === '-') negative = !negative;
    node = node.childForFieldName('operand');
  }
  return node && { node, signed, negative };
}

function captureGoOperand(expression: SyntaxNode | null): IndexOperand | undefined {
  const expressionKey = signedGoExpression(expression);
  if (!expressionKey) return;
  const { node, signed, negative } = expressionKey;
  if (signed && (node.type === 'identifier' || GO_PREDECLARED_VALUES.has(node.type)))
    return { kind: 'literal', value: (negative ? 'signed:-' : 'signed:+') + node.text };
  if (node.type === 'identifier') return { kind: 'binding', value: node.text };
  let value = goLiteralValue(node, negative) ?? goExpressionTag(node);
  if (signed && value === 'string') value = 'invalid';
  // Map interface keys take the default type of an untyped constant (int for integer literals).
  if (node.type === 'int_literal' && value !== undefined && !assignableInteger(value, 'int'))
    value = `int:${value}`;
  return value === undefined ? undefined : { kind: 'literal', value };
}

function goExpressionTag(node: SyntaxNode): string | undefined {
  if (node.type === 'func_literal') return 'type:func()';
  if (node.type === 'binary_expression' && node.endIndex - node.startIndex < 128)
    return 'constant:' + encodeURIComponent(node.text);
  if (node.type === 'call_expression') {
    const callee = node.childForFieldName('function');
    if (callee?.type === 'identifier') return 'call:' + callee.text;
  }
  if (node.type === 'composite_literal' || node.type === 'type_conversion_expression') {
    const type = node.childForFieldName('type');
    if (type && type.endIndex - type.startIndex < 128)
      return 'type:' + encodeURIComponent(type.text);
  }
}

function initializerOperand(text: string): IndexRoute['operand'] {
  const value = captureGoOperand(goConstantNode(text));
  // These names are rebound in declaration scope, so a textual boolean could be shadowed.
  if (
    value?.kind === 'literal' &&
    !GO_PREDECLARED_VALUES.has(value.value) &&
    !value.value.includes(':')
  )
    return { kind: 'literal', value: value.value };
}

function goLiteralValue(node: SyntaxNode, negative: boolean): string | undefined {
  switch (node.type) {
    case 'true':
    case 'false':
    case 'nil':
      return node.type;
    case 'raw_string_literal':
    case 'interpreted_string_literal':
      return 'string';
    case 'rune_literal': {
      const rune = runeValue(node.text);
      if (rune === undefined) return undefined;
      return String(negative ? -rune : rune);
    }
    case 'int_literal':
    case 'float_literal':
    case 'imaginary_literal':
      return numberOperand(node, negative);
    default:
      return undefined;
  }
}

function assignableInteger(value: string, target: string): boolean {
  const integer = INTEGER_TYPE.exec(target === 'uintptr' ? 'uint64' : target);
  if (integer === null || !/^-?\d+$/.test(value)) return false;
  // int, uint and uintptr have implementation-dependent widths. Reject only values that exceed every width.
  const bits = BigInt(integer[2] ?? 64);
  const signed = integer[1] === '';
  const limit = 1n << (signed ? bits - 1n : bits);
  const number = BigInt(value);
  return number < limit && number >= (signed ? -limit : 0n);
}

function assignableLiteral(value: string, target: string): boolean {
  if (value.startsWith('int:')) value = value.slice(4);
  if (value === 'overflow') return false;
  if (value.startsWith('wide-'))
    return target === 'complex128' || (target === 'float64' && value === 'wide-real');
  if (value === 'true' || value === 'false') return target === 'bool';
  if (value === 'string') return target === 'string';
  if (value === 'nil' || target === 'bool' || target === 'string') return false;
  if (target.startsWith('complex')) return true;
  if (target.startsWith('float')) return value !== 'imaginary';
  return assignableInteger(value, target);
}

/** Unnamed arrays, channels, functions, maps and slices cannot declare or promote methods. */
function lacksGoMethods(type: GoIndexType, via: IndexRoute): boolean {
  if (type.kind === 'scalar') return type.identity === type.base;
  if (type.kind === 'interface') return type.needsMethod === false && !type.embedded?.length;
  if (type.kind === 'pointer') {
    if (type.identity) return true; // Methods cannot be declared on a defined pointer type.
    const pointed = goElementType(type, via);
    return (
      !!pointed &&
      (pointed.kind === 'pointer' || pointed.kind === 'interface' || lacksGoMethods(pointed, via))
    );
  }
  return !type.identity && type.kind !== 'struct';
}

function permitsMapKey(via: IndexRoute, key: GoIndexType): boolean {
  const operand = via.operand;
  if (operand.kind === 'literal') {
    if (key.kind === 'scalar') return assignableLiteral(operand.value, key.base);
    if (key.kind === 'interface')
      return (
        operand.value === 'nil' ||
        (!goInterfaceNeedsMethod(key, via) &&
          operand.value !== 'overflow' &&
          !operand.value.startsWith('int:'))
      );
    return operand.value === 'nil' && (key.kind === 'pointer' || key.kind === 'channel');
  }
  const type = goIndexType(operand.value, via, 'operand');
  if (!type) return true;
  if (key.kind === 'interface') {
    return (
      !goInterfaceNeedsMethod(key, via) ||
      (!lacksGoMethods(type, via) && !goMissingRequiredMethod(key, type, via))
    );
  }
  return compatibleGoTypes(type, key, (shape) => goElementType(shape, via));
}

function constantGoOperand(spelling: string, via: IndexRoute): IndexRoute {
  const ctx = via.declarationContext;
  const site = ctx && { scope: ctx.useSite.inScope, position: ctx.useSite.atRange };
  const number = goArrayLength(decodeURIComponent(spelling), site, ctx?.indexes, true);
  if (number === undefined) return { ...via, operand: undefined };
  const text = number.toString();
  return {
    ...via,
    operand: { kind: 'literal', value: assignableInteger(text, 'int') ? text : 'int:' + text },
  };
}

export function boundGoIndex(via: IndexRoute): IndexRoute {
  const operand = via.operand;
  if (!operand) {
    const binding = via.untypedBinding?.();
    return binding ? namedGoOperand(binding.name, binding.route, initializerOperand) : via;
  }
  if (operand.kind !== 'literal') return via;
  const { value } = operand;
  if (value.startsWith('type:')) return writtenGoType(decodeURIComponent(value.slice(5)), via);
  if (value.startsWith('call:')) return calledGoOperand(value.slice(5), via);
  if (value.startsWith('signed:')) {
    const sign = value[7];
    // Older captures stored just the name. They still identify a typed operand,
    // but cannot distinguish the value of +C from -C for an untyped constant.
    if (sign !== '+' && sign !== '-') return signedGoOperand(value.slice(7), via, () => undefined);
    return signedGoOperand(value.slice(8), via, (text) =>
      initializerOperand(sign + '(' + text + ')'),
    );
  }
  if (value.startsWith('constant:')) return constantGoOperand(value.slice(9), via);
  if (!GO_PREDECLARED_VALUES.has(value) || !shadowsGoIndexValue(value, via)) return via;
  const ctx = via.declarationContext;
  if (!ctx) return { kind: 'index' };
  const rebound = indexAccessRoute({ kind: 'binding', value }, ctx.useSite, ctx.indexes, {
    declaredAtScope: ctx.scope,
    lookupPosition: ctx.position,
  });
  return {
    ...rebound,
    rejectOperand: via.rejectOperand,
    markMemberlessElement: via.markMemberlessElement,
  };
}

function permitsGoMapOperand(
  keyType: string,
  via: IndexRoute,
  operand: NonNullable<IndexRoute['operand']>,
  parameter: ReturnType<typeof goIndexParameter>,
): boolean {
  const field = goInstantiatedFieldKey(keyType, via);
  if (field) {
    keyType = field.name;
    via = field.route;
  }
  const target = goIndexParameter(keyType, via, 'key');
  if (target) {
    if (operand.kind === 'literal')
      return (
        target.terms.length > 0 &&
        target.terms.every((term) => assignableLiteral(operand.value, term))
      );
    return parameter ? target.id === parameter.id : !goIndexType(operand.value, via, 'operand');
  }
  // A scalar literal cannot initialize an instantiated struct, regardless of its type arguments.
  if (field && operand.kind === 'literal') {
    const open = keyType.indexOf('[');
    if (
      open > 0 &&
      keyType.endsWith(']') &&
      goIndexType(keyType.slice(0, open), via, 'key')?.kind === 'struct'
    )
      return false;
  }
  const key = goIndexType(keyType, via, 'key');
  if (parameter && key) return key.kind === 'interface' && !goInterfaceNeedsMethod(key, via);
  return key === undefined || permitsMapKey(via, key);
}

/** A subscript either addresses a sequence or requires assignment to a map's declared key type. */
export function permitsGoIndex(via: IndexRoute, keyType?: string, arrayLength?: string): boolean {
  const operand = via.operand;
  if (operand === undefined) return true;
  if (operand.kind === 'literal' && operand.value === 'invalid') return false;
  const parameter =
    operand.kind === 'type' ? goIndexParameter(operand.value, via, 'operand') : undefined;
  if (keyType !== undefined) return permitsGoMapOperand(keyType, via, operand, parameter);
  if (parameter)
    return (
      parameter.terms.length > 0 &&
      parameter.terms.every((term) => INTEGER_TYPE.test(term) || term === 'uintptr')
    );
  if (operand.kind === 'literal') return validSequenceConstant(operand.value, via, arrayLength);
  const type = goIndexType(operand.value, via, 'operand');
  return (
    type === undefined ||
    (type.kind === 'scalar' && (INTEGER_TYPE.test(type.base) || type.base === 'uintptr'))
  );
}

function validSequenceConstant(value: string, via: IndexRoute, arrayLength?: string): boolean {
  if (value.startsWith('-') || !assignableInteger(value, 'int')) return false;
  if (!arrayLength) return true;
  const ctx = via.declarationContext;
  const size = goArrayLength(arrayLength, ctx, ctx?.indexes);
  return size === undefined || BigInt(value) < size;
}
