import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { integerLiteralValue, splitIntegerLiteral } from './integer-literal.js';

const maximumInteger = 2n ** 63n - 1n;
const maximumUnsigned = 2n ** 64n - 1n;

function literalLimit(digits: string, suffix: string): bigint {
  // The size suffix depends on the target. Other non-decimal literals
  // can use unsigned long long even without an explicit unsigned suffix.
  if (/z/i.test(suffix)) return 32767n;
  return /u/i.test(suffix) || digits.startsWith('0') ? maximumUnsigned : maximumInteger;
}

/** Non-negative literals are exact even when their C++ type varies by
 * target. Keep arithmetic independent of integer width and signedness. */
function literalValue(node: SyntaxNode | null, depth = 0): bigint | undefined {
  if (!node || depth >= 24) return undefined;
  if (node.type === 'true') return 1n;
  if (node.type === 'false') return 0n;
  if (node.type === 'number_literal') {
    const literal = splitIntegerLiteral(node.text.replaceAll("'", ''));
    if (!literal) return undefined;
    const value = integerLiteralValue(literal.digits);
    return value !== undefined && value <= literalLimit(literal.digits, literal.suffix)
      ? value
      : undefined;
  }
  if (node.type === 'parenthesized_expression') {
    const inner = node.namedChildren.find((child) => !child.isExtra);
    return literalValue(inner ?? null, depth + 1);
  }
  if (node.type === 'binary_expression') return binaryValue(node, depth + 1);
  if (node.type !== 'unary_expression' || node.childForFieldName('operator')?.text !== '!') return;
  const operand = literalValue(node.childForFieldName('argument'), depth + 1);
  return operand === undefined ? undefined : BigInt(!operand);
}

/** Signed overflow is forbidden in a constant expression. Unsigned addition
 * can wrap, so keep a potentially unsigned sum only when no width can wrap it. */
function integerSum(node: SyntaxNode, left: bigint, right: bigint): bigint | undefined {
  const sum = left + right;
  if (left === 0n || right === 0n || sum <= 0xffffn) return sum;
  if (sum > maximumInteger) return undefined;
  // Unsuffixed hexadecimal, octal and binary literals can also be unsigned.
  const signed = node
    .descendantsOfType('number_literal')
    .every((literal) => /^(?:0|[1-9][0-9']*)[lL]{0,2}$/u.test(literal.text));
  return signed ? sum : undefined;
}

function binaryValue(node: SyntaxNode, depth: number): bigint | undefined {
  const left = literalValue(node.childForFieldName('left'), depth);
  const right = literalValue(node.childForFieldName('right'), depth);
  if (left === undefined || right === undefined) return undefined;
  switch (node.childForFieldName('operator')?.text) {
    case '+':
      return integerSum(node, left, right);
    case '-':
      return left >= right ? left - right : undefined;
    case '==':
      return BigInt(left === right);
    case '!=':
      return BigInt(left !== right);
    case '<':
      return BigInt(left < right);
    case '<=':
      return BigInt(left <= right);
    case '>':
      return BigInt(left > right);
    case '>=':
      return BigInt(left >= right);
    case '&&':
      return BigInt(Boolean(left && right));
    case '||':
      return BigInt(Boolean(left || right));
    default:
      return undefined;
  }
}

function literalBoolean(condition: SyntaxNode): boolean | undefined {
  const value = literalValue(condition);
  // A converted constant expression cannot narrow to bool.
  if (value === 0n) return false;
  if (value === 1n) return true;
  return undefined;
}

/** A namespace-scope `constexpr bool` or `const bool` declaration. */
function isConstantBooleanDeclaration(declaration: SyntaxNode | null): declaration is SyntaxNode {
  if (declaration?.type !== 'declaration') return false;
  const scope = declaration.parent;
  const atNamespaceScope =
    scope?.type === 'translation_unit' ||
    (scope?.type === 'declaration_list' && scope.parent?.type === 'namespace_definition');
  return (
    atNamespaceScope &&
    declaration.childForFieldName('type')?.text === 'bool' &&
    declaration.namedChildren.some(
      (child) =>
        child.type === 'type_qualifier' && (child.text === 'constexpr' || child.text === 'const'),
    )
  );
}

/** Whether `use` sits inside the scope that `declaration` was written in, after it. */
function isDeclaredBefore(declaration: SyntaxNode, use: SyntaxNode): boolean {
  if (declaration.endIndex > use.startIndex) return false;
  for (let scope = use.parent; scope !== null; scope = scope.parent) {
    if (scope.id === declaration.parent?.id) return true;
  }
  return false;
}

/**
 * The value of a named condition that the file itself proves: a namespace-scope
 * `constexpr bool` (or `const bool`) initialized with a literal, declared once
 * in the file before the use. Any other declaration of the name (a shadowing
 * constant, a template parameter, a member) leaves the value unknown.
 */
function declaredConstantBoolean(condition: SyntaxNode): boolean | undefined {
  if (condition.type !== 'identifier') return undefined;
  const declarators = condition.tree.rootNode
    .descendantsOfType(['identifier', 'field_identifier'])
    .filter(
      (name) =>
        name.text === condition.text &&
        name.parent?.childForFieldName('declarator')?.id === name.id,
    );
  const initializer = declarators.length === 1 ? declarators[0].parent : null;
  if (initializer?.type !== 'init_declarator') return undefined;
  const declaration = initializer.parent;
  if (!isConstantBooleanDeclaration(declaration) || !isDeclaredBefore(declaration, condition)) {
    return undefined;
  }
  const value = initializer.childForFieldName('value');
  return value === null ? undefined : literalBoolean(value);
}

// A dependent explicit-specifier stays conservative until its value is known.
export function hasExplicitSpecifier(node: SyntaxNode): boolean | undefined {
  const specifier = node.namedChildren.find(
    (child) => child.type === 'explicit_function_specifier',
  );
  if (!specifier) return false;
  const condition = specifier.namedChildren.find((child) => !child.isExtra);
  if (!condition) return true;
  // A general constant expression needs the declaration's compilation context.
  return literalBoolean(condition) ?? declaredConstantBoolean(condition);
}
