import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { integerLiteralValue, splitIntegerLiteral } from './integer-literal.js';

const maximumInteger = 2n ** 63n - 1n;
const maximumUnsigned = 2n ** 64n - 1n;
const maximumInt = 2n ** 31n - 1n;

function literalLimit(digits: string, suffix: string): bigint {
  // A well-formed size-suffixed literal has its written value. Its width
  // matters for arithmetic that may wrap, handled by boundedArithmetic.
  // Non-decimal spellings can select an unsigned type without a u suffix.
  return /u/i.test(suffix) || digits.startsWith('0') ? maximumUnsigned : maximumInteger;
}

function numberValue(node: SyntaxNode): bigint | undefined {
  const literal = splitIntegerLiteral(node.text.replaceAll("'", ''));
  if (!literal) return undefined;
  const value = integerLiteralValue(literal.digits);
  return value !== undefined && value <= literalLimit(literal.digits, literal.suffix)
    ? value
    : undefined;
}

/** Evaluate non-negative integral expressions without assuming a target width.
 * A referenced constant may itself have a literal initializer, never a recursive lookup. */
function literalValue(
  node: SyntaxNode | null,
  depth: number,
  allowNames: boolean,
): bigint | undefined {
  if (!node || depth >= 24 || node.hasError) return undefined;
  const read = (child: SyntaxNode | null) => literalValue(child, depth + 1, allowNames);
  switch (node.type) {
    case 'true':
      return 1n;
    case 'false':
      return 0n;
    case 'number_literal':
      return numberValue(node);
    case 'identifier': {
      const value = allowNames ? declaredConstantBoolean(node) : undefined;
      return value === undefined ? undefined : BigInt(value);
    }
    case 'parenthesized_expression':
      return read(node.namedChildren.find((child) => !child.isExtra) ?? null);
    case 'conditional_expression': {
      const condition = read(node.childForFieldName('condition'));
      if (condition === undefined) return;
      return read(node.childForFieldName(condition ? 'consequence' : 'alternative'));
    }
    case 'binary_expression':
      return binaryValue(node, read);
    case 'unary_expression': {
      if (node.childForFieldName('operator')?.text !== '!') return;
      const operand = read(node.childForFieldName('argument'));
      return operand === undefined ? undefined : BigInt(!operand);
    }
  }
}

/** Only the actual operand can widen an operation. A long long inside a
 * comparison, for example, still produces a bool that promotes to int. */
function wideSignedOperand(operand: SyntaxNode | null): boolean {
  if (operand?.type !== 'number_literal') return false;
  return /(?:ll|LL)$/u.test(operand.text) || (numberValue(operand) ?? 0n) > maximumInt;
}

/** Keep the portable unsigned bound. For signed decimal arithmetic the
 * provider models a 32-bit int and cannot assume long is wider. */
function boundedArithmetic(node: SyntaxNode, result: bigint): bigint | undefined {
  if (result <= 0xffffn) return result;
  if (result > maximumInteger) return undefined;
  // Unsuffixed hexadecimal, octal and binary literals can also be unsigned.
  const signed = node
    .descendantsOfType('number_literal')
    .every((literal) => /^(?:0|[1-9][0-9']*)[lL]{0,2}$/u.test(literal.text));
  if (!signed) return undefined;
  if (result <= maximumInt) return result;
  return wideSignedOperand(node.childForFieldName('left')) ||
    wideSignedOperand(node.childForFieldName('right'))
    ? result
    : undefined;
}

function integerSum(node: SyntaxNode, left: bigint, right: bigint): bigint | undefined {
  if (left === 0n || right === 0n) return left + right;
  return boundedArithmetic(node, left + right);
}

function binaryValue(
  node: SyntaxNode,
  read: (child: SyntaxNode | null) => bigint | undefined,
): bigint | undefined {
  const op = node.childForFieldName('operator')?.text;
  const left = read(node.childForFieldName('left'));
  if (left === undefined) return undefined;
  if (op === '&&' && !left) return 0n;
  if (op === '||' && left) return 1n;
  const right = read(node.childForFieldName('right'));
  if (right === undefined) return undefined;
  switch (op) {
    case '+':
      return integerSum(node, left, right);
    case '-':
      return left >= right ? left - right : undefined;
    case '*':
      if (left === 1n || right === 1n) return left * right;
      return boundedArithmetic(node, left * right);
    case '/':
      return right === 0n ? undefined : left / right;
    case '%':
      return right === 0n ? undefined : left % right;
    case '&':
      return left & right;
    case '|':
      return left | right;
    case '^':
      return left ^ right;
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
    case '||':
      return BigInt(Boolean(right));
    default:
      return undefined;
  }
}

function literalBoolean(condition: SyntaxNode, allowNames = false): boolean | undefined {
  const value = literalValue(condition, 0, allowNames);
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

/** Unscoped enumerators are injected into their enclosing scope. The
 * enumerator's identifier is a name field, not a declarator. */
function enumeratorOwner(name: SyntaxNode): SyntaxNode | undefined {
  const entry = name.parent;
  if (entry?.type !== 'enumerator' || entry.childForFieldName('name')?.id !== name.id) return;
  const specifier = entry.parent?.parent;
  if (specifier?.type !== 'enum_specifier') return;
  if (specifier.children.some((c) => c.type === 'class' || c.type === 'struct')) return;
  const parent = specifier.parent;
  return parent?.type === 'field_declaration' || parent?.type === 'declaration'
    ? (parent.parent ?? undefined)
    : (parent ?? undefined);
}

function visibleEnumerator(names: readonly SyntaxNode[], use: SyntaxNode) {
  const values = new Map<number, SyntaxNode>();
  for (const name of names) {
    if (name.endIndex > use.startIndex) continue;
    const owner = enumeratorOwner(name);
    if (owner && name.parent) values.set(owner.id, name.parent);
  }
  let insideMemberScope = true;
  for (let scope = use.parent; scope; scope = scope.parent) {
    const entry = values.get(scope.id);
    const memberScope = scope.type === 'field_declaration_list';
    if (entry) return { entry, directMember: insideMemberScope && memberScope };
    if (memberScope) insideMemberScope = false;
  }
  return undefined;
}

/** A conversion template's own parameters hide class enumerators and
 * namespace constants. A sibling template's parameters are out of scope. */
function isTemplateParameter(use: SyntaxNode): boolean {
  for (let scope = use.parent; scope; scope = scope.parent) {
    if (scope.type !== 'template_declaration') continue;
    const params = scope.childForFieldName('parameters');
    if (
      params?.namedChildren.some(
        (param) => param.childForFieldName('declarator')?.text === use.text,
      )
    ) {
      return true;
    }
  }
  return false;
}

/** A visible member enumerator hides a namespace constant. Otherwise
 * require a unique namespace-scope boolean with a literal initializer. */
function declaredConstantBoolean(condition: SyntaxNode): boolean | undefined {
  if (condition.type !== 'identifier' || isTemplateParameter(condition)) return undefined;
  const names = condition.tree.rootNode
    .descendantsOfType(['identifier', 'field_identifier'])
    .filter((name) => name.text === condition.text);
  const declarators = names.filter(
    (name) => name.parent?.childForFieldName('declarator')?.id === name.id,
  );
  const enumerator = visibleEnumerator(names, condition);
  if (enumerator) {
    // A template parameter or member can hide an outer enumerator.
    if (!enumerator.directMember && declarators.length) return undefined;
    const value = enumerator.entry.childForFieldName('value');
    return value && !enumerator.entry.hasError ? literalBoolean(value) : undefined;
  }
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
  return literalBoolean(condition, true);
}
