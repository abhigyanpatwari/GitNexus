import { isCsharpNativeInteger, isCsharpReservedTypeKeyword } from './identifiers.js';
import { integerLiteralType } from './integer-literal.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

export interface ExpressionEvidence {
  type: string;
  integer?: string;
  enumMember?: string;
  builtinNative?: true;
  nativeOperand?: string;
  defaultConstruction?: true;
  typeofOperand?: string;
}

const integralLimits = new Map([
  ['sbyte', 127n],
  ['byte', 255n],
  ['short', 32767n],
  ['ushort', 65535n],
  ['char', 65535n],
  ['int', 2147483647n],
  ['uint', 4294967295n],
  ['long', 9223372036854775807n],
  ['ulong', 18446744073709551615n],
  ['nint', 2147483647n],
  ['nuint', 4294967295n],
]);

function intLiteral(node: SyntaxNode | null, castLimit?: bigint): bigint | undefined {
  if (node?.type !== 'integer_literal') return undefined;
  try {
    const text = node.text.replaceAll('_', '');
    // A cast supplies its own result type. Arithmetic still requires two int operands.
    const n = BigInt(castLimit === undefined ? text : text.replace(/(?:ul?|lu?)$/iu, ''));
    return n <= (castLimit ?? 2147483647n) ? n : undefined;
  } catch {
    return undefined;
  }
}

function checkedInteger(node: SyntaxNode): ExpressionEvidence | undefined {
  const expr = node.type === 'binary_expression' ? node : node.firstNamedChild;
  if (expr?.type === 'cast_expression') return castEvidence(expr);
  if (expr?.type !== 'binary_expression') return undefined;
  const left = intLiteral(expr.childForFieldName('left'));
  const right = intLiteral(expr.childForFieldName('right'));
  if (left === undefined || right === undefined) return undefined;
  let result: bigint;
  switch (expr.childForFieldName('operator')?.text) {
    case '+':
      result = left + right;
      break;
    case '-':
      result = left - right;
      break;
    case '*':
      result = left * right;
      break;
    default:
      return undefined;
  }
  if (result < -2147483648n || result > 2147483647n) return undefined;
  return { type: 'int', integer: String(result) };
}

function castEvidence(expr: SyntaxNode): ExpressionEvidence | undefined {
  const type = expr.childForFieldName('type')?.text;
  const value = expr.childForFieldName('value');
  if (!type || !value) return undefined;
  if (type.endsWith('?') && isCsharpNativeInteger(type.slice(0, -1)) && value.type === 'identifier')
    return { type, nativeOperand: value.text };
  if (
    value.type === 'object_creation_expression' &&
    value.childForFieldName('type')?.text === type &&
    value.childForFieldName('arguments')?.namedChildCount === 0 &&
    !value.childForFieldName('initializer')
  )
    return { type, defaultConstruction: true };
  const max = integralLimits.get(type);
  if (max === undefined) return undefined;
  const integer = intLiteral(value, max);
  return integer === undefined ? undefined : { type, integer: String(integer) };
}

const literalTypes: ReadonlyMap<string, string> = new Map([
  ['string_literal', 'string'],
  ['verbatim_string_literal', 'string'],
  ['character_literal', 'char'],
  ['boolean_literal', 'bool'],
]);

function arrayEvidence(expr: SyntaxNode): ExpressionEvidence | undefined {
  const array = expr.childForFieldName('type');
  const element = array?.childForFieldName('type');
  const initializer = expr.namedChildren.find((node) => node.type === 'initializer_expression');
  if (
    array?.childForFieldName('rank')?.text !== '[]' ||
    element?.type !== 'predefined_type' ||
    !initializer
  )
    return undefined;
  const valid = initializer.namedChildren.every((item) => {
    if (item.type === 'comment') return true;
    if (item.type !== 'integer_literal') return literalTypes.get(item.type) === element.text;
    const value = intLiteral(item);
    const limit = integralLimits.get(element.text);
    return value !== undefined && limit !== undefined && element.text !== 'char' && value <= limit;
  });
  return valid ? { type: element.text + '[]' } : undefined;
}

function unwrapParentheses(node: SyntaxNode | null | undefined): SyntaxNode | undefined {
  while (node?.type === 'parenthesized_expression') {
    node = node.namedChildren.find((child) => !child.isExtra) ?? null;
  }
  return node ?? undefined;
}

function negativeInteger(expr: SyntaxNode): ExpressionEvidence | undefined {
  if (expr.firstChild?.type !== '-') return undefined;
  const rawOperand = expr.lastNamedChild;
  const operand = unwrapParentheses(rawOperand);
  if (operand?.type !== 'integer_literal') return undefined;
  const { type, constantValue } = integerLiteralType(operand.text, '-', {
    directNegation: rawOperand?.type === 'integer_literal',
  });
  return constantValue === undefined ? undefined : { type, integer: constantValue };
}

/**
 * Constant integer text for call-argument ranking. Accepts a bare literal,
 * unary `+`/`-` on a literal, and either form wrapped in parentheses
 * (`(-200)`, `-(200)`, `(+5)`), so out-of-range checks see the same value
 * Roslyn does for implicit constant conversions. Parenthesized MinValue
 * forms (`-(2147483648)`) keep ordinary unary-minus typing (uint → long).
 */
export function integerArgumentConstant(
  expr: SyntaxNode | undefined,
): { type: string; integer: string } | undefined {
  const node = unwrapParentheses(expr);
  if (!node) return undefined;
  if (node.type === 'integer_literal') {
    const { type, constantValue } = integerLiteralType(node.text);
    return constantValue === undefined || !type ? undefined : { type, integer: node.text };
  }
  if (node.type !== 'prefix_unary_expression') return undefined;
  const sign = node.firstChild?.type;
  if (sign !== '-' && sign !== '+') return undefined;
  const rawOperand = node.lastNamedChild;
  const operand = unwrapParentheses(rawOperand);
  if (operand?.type !== 'integer_literal') return undefined;
  const { type, constantValue } = integerLiteralType(operand.text, sign, {
    directNegation: sign === '-' && rawOperand?.type === 'integer_literal',
  });
  return constantValue === undefined || !type ? undefined : { type, integer: constantValue };
}

/** Additional evidence for applicability checks. Casts and checked arithmetic
 * carry a value only when their input and representable range are known. */
export function expressionEvidence(expr: SyntaxNode): ExpressionEvidence | undefined {
  switch (expr.type) {
    case 'prefix_unary_expression':
      return negativeInteger(expr);
    case 'default_expression': {
      const type = expr.childForFieldName('type') ?? expr.firstNamedChild;
      return type?.type === 'predefined_type' &&
        type.text !== 'void' &&
        isCsharpReservedTypeKeyword(type.text)
        ? { type: type.text }
        : undefined;
    }
    case 'typeof_expression': {
      const operand = expr.childForFieldName('type');
      return operand?.type === 'identifier' || operand?.type === 'predefined_type'
        ? { type: '', typeofOperand: operand.text }
        : undefined;
    }
    case 'checked_expression':
    case 'binary_expression':
      return checkedInteger(expr);
    case 'cast_expression':
      return castEvidence(expr);
    case 'array_creation_expression':
      return arrayEvidence(expr);
    case 'member_access_expression': {
      const owner = expr.childForFieldName('expression');
      const name = expr.childForFieldName('name');
      return owner?.type === 'identifier' && name?.type === 'identifier'
        ? { type: owner.text, enumMember: name.text }
        : undefined;
    }
    default:
      return undefined;
  }
}
