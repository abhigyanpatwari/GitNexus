import type { SyntaxNode } from '../../utils/ast-helpers.js';

// Standard implicit numeric conversions between the reserved C# primitive types.
const conversions = new Map<string, ReadonlySet<string>>([
  ['sbyte', new Set(['short', 'int', 'long', 'float', 'double', 'decimal'])],
  [
    'byte',
    new Set(['short', 'ushort', 'int', 'uint', 'long', 'ulong', 'float', 'double', 'decimal']),
  ],
  ['short', new Set(['int', 'long', 'float', 'double', 'decimal'])],
  ['ushort', new Set(['int', 'uint', 'long', 'ulong', 'float', 'double', 'decimal'])],
  ['int', new Set(['long', 'float', 'double', 'decimal'])],
  ['uint', new Set(['long', 'ulong', 'float', 'double', 'decimal'])],
  ['long', new Set(['float', 'double', 'decimal'])],
  ['ulong', new Set(['float', 'double', 'decimal'])],
  ['char', new Set(['ushort', 'int', 'uint', 'long', 'ulong', 'float', 'double', 'decimal'])],
  ['float', new Set(['double'])],
  ['double', new Set([])],
  ['decimal', new Set([])],
]);

/** Only a standard conversion can follow a user-defined conversion. */
export function convertsCsharpResult(from: string, to: string): boolean {
  return from === to || to === 'object' || conversions.get(from)?.has(to) === true;
}

const constantRanges = new Map<string, readonly [bigint, bigint]>([
  ['sbyte', [-128n, 127n]],
  ['byte', [0n, 255n]],
  ['short', [-32768n, 32767n]],
  ['ushort', [0n, 65535n]],
  ['uint', [0n, 0xff_ff_ff_ffn]],
  ['ulong', [0n, 0xff_ff_ff_ff_ff_ff_ff_ffn]],
]);

const integerTypes = new Map([
  ['', ['int', 'uint', 'long', 'ulong']],
  ['u', ['uint', 'ulong']],
  ['l', ['long', 'ulong']],
  ['ul', ['ulong']],
  ['lu', ['ulong']],
]);
const integerMax = new Map([
  ['int', 0x7f_ff_ff_ffn],
  ['uint', 0xff_ff_ff_ffn],
  ['long', 0x7f_ff_ff_ff_ff_ff_ff_ffn],
  ['ulong', 0xff_ff_ff_ff_ff_ff_ff_ffn],
]);

function integerOperand(text: string, negative: boolean): string | undefined {
  const spelling = text.replaceAll('_', '').toLowerCase();
  const match = /^(0x[\da-f]+|0b[01]+|\d+)([ul]*)$/u.exec(spelling);
  if (!match) return;
  const value = BigInt(match[1]);
  const type = integerTypes.get(match[2])?.find((name) => value <= integerMax.get(name));
  if (!type) return;
  if (negative && type.startsWith('u')) {
    // Decimal literals for the two signed minima have a special unary-minus rule.
    const decimal = /^\d+$/u.test(match[1]);
    if (decimal && !match[2] && value === 1n << 31n) return `int:${-value}`;
    if (type === 'uint') return `long:${-value}`;
    if (decimal && !match[2].includes('u') && value === 1n << 63n) return `long:${-value}`;
    return;
  }
  return `${type}:${negative ? -value : value}`;
}

/** An underflowed float is also a zero constant. For decimal, a negative
 * exponent may round to zero under the 28-digit scale; leave it open. */
function realIndexType(spelling: string): string {
  const clean = spelling.replaceAll('_', '').toLowerCase();
  const suffix = clean.at(-1),
    digits = clean.replace(/[fmd]$/, '');
  if (suffix === 'm') {
    const [digitsOnly, exponent] = digits.split('e');
    if (!/[1-9]/.test(digitsOnly)) return 'decimal:0';
    if (!exponent && /[1-9]/.test(digitsOnly.replace('.', '').slice(0, 27)))
      return 'decimal:nonzero';
    return 'decimal';
  }
  const value = Number(digits);
  const number = suffix === 'f' ? Math.fround(value) : value;
  const type = suffix === 'f' ? 'float' : 'double';
  if (Number.isFinite(number)) return type + (number === 0 ? ':0' : ':nonzero');
  return type;
}

/** Preserve constant values separately from the types of lexical variables. */
export function numericIndexOperand(node: SyntaxNode): string | undefined {
  let negative = false;
  if (node.type === 'prefix_unary_expression') {
    const sign = node.firstChild?.text;
    if ((sign !== '+' && sign !== '-') || !node.lastNamedChild) return;
    negative = sign === '-';
    node = node.lastNamedChild;
  }
  if (node.type === 'integer_literal') return integerOperand(node.text, negative);
  if (node.type === 'real_literal') return realIndexType(node.text);
}

export function incompatibleNumericKey(
  key: string,
  source: string,
  literalValue: string | undefined,
  parameter: boolean,
): boolean {
  const targets = conversions.get(source);
  if (!targets || !conversions.has(key) || key === source || targets.has(key)) return false;
  const range = constantRanges.get(key);
  if (!range || (source !== 'int' && !(source === 'long' && key === 'ulong'))) return true;
  // A parameter cannot be a constant expression. An indexed local or field
  // can be const even when the scope facts contain only its annotated type.
  if (literalValue === undefined) return parameter;
  if (literalValue === 'runtime') return true;
  if (!/^-?\d+$/u.test(literalValue)) return false;
  const value = BigInt(literalValue);
  return value < range[0] || value > range[1];
}
