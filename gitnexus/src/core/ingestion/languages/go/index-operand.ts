import type { IndexOperand } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexAccessRoute } from '../../scope-resolution/passes/index-access.js';

import {
  goElementType,
  goIndexType,
  goInterfaceNeedsMethod,
  shadowsGoIndexValue,
  type GoIndexType,
} from './index-scalar.js';
import { compatibleGoTypes } from './index-structure.js';

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
export const GO_PREDECLARED_VALUES = new Set(['true', 'false', 'nil']);
const INTEGER_TYPE = /^(u?)int(8|16|32|64)?$/;
const MAX_UINT64 = (1n << 64n) - 1n;
// At this midpoint, rounding to nearest-even overflows the largest finite value.
const FLOAT32_OVERFLOW = (1n << 128n) - (1n << 103n);
const FLOAT64_OVERFLOW = (1n << 1024n) - (1n << 970n);

function integerLiteral(text: string): bigint {
  // The legacy 077 spelling is octal, as is 0o77. BigInt needs an explicit base.
  return BigInt(text.replace(/^0([0-7]+)$/, '0o$1'));
}

/** Preserve exact integrality and the overflow thresholds of Go's real and complex key types. */
function integralFloat(text: string): bigint | undefined {
  const hex = text.startsWith('0x');
  const [mantissa, exponent = '0'] = (hex ? text.slice(2) : text).split(hex ? 'p' : 'e');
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
  let node = subscript.childForFieldName('index');
  let negative = false;
  while (node?.type === 'parenthesized_expression' || node?.type === 'unary_expression') {
    if (node.type === 'parenthesized_expression') {
      node = node.namedChildren.find((child) => !child.isExtra) ?? null;
      continue;
    }
    const sign = node.childForFieldName('operator')?.type;
    if (sign !== '+' && sign !== '-') return undefined;
    if (sign === '-') negative = !negative;
    node = node.childForFieldName('operand');
  }
  if (node === null) return undefined;
  if (node.type === 'identifier') return { kind: 'binding', value: node.text };
  const value = goLiteralValue(node, negative);
  return value === undefined ? undefined : { kind: 'literal', value };
}

const GO_RUNE_ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  "'": 39,
  '\\': 92,
};

/** One rune or Go escape sequence, as a Unicode code point. */
function runeValue(text: string): number | undefined {
  const rune = text.slice(1, -1);
  if (!rune.startsWith('\\')) return rune.codePointAt(0);
  if (/^\\[xuU]/.test(rune)) return Number.parseInt(rune.slice(2), 16);
  if (/^\\[0-7]{3}$/.test(rune)) return Number.parseInt(rune.slice(1), 8);
  return GO_RUNE_ESCAPES[rune.slice(1)];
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

function permitsMapKey(via: IndexRoute, key: GoIndexType): boolean {
  const operand = via.operand;
  if (operand.kind === 'literal') {
    if (key.kind === 'scalar') return assignableLiteral(operand.value, key.base);
    if (key.kind === 'interface')
      return !goInterfaceNeedsMethod(key, via) || operand.value === 'nil';
    return operand.value === 'nil' && (key.kind === 'pointer' || key.kind === 'channel');
  }
  const type = goIndexType(operand.value, via, 'operand');
  if (!type) return true;
  if (key.kind === 'interface') {
    // Predeclared scalars have no methods. A defined scalar may implement the interface.
    return (
      !goInterfaceNeedsMethod(key, via) || type.kind !== 'scalar' || type.base !== type.identity
    );
  }
  return compatibleGoTypes(type, key, (shape) => goElementType(shape, via));
}

function boundGoIndex(via: IndexRoute): IndexRoute {
  const operand = via.operand;
  if (operand?.kind !== 'literal' || !GO_PREDECLARED_VALUES.has(operand.value)) return via;
  if (!shadowsGoIndexValue(operand.value, via)) return via;
  const ctx = via.declarationContext;
  if (ctx === undefined) return { kind: 'index' };
  return indexAccessRoute({ kind: 'binding', value: operand.value }, ctx.useSite, ctx.indexes, {
    declaredAtScope: ctx.scope,
    lookupPosition: ctx.position,
  });
}

/** A subscript either addresses a sequence or requires assignment to a map's declared key type. */
export function permitsGoIndex(route: IndexRoute, keyType?: string, arrayLength?: string): boolean {
  const via = boundGoIndex(route);
  const operand = via.operand;
  if (operand === undefined) return true;
  if (keyType !== undefined) {
    const key = goIndexType(keyType, via, 'key');
    return key === undefined || permitsMapKey(via, key);
  }
  if (operand.kind === 'literal') return validSequenceConstant(operand.value, arrayLength);
  const type = goIndexType(operand.value, via, 'operand');
  return (
    type === undefined ||
    (type.kind === 'scalar' && (INTEGER_TYPE.test(type.base) || type.base === 'uintptr'))
  );
}

function validSequenceConstant(value: string, arrayLength?: string): boolean {
  if (value.startsWith('-') || !assignableInteger(value, 'int')) return false;
  // A literal array bound is known even without a runtime value. Symbolic dimensions stay open.
  if (arrayLength && arrayLength.length <= 128 && /^(?:0|[1-9]\d*)$/.test(arrayLength)) {
    return BigInt(value) < BigInt(arrayLength);
  }
  return true;
}
