import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { boundIntegerId, integerId, valueParameterKind } from './integer-literal.js';

/** A constant initialized with one literal, or an enumerator, keyed by the start of its name. */
export interface CapturedConstant {
  readonly startLine: number;
  readonly startCol: number;
  /** The value as a template argument spells it, e.g. 4l for a long. An unknown
   * value is left out. */
  readonly value?: string;
  /** The declared type if it needs lookup. The value is then the initializer. */
  readonly typeName?: string;
  /** The start of the enum and the name of the enumerator. */
  readonly member?: string;
  readonly scoped?: true;
}

const WRAPPER = /^(?:initializer_list|argument_list|parenthesized_expression)$/;
const LITERAL = /^(?:number_literal|char_literal|true|false|unary_expression)$/;

/** The literal in `= 4`, `{4}` or `(4)`. Other expressions are not evaluated. */
function literalText(node: SyntaxNode | null | undefined): string | undefined {
  while (node && WRAPPER.test(node.type))
    node = node.namedChildCount === 1 ? node.namedChild(0) : null;
  if (!node || !LITERAL.test(node.type)) return;
  const text = node.text.replace(/^([+-])\s+/, '$1');
  return /^-?\d+$/.test(integerId(text, false)) ? text : undefined;
}

// A long has 32 bits on some targets and 64 on others.
const SIGNED_BITS: Partial<Record<string, readonly number[]>> = {
  'signed char': [8],
  short: [16],
  value: [32],
  long: [32, 64],
  'long long': [64],
};
const UNSIGNED_BITS: Partial<Record<string, readonly number[]>> = {
  'unsigned char': [8],
  char8_t: [8],
  'unsigned short': [16],
  char16_t: [16],
  unsigned: [32],
  char32_t: [32],
  'unsigned long': [32, 64],
  'unsigned long long': [64],
};

/** Initialization converts the value, so an unsigned char holds 255 for -1. */
function convertedValue(value: string, kind: string): string | undefined {
  const wrap = SIGNED_BITS[kind] ? BigInt.asIntN : BigInt.asUintN;
  const widths = SIGNED_BITS[kind] ?? UNSIGNED_BITS[kind];
  if (widths) {
    const [first, ...others] = widths.map((bits) => wrap(bits, BigInt(value)));
    // The value of a long that needs more than 32 bits depends on the target.
    return others.every((other) => other === first) ? String(first) : undefined;
  }
  // The target decides the sign of char and the size of wchar_t.
  const portable = kind !== 'char' && kind !== 'wchar_t';
  return portable || /^(?:\d\d?|1[01]\d|12[0-7])$/.test(value) ? value : undefined;
}

/** The value of a constant of the given type, unless only a class could hold it. */
export function cppTypedValue(text: string, type: string): string | undefined {
  const kind = valueParameterKind(type);
  if (kind === 'auto') return integerId(text, true);
  if (typeof kind !== 'string') return;
  const converted = convertedValue(integerId(text, false), kind);
  return converted && boundIntegerId(converted, kind);
}

function captureVariables(node: SyntaxNode, output: CapturedConstant[]): void {
  const parts = node.children;
  if (!parts.some((part) => part.type === 'type_qualifier' && /^const(?:expr)?$/.test(part.text)))
    return;
  const type = node.childForFieldName('type')?.text.replace(/\s+/g, ' ') ?? '';
  const isNamed = typeof valueParameterKind(type) === 'object';
  function add(name: SyntaxNode | null, initializer: SyntaxNode | null | undefined) {
    const text = literalText(initializer);
    const value = text && (isNamed ? integerId(text, false) : cppTypedValue(text, type));
    if (!name || !value) return;
    output.push({
      startLine: name.startPosition.row + 1,
      startCol: name.startPosition.column,
      value,
      ...(isNamed && { typeName: type }),
    });
  }
  for (const [i, part] of parts.entries()) {
    if (part.type === 'init_declarator') {
      const name = part.childForFieldName('declarator');
      if (name?.type === 'identifier') add(name, part.childForFieldName('value'));
    } else if (part.type === 'field_identifier') {
      // A class lists the name, the sign and the value side by side.
      add(part, parts[i + 1]?.type === '=' ? parts[i + 2] : parts[i + 1]);
    }
  }
}

/** The enumerators of one list, also inside #if, but not of an enum in an initializer. */
function enumeratorsOf(list: SyntaxNode): SyntaxNode[] {
  return list.namedChildren.flatMap((c) => (c.type === 'enumerator' ? [c] : enumeratorsOf(c)));
}

function captureEnumerators(node: SyntaxNode, output: CapturedConstant[]): void {
  const body = node.childForFieldName('body');
  if (!body) return;
  const { row, column } = node.startPosition;
  const scoped = node.children.some((part) => part.type === 'class' || part.type === 'struct');
  // An enumerator counts on from the previous one, unless an #if can remove that.
  const counted = body.namedChildren.every((c) => c.type === 'enumerator' || c.type === 'comment');
  let next = counted ? 0n : undefined;
  for (const item of enumeratorsOf(body)) {
    const name = item.childForFieldName('name');
    if (!name) continue;
    const written = item.childForFieldName('value');
    if (written) {
      const text = literalText(written);
      next = text === undefined ? undefined : BigInt(integerId(text, false));
    }
    output.push({
      startLine: name.startPosition.row + 1,
      startCol: name.startPosition.column,
      ...(next !== undefined && { value: String(next) }),
      member: `${row + 1}:${column}:${name.text}`,
      ...(scoped && { scoped }),
    });
    next = counted && next !== undefined ? next + 1n : undefined;
  }
}

export function captureCppConstants(node: SyntaxNode, output: CapturedConstant[]): void {
  if (node.type === 'enum_specifier') captureEnumerators(node, output);
  else captureVariables(node, output);
}

export function isCapturedConstant(item: Partial<CapturedConstant> | null | undefined): boolean {
  return (
    Number.isSafeInteger(item?.startLine) &&
    Number.isSafeInteger(item?.startCol) &&
    (item?.value === undefined || typeof item.value === 'string') &&
    (item?.typeName === undefined || typeof item.typeName === 'string') &&
    (item?.member === undefined || typeof item.member === 'string') &&
    (item?.scoped === undefined || item.scoped === true)
  );
}
