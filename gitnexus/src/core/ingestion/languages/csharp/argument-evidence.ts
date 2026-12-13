import type { Range } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { expressionEvidence } from './expression-evidence.js';
import { hasImplicitNumericConversion } from './conversion-rank.js';
import { collectModifierTexts } from '../../field-extractors/configs/helpers.js';

export type ArgumentValue = string | MemberExpression;
export type MemberExpression = {
  name: string;
  receiver?: ArgumentValue;
  // A bare receiver may name a static type when no value claims it.
  typeReceiver?: true;
  // Absent for a field or property read.
  args?: string[];
  integers?: (string | null)[];
};

export type MemberType = {
  type: string;
  isStatic: boolean;
  isPublic: boolean;
  integer?: string;
  isConstant?: true;
};
export type ArgumentFacts = {
  calls: Record<string, (MemberExpression | null)[]>;
  declarations: Record<string, MemberType>;
};

export function positionKey(range: Range): string {
  return [range.startLine, range.startCol, range.endLine, range.endCol].join(':');
}

const ACCESS_MODIFIERS = new Set(['public', 'private', 'protected', 'internal']);

export function publicMember(node: SyntaxNode, modifiers: ReadonlySet<string>): boolean {
  if (modifiers.has('public')) return true;
  return (
    node.parent?.parent?.type === 'interface_declaration' &&
    ![...modifiers].some((modifier) => ACCESS_MODIFIERS.has(modifier))
  );
}

function constantInteger(field: SyntaxNode, name: Range, type: string): string | undefined {
  const declaration = field.namedChildren.find((child) => child.type === 'variable_declaration');
  const variable = declaration?.namedChildren.find((child) => {
    const position = child.childForFieldName('name')?.startPosition;
    return position?.row === name.startLine - 1 && position.column === name.startCol;
  });
  return constantIntegerValue(type, variable?.lastNamedChild);
}

function integerSuffixStart(token: string): number {
  let end = token.length;
  while (end > 0 && 'uUlL'.includes(token[end - 1])) end--;
  return end;
}

function integerInitializer(node: SyntaxNode | null | undefined): SyntaxNode | null | undefined {
  while (
    node?.type === 'parenthesized_expression' ||
    (node?.type === 'prefix_unary_expression' && node.firstChild?.type === '+')
  ) {
    node = node.namedChildren.find((child) => !child.isExtra);
  }
  return node;
}

/** An int or long initializer must have an implicit conversion to its declared type. */
export function constantIntegerValue(
  type: string,
  initializer: SyntaxNode | null | undefined,
): string | undefined {
  const value = integerInitializer(initializer);
  if (!value || (type !== 'int' && type !== 'long')) return undefined;
  if (value.type !== 'integer_literal') {
    const evidence = expressionEvidence(value);
    return evidence && (evidence.type === type || hasImplicitNumericConversion(evidence.type, type))
      ? evidence.integer
      : undefined;
  }
  const suffix = value.text.slice(integerSuffixStart(value.text));
  const integer = integerConstantValue(value.text);
  if (integer === undefined || (type === 'int' && suffix)) return undefined;
  // A U-only literal wider than uint is ulong, which has no implicit conversion to long.
  if (/u/i.test(suffix) && (suffix.length !== 1 || integer > 4_294_967_295n)) return undefined;
  const limit = type === 'int' ? 2147483647n : 9223372036854775807n;
  return integer <= limit ? integer.toString() : undefined;
}

export function integerConstantValue(token: string): bigint | undefined {
  const digits = token.slice(0, integerSuffixStart(token)).replaceAll('_', '');
  if (!digits) return undefined;
  try {
    return BigInt(digits);
  } catch {
    return undefined;
  }
}

/** Keep member-result evidence private to overload arguments. The ordinary
 * receiver pipeline has independent rules for return-type propagation. */
export function captureMemberType(facts: ArgumentFacts, name: Range, node: SyntaxNode): void {
  if (node.namedChildren.some((child) => child?.type === 'explicit_interface_specifier')) return;
  let type = node.childForFieldName('returns') ?? node.childForFieldName('type');
  if (node.type === 'field_declaration') {
    type =
      node.namedChildren
        .find((child) => child?.type === 'variable_declaration')
        ?.childForFieldName('type') ?? null;
  }
  if (!type || (type.type !== 'predefined_type' && type.type !== 'identifier')) return;
  if (type.text === 'dynamic' || type.text === 'void') return;
  const modifiers = collectModifierTexts(node);
  const constant = modifiers.has('const');
  let integer: string | undefined;
  if (constant && (type.text === 'int' || type.text === 'long')) {
    integer = constantInteger(node, name, type.text);
  }
  facts.declarations[positionKey(name)] = {
    type: type.text,
    isStatic: constant || modifiers.has('static'),
    isPublic: publicMember(node, modifiers),
    ...(constant && { isConstant: true }),
    ...(integer !== undefined && { integer }),
  };
}
