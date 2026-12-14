import { decodeIdentifierEscapes, decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import { legacyNumericPropertyValue } from '../javascript/numeric-properties.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** Decode ECMAScript identifier escapes without changing written graph identities. */
export const canonicalTypeScriptName = (name: string): string => decodeIdentifierEscapes(name);

export { canonicalModuleExportName } from '../../utils/ecmascript-literals.js';

/** Query candidates for literalMethodName, which checks grouping and substitutions. */
export const literalPropertyKeyQuery = `[(string) (number) (template_string) (parenthesized_expression)
  (unary_expression operator: ["+" "-"] argument: [(number) (parenthesized_expression)])]`;

/** Query candidate for wellKnownSymbolMethodName (`Symbol.<wellKnown>`). */
export const wellKnownSymbolKeyQuery =
  '(member_expression object: (identifier) property: (property_identifier))';

/** ECMAScript well-known symbols (ECMA-262 §6.1.5.1 / §20.4.2 + Explicit Resource Management). */
export const WELL_KNOWN_SYMBOLS: ReadonlySet<string> = new Set([
  'iterator',
  'asyncIterator',
  'hasInstance',
  'isConcatSpreadable',
  'match',
  'matchAll',
  'replace',
  'search',
  'species',
  'split',
  'toPrimitive',
  'toStringTag',
  'unscopables',
  'dispose',
  'asyncDispose',
]);

const decimalDigits = String.raw`\d(?:_?\d)*`;
const decimalInteger = String.raw`(?:0|[1-9](?:_?\d)*)`;
const decimalMantissa = String.raw`(?:${decimalInteger}(?:\.(?:${decimalDigits})?)?|\.${decimalDigits})`;
const decimalLiteral = new RegExp(
  `^(?:${decimalInteger}n|${decimalMantissa}(?:[eE][+-]?${decimalDigits})?)$`,
  'u',
);
const radixLiterals = [
  /^0[xX][\da-fA-F](?:_?[\da-fA-F])*n?$/u,
  /^0[oO][0-7](?:_?[0-7])*n?$/u,
  /^0[bB][01](?:_?[01])*n?$/u,
];

export function numericLiteralValue(spelling: string): number | bigint | undefined {
  const sign = spelling[0];
  const unsigned = sign === '-' || sign === '+' ? spelling.slice(1) : spelling;
  if (!decimalLiteral.test(unsigned) && !radixLiterals.some((pattern) => pattern.test(unsigned)))
    return undefined;
  const digits = unsigned.replaceAll('_', '');
  if (digits.endsWith('n')) {
    if (sign === '+') return undefined;
    const value = BigInt(digits.slice(0, -1));
    return sign === '-' ? -value : value;
  }
  const value = Number(digits);
  return sign === '-' ? -value : value;
}

function unwrapLiteral(node: SyntaxNode | null): SyntaxNode | null {
  while (node?.type === 'computed_property_name' || node?.type === 'parenthesized_expression') {
    node = node.namedChildren.find((child) => child.type !== 'comment') ?? null;
  }
  return node;
}

/** A leading sign is its own syntax node and can be separated from the operand by trivia. */
function signedNumericSpelling(
  node: SyntaxNode,
  context: 'argument' | 'property-key',
): string | undefined {
  if (node.type !== 'unary_expression') return undefined;
  const operator = node.childForFieldName('operator')?.text;
  const argument = node.childForFieldName('argument');
  // TypeScript widens signed arguments with grouped operands. A property key uses its runtime value.
  const operand = context === 'property-key' ? unwrapLiteral(argument) : argument;
  if ((operator === '-' || operator === '+') && operand?.type === 'number') {
    return operator + operand.text;
  }
}

export function signedNumericLiteral(
  node: SyntaxNode,
  context: 'argument' | 'property-key' = 'argument',
): string | undefined {
  const spelling = signedNumericSpelling(node, context);
  return spelling !== undefined && numericLiteralValue(spelling) !== undefined
    ? spelling
    : undefined;
}

/** A constant ECMAScript property key, shared by declarations and bracket calls. */
export function literalMethodName(node: SyntaxNode | null, filePath?: string): string | undefined {
  node = unwrapLiteral(node);
  if (!node) return undefined;
  if (
    node.type === 'template_string' &&
    node.namedChildren.some((child) => child.type === 'template_substitution')
  )
    return undefined;
  if (node.type === 'string' || node.type === 'template_string')
    return decodeStringLiteral(node.text) ?? undefined;
  const spelling = node.type === 'number' ? node.text : signedNumericSpelling(node, 'property-key');
  if (spelling === undefined) return undefined;
  let value = numericLiteralValue(spelling);
  if (value === undefined && filePath && /^[+-]?0\d/u.test(spelling)) {
    value = legacyNumericPropertyValue(node, filePath, spelling);
  }
  return value === undefined ? undefined : String(value);
}

/** Canonical `[Symbol.<name>]` key for ECMAScript well-known symbols, or undefined. */
export function wellKnownSymbolMethodName(node: SyntaxNode | null): string | undefined {
  node = unwrapLiteral(node);
  if (node?.type !== 'member_expression') return undefined;
  const object = node.childForFieldName('object');
  const property = node.childForFieldName('property');
  if (
    object?.type !== 'identifier' ||
    object.text !== 'Symbol' ||
    property?.type !== 'property_identifier' ||
    !WELL_KNOWN_SYMBOLS.has(property.text)
  ) {
    return undefined;
  }
  return `[Symbol.${property.text}]`;
}
