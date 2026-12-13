import type { ReferenceSite, SourcePosition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import {
  canonicalName,
  CSHARP_PREDEFINED_TYPE_ALIASES,
  isCsharpReservedTypeKeyword,
} from './identifiers.js';
import { hasImplicitNumericConversion, isCsharpNumericType } from './conversion-rank.js';
import { csharpArraySuffix } from './heritage-type-shape.js';
import { utf8StringLiteral } from './constructor-collections.js';
import { frameworkFieldType } from './constructor-value-names.js';

interface ExpressionType {
  type: string;
  /** A nonzero binary64 literal can round to zero in an explicit float cast. */
  roundsToSingleZero?: true;
  /** Result of converting a binary real constant to decimal, when in range. */
  decimalCast?: 'zero' | 'nonzero';
  sourceCall?: SourcePosition;
  constantValue?: string;
  elementConstants?: NonNullable<ReferenceSite['argumentDetails']>[number]['elementConstants'];
  booleanConstant?: boolean | null;
  constantBranches?: NonNullable<ReferenceSite['argumentDetails']>[number]['constantBranches'];
  stackAllocated?: true;
  invalidReason?: string;
  requiredBuiltin?: string;
  conversion?: NonNullable<ReferenceSite['argumentDetails']>[number]['conversion'];
  variable?: 'writable' | 'readonly';
  lookup?: NonNullable<ReferenceSite['argumentDetails']>[number]['lookup'];
}

const unknown: ExpressionType = { type: '' };

/** Only predefined numeric conversions follow this unboxing, so checked
 * arithmetic cannot select a user-defined operator. */
function unboxedNumericCast(value: ExpressionType): boolean {
  const conversion = value.conversion;
  return (
    conversion?.source === 'object' &&
    conversion.steps.every(({ target, conditional }) => !conditional && isCsharpNumericType(target))
  );
}

function uncheckedConstantCast(node: SyntaxNode, value: ExpressionType): boolean {
  if (value.conversion) return value.conversion.sourceUnchecked === true;
  if (value.constantValue === undefined) return false;
  // Both checked and unchecked share the same syntax nodes. The closest context wins.
  return (
    node.closest(['checked_expression', 'checked_statement'])?.firstChild?.type === 'unchecked'
  );
}

interface DecimalMagnitude {
  /** Decimal places to the left of the point; zero sorts below every nonzero value. */
  places: number;
  significant: string;
}

function decimalMagnitude(text: string): DecimalMagnitude {
  const [mantissa, exponent = '0'] = text.toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = (whole + fraction).replace(/^0+/u, '');
  return {
    places: digits ? digits.length - fraction.length + Number(exponent) : -Infinity,
    significant: digits,
  };
}

function compareMagnitude(left: DecimalMagnitude, right: DecimalMagnitude): number {
  if (left.places !== right.places) return left.places - right.places;
  const length = Math.max(left.significant.length, right.significant.length);
  const a = left.significant.padEnd(length, '0');
  const b = right.significant.padEnd(length, '0');
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

// A tie at half the smallest representable value rounds to zero. A tie
// half a unit above the largest representable value overflows.
const singleLimits = {
  type: 'float',
  zero: decimalMagnitude(`${5n ** 150n}e-150`), // 2^-150
  overflow: decimalMagnitude(((1n << 128n) - (1n << 103n)).toString()),
};
const decimalLimits = {
  type: 'decimal',
  zero: decimalMagnitude('5e-29'),
  overflow: decimalMagnitude('79228162514264337593543950335.5'),
};

// The last single below 5e-29 and its successor are spaced by 2^-118.
// At their midpoint the even successor wins. At the top of decimal's
// range the analogous midpoint rounds up to 2^96, which overflows.
const lastZeroSingle = (5n << 118n) / 10n ** 29n;
const singleDecimalMidpoint = decimalMagnitude(
  String((2n * lastZeroSingle + 1n) * 5n ** 119n) + 'e-119',
);
const singleDecimalOverflow = decimalMagnitude(String((1n << 96n) - (1n << 71n)));

function decimalFromSingle(magnitude: DecimalMagnitude): ExpressionType['decimalCast'] {
  if (compareMagnitude(magnitude, singleDecimalOverflow) >= 0) return undefined;
  return compareMagnitude(magnitude, singleDecimalMidpoint) < 0 ? 'zero' : 'nonzero';
}

function decimalFromDouble(value: number): ExpressionType['decimalCast'] {
  if (value >= 2 ** 96) return undefined;
  // The binary64 representation of 5e-29 lies just below the exact midpoint.
  return value <= 5e-29 ? 'zero' : 'nonzero';
}

function realConstant(type: string, zero: boolean): ExpressionType {
  return zero ? { type, constantValue: '0' } : { type };
}

function realLiteralEvidence(text: string): ExpressionType {
  const suffix = text.slice(-1).toLowerCase();
  const digits = text.replace(/[fmd]$/iu, '').replaceAll('_', '');
  if (suffix === 'f' || suffix === 'm') {
    // Parsing through a binary64 first can round a nonzero single to zero at its midpoint.
    const limits = suffix === 'f' ? singleLimits : decimalLimits;
    const magnitude = decimalMagnitude(digits);
    if (compareMagnitude(magnitude, limits.overflow) >= 0) return unknown;
    const result = realConstant(limits.type, compareMagnitude(magnitude, limits.zero) <= 0);
    if (suffix === 'f') result.decimalCast = decimalFromSingle(magnitude);
    return result;
  }
  const value = Number(digits);
  if (!Number.isFinite(value)) return unknown;
  const result = realConstant('double', value === 0);
  result.decimalCast = decimalFromDouble(value);
  if (value !== 0 && Math.fround(value) === 0) result.roundsToSingleZero = true;
  return result;
}

// A character constant can be widened or explicitly cast to an enum-convertible
// numeric zero even though a char itself never converts implicitly to an enum.
const characterEscapes: Readonly<Record<string, number>> = {
  '0': 0,
  a: 7,
  b: 8,
  e: 27,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  "'": 39,
  '"': 34,
  '\\': 92,
};

function characterLiteralEvidence(text: string): ExpressionType {
  const body = text.slice(1, -1);
  if (body.length === 1) return { type: 'char', constantValue: body.codePointAt(0)?.toString() };
  if (!body.startsWith('\\')) return unknown;
  let code = body.length === 2 ? characterEscapes[body[1]] : undefined;
  if (code === undefined && /^\\(?:x[\da-fA-F]{1,4}|u[\da-fA-F]{4}|U[\da-fA-F]{8})$/u.test(body))
    code = Number.parseInt(body.slice(2), 16);
  return code !== undefined && code <= 0xffff
    ? { type: 'char', constantValue: code.toString() }
    : unknown;
}

const INT_MAX = 2_147_483_647n;
const UINT_MAX = 4_294_967_295n;
const LONG_MAX = 9_223_372_036_854_775_807n;
const ULONG_MAX = (1n << 64n) - 1n;
const integralBits = new Map([
  ['sbyte', 8],
  ['byte', 8],
  ['short', 16],
  ['ushort', 16],
  ['char', 16],
  ['int', 32],
  ['uint', 32],
  // Only fold native integers that fit on both 32-bit and 64-bit targets.
  ['nint', 32],
  ['nuint', 32],
  ['long', 64],
  ['ulong', 64],
]);
const signedTypes = new Set(['sbyte', 'short', 'int', 'long', 'nint']);
const realTypes = new Set(['float', 'double', 'decimal']);

export function integralCast(target: string, value: ExpressionType, wrap = false): ExpressionType {
  const bits = integralBits.get(target);
  if (!bits || !integralBits.has(value.type)) return unknown;
  if (value.constantValue === undefined) {
    // A character expression without a known value may overflow its target.
    return value.type === 'char' && !value.variable ? unknown : { type: target };
  }
  const integer = BigInt(value.constantValue);
  const narrowed = signedTypes.has(target)
    ? BigInt.asIntN(bits, integer)
    : BigInt.asUintN(bits, integer);
  return wrap || narrowed === integer
    ? { type: target, constantValue: narrowed.toString() }
    : unknown;
}

function declaredConstant(target: string, value: ExpressionType): ExpressionType {
  if (target === 'bool') return { type: target, booleanConstant: value.booleanConstant ?? null };
  if (realTypes.has(target) && target === value.type) return value;
  if (realTypes.has(target) && value.constantValue === '0') {
    return value.type === target || hasImplicitNumericConversion(value.type, target)
      ? { type: target, constantValue: '0' }
      : unknown;
  }
  if (!integralBits.has(target)) return { type: target };
  if (value.constantValue === undefined) return unknown;
  const narrow =
    value.type === 'int' &&
    ['sbyte', 'byte', 'short', 'ushort', 'uint', 'nuint', 'ulong'].includes(target);
  if (
    value.type !== target &&
    !hasImplicitNumericConversion(value.type, target) &&
    !narrow &&
    !(value.type === 'long' && target === 'ulong')
  )
    return unknown;
  return integralCast(target, value);
}

function realCast(target: string, value: ExpressionType): ExpressionType {
  if (target === value.type)
    return {
      type: target,
      roundsToSingleZero: value.roundsToSingleZero,
      decimalCast: value.decimalCast,
    };
  if (target === 'double' && value.type === 'float')
    return { type: target, decimalCast: value.decimalCast };
  if (hasImplicitNumericConversion(value.type, target)) return { type: target };
  if (!realTypes.has(value.type)) return unknown;
  // A constant outside the decimal range is a compile-time error. A variable
  // still has a statically known cast type even if conversion can throw.
  if (target === 'decimal' && !value.variable)
    return value.decimalCast ? realConstant(target, value.decimalCast === 'zero') : unknown;
  return realConstant(target, target === 'float' && !!value.roundsToSingleZero);
}

function explicitCast(target: string, value: ExpressionType): ExpressionType {
  if (target === 'object') {
    const boxable = CSHARP_PREDEFINED_TYPE_ALIASES.has(value.type) || value.type === 'null';
    return boxable ? { type: target } : unknown;
  }
  if (isCsharpNumericType(target) && isCsharpNumericType(value.type) && value.constantValue === '0')
    return { type: target, constantValue: '0' };
  if (realTypes.has(target)) return realCast(target, value);
  if (value.variable && realTypes.has(value.type) && integralBits.has(target))
    return { type: target };
  return integralCast(target, value);
}

/** Native integer spellings may name ordinary types in the lexical scope.
 * The binding pass can verify one distinct contextual keyword per argument. */
function requireNativeBuiltin(
  result: ExpressionType,
  names: readonly (string | undefined)[],
): ExpressionType {
  const native = names.filter((name) => name === 'nint' || name === 'nuint');
  if (new Set(native).size > 1) return unknown;
  return native.length ? { ...result, requiredBuiltin: native[0] } : result;
}

function checkedCast(target: string, value: ExpressionType): ExpressionType {
  const result = explicitCast(target, value);
  return result.type
    ? requireNativeBuiltin(result, [target, value.type, value.requiredBuiltin])
    : unknown;
}

function positiveIntegerType(value: bigint, suffix: string): string {
  const isLong = suffix.includes('l');
  const isUnsigned = suffix.includes('u');
  if ((isLong && isUnsigned) || value > LONG_MAX) return 'ulong';
  if (isLong) return 'long';
  if (value > UINT_MAX) return isUnsigned ? 'ulong' : 'long';
  return isUnsigned || value > INT_MAX ? 'uint' : 'int';
}

/** The special int.MinValue and long.MinValue spellings require a directly
 * negated decimal token. Unary minus otherwise promotes uint to long. */
function negativeIntegerType(type: string, value: bigint, token: string, suffix: string): string {
  const decimal = !/^0[xb]/iu.test(token);
  if (decimal && !suffix && value === INT_MAX + 1n) return 'int';
  if (decimal && !suffix.includes('u') && value === LONG_MAX + 1n) return 'long';
  if (type === 'ulong') return '';
  return type === 'uint' ? 'long' : type;
}

function integerLiteralType(text: string, sign = '+'): ExpressionType {
  const suffix = /[ul]{1,2}$/iu.exec(text)?.[0].toLowerCase() ?? '';
  const token = text.slice(0, text.length - suffix.length).replaceAll('_', '');
  let value: bigint;
  try {
    value = BigInt(token);
  } catch {
    return unknown;
  }
  if (value > ULONG_MAX) return unknown;
  let type = positiveIntegerType(value, suffix);
  if (sign === '-') {
    type = negativeIntegerType(type, value, token, suffix);
    if (!type) return unknown;
    value = -value;
  }
  return { type, constantValue: value.toString() };
}

function signedLiteral(node: SyntaxNode): ExpressionType {
  const sign = node.firstChild?.type;
  const operand = lastExpression(node);
  if ((sign !== '-' && sign !== '+') || !operand) return unknown;
  if (operand.type === 'real_literal') return realLiteralEvidence(operand.text);
  return operand.type === 'integer_literal' ? integerLiteralType(operand.text, sign) : unknown;
}

function nameOfOperand(node: SyntaxNode): SyntaxNode | undefined {
  const args = node
    .childForFieldName('arguments')
    ?.namedChildren.filter((c) => c.type === 'argument');
  if (args?.length !== 1) return undefined;
  const parts = args[0].children.filter((child) => child.type !== 'comment');
  return parts.length === 1 && ['identifier', 'member_access_expression'].includes(parts[0].type)
    ? parts[0]
    : undefined;
}

/** Infer a C# argument's static type from literal / constructor
 *  patterns. Returns `''` when the arg has no statically-derivable
 *  type (e.g. identifier — would require full type inference). */
export function inferArgType(argNode: SyntaxNode): string {
  const expr = lastExpression(argNode);
  return expr ? simpleArgumentType(expr) : '';
}

const stringLiterals = new Set(['string_literal', 'verbatim_string_literal', 'raw_string_literal']);

export function hasUtf8LiteralArgument(arg: SyntaxNode): boolean {
  let value = lastExpression(arg);
  while (value?.type === 'parenthesized_expression') value = lastExpression(value);
  return (
    value !== null &&
    stringLiterals.has(value.type) &&
    simpleArgumentType(value) === utf8StringLiteral
  );
}

function simpleArgumentType(expr: SyntaxNode): string {
  switch (expr.type) {
    case 'integer_literal':
      return integerLiteralType(expr.text).type;
    case 'real_literal':
      return realLiteralEvidence(expr.text).type;
    case 'prefix_unary_expression':
      return signedLiteral(expr).type;
    case 'string_literal':
    case 'verbatim_string_literal':
    case 'raw_string_literal':
      return /u8$/iu.test(expr.text) ? utf8StringLiteral : 'string';
    case 'interpolated_string_expression':
      return 'string';
    case 'character_literal':
      return 'char';
    case 'boolean_literal':
      return 'bool';
    case 'null_literal':
      return 'null';
    case 'object_creation_expression': {
      const typeNode = expr.childForFieldName('type');
      return typeNode?.text ?? '';
    }
    default:
      return '';
  }
}

const typeScopes = new Set([
  'class_declaration',
  'record_declaration',
  'struct_declaration',
  'interface_declaration',
]);
const statementScopes = new Set([
  'block',
  'arrow_expression_clause',
  'switch_section',
  'switch_expression_arm',
  'for_statement',
  'while_statement',
  'do_statement',
  'foreach_statement',
  'using_statement',
  'catch_clause',
  'fixed_statement',
]);
function introducesScope(node: SyntaxNode, callableTypes: ReadonlySet<string>): boolean {
  return (
    statementScopes.has(node.type) ||
    callableTypes.has(node.type) ||
    node.type === 'query_expression'
  );
}

function modifier(node: SyntaxNode | null, text: string): boolean {
  return (
    node?.namedChildren.some((child) => child.type === 'modifier' && child.text === text) === true
  );
}

function spelling(type: SyntaxNode | null): string {
  if (!type) return '';
  return type.type === 'implicit_type' ? '' : withoutTypeComments(type.text).trim();
}

function lastExpression(node: SyntaxNode): SyntaxNode | null {
  for (let child = node.lastNamedChild; child; child = child.previousNamedSibling) {
    if (child.type !== 'comment') return child;
  }
  return null;
}

function variableInitializer(declarator: SyntaxNode): SyntaxNode | null {
  const value = lastExpression(declarator);
  return value?.id === declarator.childForFieldName('name')?.id ? null : value;
}

function arrayCreationType(type: SyntaxNode | null): string {
  if (type?.type !== 'array_type') return spelling(type);
  const element = arrayCreationType(type.childForFieldName('type'));
  const rank = type.childForFieldName('rank');
  if (!element || !rank) return '';
  const commas = rank.children.filter((c) => c.type === ',').length;
  return element + '[' + ','.repeat(commas) + ']';
}

// A duplicate includes a method overload group. Its type needs full member lookup.
type LexicalNames = Map<string, SyntaxNode | null>;
function addName(
  names: LexicalNames,
  node: SyntaxNode,
  name = node.childForFieldName('name'),
): void {
  if (!name) return;
  const key = canonicalName(name.text);
  names.set(key, names.has(key) ? null : node);
}

function addStatementNames(names: LexicalNames, node: SyntaxNode): void {
  switch (node.type) {
    case 'tuple_pattern':
    case 'parenthesized_variable_designation':
      for (const name of node.namedChildren)
        if (name.type === 'identifier') addName(names, node, name);
      break;
    case 'variable_declarator':
    case 'catch_declaration':
    case 'declaration_expression':
    case 'declaration_pattern':
    case 'var_pattern':
    case 'recursive_pattern':
    case 'list_pattern':
      addName(names, node);
      break;
  }
}

/** Only a direct pattern captures the governing expression. A nested
 * property or positional pattern receives a different input. */
function patternInput(pattern: SyntaxNode): SyntaxNode | null {
  let owner = pattern.parent;
  while (owner?.type === 'parenthesized_pattern') owner = owner.parent;
  switch (owner?.type) {
    case 'is_pattern_expression':
      return owner.childForFieldName('expression');
    case 'switch_section':
      return owner.parent?.parent?.childForFieldName('value') ?? null;
    case 'switch_expression_arm':
      return owner.parent?.namedChildren.find((child) => child.type !== 'comment') ?? null;
    default:
      return null;
  }
}

/** Declarations in a statement scope. A nested block or callable owns its own names. */
function statementNames(scope: SyntaxNode, callableTypes: ReadonlySet<string>): LexicalNames {
  const names: LexicalNames = new Map();
  const work = [...scope.namedChildren];
  if (scope.type === 'foreach_statement') addName(names, scope, scope.childForFieldName('left'));
  for (let node = work.pop(); node; node = work.pop()) {
    if (node.type === 'local_function_statement') addName(names, node);
    if (introducesScope(node, callableTypes)) continue;
    addStatementNames(names, node);
    for (const child of node.namedChildren) work.push(child);
  }
  return names;
}

/** A query introduces range variables inside its body. The compiler supplies their types. */
function queryNames(query: SyntaxNode): LexicalNames {
  const names: LexicalNames = new Map();
  for (const clause of query.children) {
    switch (clause.type) {
      case 'from_clause':
        addName(names, clause);
        break;
      case 'let_clause':
        addName(names, clause, clause.firstNamedChild);
        break;
      case 'join_clause': {
        const keyword = clause.children.find((child) => child.type === 'in');
        addName(names, clause, keyword?.previousNamedSibling ?? null);
        const into = clause.namedChildren.find((child) => child.type === 'join_into_clause');
        if (into) addName(names, into, into.firstNamedChild);
        break;
      }
      case 'into': {
        const name = clause.nextNamedSibling;
        if (name) addName(names, name, name);
        break;
      }
    }
  }
  return names;
}

/** All type members share a declaration space, including members declared below a use. */
function memberNames(owner: SyntaxNode): LexicalNames {
  const names: LexicalNames = new Map();
  const body = owner.childForFieldName('body');
  for (const member of body?.namedChildren ?? []) {
    if (member.type !== 'field_declaration') {
      addName(names, member);
      continue;
    }
    const variables = member.namedChildren.find((child) => child.type === 'variable_declaration');
    for (const item of variables?.namedChildren ?? []) {
      if (item.type === 'variable_declarator') addName(names, item);
    }
  }
  return names;
}

function addParameters(names: LexicalNames, list: SyntaxNode | null): void {
  if (!list) return;
  if (list.type === 'implicit_parameter') addName(names, list, list);
  for (const parameter of list.namedChildren) {
    if (parameter.type === 'parameter') addName(names, parameter);
    if (parameter.type === 'implicit_parameter') addName(names, parameter, parameter);
  }
  // The grammar puts a params parameter's type and name on the list itself.
  addName(names, list);
}

interface Lookup {
  declaration: SyntaxNode | null;
  staticContext: boolean;
  nestedCallable: boolean;
}

/** A foreach variable becomes visible in its body, after the collection. */
function visibleAt(declaration: SyntaxNode | null, use: SyntaxNode): boolean {
  if (!declaration) return true;
  switch (declaration.type) {
    case 'from_clause':
    case 'let_clause':
    case 'join_into_clause':
    case 'identifier':
      return declaration.endIndex <= use.startIndex;
    case 'join_clause': {
      const equals = declaration.children.find((child) => child.type === 'equals');
      return equals !== undefined && equals.endIndex <= use.startIndex;
    }
  }
  if (declaration.type !== 'foreach_statement') return true;
  const collection = declaration.childForFieldName('right');
  return (
    !collection || use.startIndex < collection.startIndex || use.endIndex > collection.endIndex
  );
}

function unavailableInitializerMember(declaration: SyntaxNode, use: SyntaxNode): boolean {
  const member =
    declaration.type === 'property_declaration' ? declaration : declaration.parent?.parent;
  if (member?.type !== 'field_declaration' && member?.type !== 'property_declaration') return false;
  if (modifier(member, 'static') || modifier(member, 'const')) return false;
  for (
    let ancestor = use.parent;
    ancestor && !typeScopes.has(ancestor.type);
    ancestor = ancestor.parent
  ) {
    if (ancestor.type === 'constructor_initializer' || ancestor.type === 'base_list') return true;
  }
  return false;
}

function parameterEvidence(node: SyntaxNode, binding: Lookup, memberOnly: boolean): ExpressionType {
  if (memberOnly || binding.staticContext) return unknown;
  const byRef = ['ref', 'out', 'in'].some((mode) => modifier(node, mode));
  if (binding.nestedCallable && byRef) return unknown;
  return {
    type: spelling(node.childForFieldName('type')),
    variable: modifier(node, 'in') || modifier(node, 'readonly') ? 'readonly' : 'writable',
  };
}

function propertyEvidence(
  node: SyntaxNode,
  staticContext: boolean,
  memberOnly: boolean,
): ExpressionType {
  const accessors = node.childForFieldName('accessors');
  if (
    accessors &&
    !accessors.namedChildren.some((c) => c.childForFieldName('name')?.text === 'get')
  )
    return unknown;
  const isStatic = modifier(node, 'static');
  return (staticContext && !isStatic) || (memberOnly && isStatic)
    ? unknown
    : { type: spelling(node.childForFieldName('type')) };
}

function binaryRight(left: SyntaxNode, op: string): SyntaxNode | null {
  const parent = left.parent;
  if (parent?.type !== 'binary_expression' || parent.childForFieldName('left')?.id !== left.id)
    return null;
  return parent.children.some((child) => child.type === op)
    ? parent.childForFieldName('right')
    : null;
}

/** The grammar can represent new Box<(int x, int y)>(arg) as two binary
 * expressions. A bare new without arguments or initializer cannot be a valid
 * left operand. Require the complete tuple declarations and invocation shape. */
export function namedTupleConstruction(call: SyntaxNode) {
  const type = call.childForFieldName('type');
  if (!type || call.childForFieldName('arguments') || call.childForFieldName('initializer'))
    return undefined;
  const tuple = binaryRight(call, '<');
  if (tuple?.type !== 'tuple_expression' || !tuple.parent) return undefined;
  const elements = tuple.namedChildren.filter((child) => child.type === 'argument');
  if (
    elements.length < 2 ||
    !elements.every((arg) => arg.firstNamedChild?.type === 'declaration_expression')
  )
    return undefined;
  const right = binaryRight(tuple.parent, '>');
  if (!right?.parent || right.parent.hasError) return undefined;
  if (right.type !== 'parenthesized_expression' && right.type !== 'tuple_expression')
    return undefined;
  const args =
    right.type === 'tuple_expression'
      ? right.namedChildren.filter((child) => child.type === 'argument')
      : [right];
  return { whole: right.parent, type: type.text + '<' + tuple.text + '>', args };
}

const branchTokens = new Set([
  'integer_literal',
  'real_literal',
  'prefix_unary_expression',
  'boolean_literal',
  'character_literal',
  'string_literal',
  'verbatim_string_literal',
  'raw_string_literal',
  'default_expression',
  // An explicit construction has its written type even if its own overload fails.
  // The inner call is resolved separately from the enclosing expression.
  'object_creation_expression',
  'checked_expression',
]);

function unreadableBranchVariable(declaration: SyntaxNode): boolean {
  if (declaration.type === 'parameter') return modifier(declaration, 'out');
  return (
    declaration.type === 'variable_declarator' &&
    declaration.parent?.parent?.type !== 'field_declaration' &&
    !variableInitializer(declaration)
  );
}

function sameBranchType(left: ExpressionType, right: ExpressionType): boolean {
  return Boolean(
    left.type &&
    left.type === right.type &&
    left.type !== 'default' &&
    left.type !== 'null' &&
    !left.requiredBuiltin &&
    !right.requiredBuiltin &&
    !left.constantBranches &&
    !right.constantBranches,
  );
}

function constantArm(node: SyntaxNode, value: ExpressionType): boolean {
  return (
    value.constantValue !== undefined ||
    typeof value.booleanConstant === 'boolean' ||
    node.type === 'real_literal'
  );
}

function switchArmType(left: ExpressionType, right: ExpressionType): ExpressionType {
  if (left.constantValue === undefined || right.constantValue === undefined)
    return { type: left.type };
  return {
    type: left.type,
    constantBranches: [left.constantValue, right.constantValue],
  };
}

const booleanPatterns = new Set(['true', 'false', '_']);

function booleanArm(arm: SyntaxNode) {
  if (arm.type !== 'switch_expression_arm') return undefined;
  const [pattern, value, ...more] = arm.namedChildren.filter((part) => part.type !== 'comment');
  if (!pattern || !value || more.length || !booleanPatterns.has(pattern.text)) return undefined;
  return { pattern: pattern.text, value };
}

const stackElements = new Set([
  'nint',
  'nuint',
  'bool',
  'char',
  'byte',
  'sbyte',
  'short',
  'ushort',
  'int',
  'uint',
  'long',
  'ulong',
  'float',
  'double',
  'decimal',
]);
const restrictedStackScopes = new Set([
  'unsafe_statement',
  'fixed_statement',
  'catch_clause',
  'finally_clause',
  'lambda_expression',
  'anonymous_method_expression',
  'yield_statement',
]);

function directStackArgument(node: SyntaxNode): boolean {
  const list = node.parent?.parent;
  if (
    list?.parent?.type !== 'object_creation_expression' ||
    list.namedChildren.filter((part) => part.type === 'argument').length !== 1 ||
    node.namedChildren.some((part) => part.type === 'initializer_expression')
  )
    return false;
  for (let scope: SyntaxNode | null = list.parent; scope; scope = scope.parent) {
    if (
      restrictedStackScopes.has(scope.type) ||
      modifier(scope, 'unsafe') ||
      modifier(scope, 'async')
    )
      return false;
  }
  return true;
}

/** Truncate the value in its source format before checking the destination
 * range. Decimal literals near a boundary can round across it in binary64. */
function truncatedMagnitude(type: string, literal: string): bigint | undefined {
  const digits = literal.replace(/[fmd]$/iu, '').replaceAll('_', '');
  if (type === 'decimal') {
    const { significant, places } = decimalMagnitude(digits);
    if (places < 0) return 0n;
    // A longer significand can round to a different integer at decimal precision.
    if (places > 20 || significant.length > 28) return;
    return BigInt(significant.slice(0, places).padEnd(places, '0') || '0');
  }
  const value = type === 'float' ? Math.fround(Number(digits)) : Number(digits);
  return Number.isFinite(value) ? BigInt(Math.trunc(value)) : undefined;
}

function integralLiteralCast(node: SyntaxNode, type: string, target: string): ExpressionType {
  let operand = node.childForFieldName('value');
  while (operand?.type === 'parenthesized_expression') operand = lastExpression(operand);
  const signed = operand?.type === 'prefix_unary_expression';
  const negative = signed && operand.firstChild?.type === '-';
  if (signed) operand = lastExpression(operand);
  if (operand?.type !== 'real_literal') return unknown;
  const magnitude = truncatedMagnitude(type, operand.text);
  if (magnitude === undefined) return unknown;
  const integer = negative ? -magnitude : magnitude;
  return checkedCast(target, { type: 'long', constantValue: integer.toString() });
}

function numericCastResult(
  node: SyntaxNode,
  target: string,
  value: ExpressionType,
): ExpressionType | undefined {
  if (
    realTypes.has(value.type) &&
    integralBits.has(target) &&
    !value.variable &&
    value.constantValue !== '0'
  )
    return integralLiteralCast(node, value.type, target);
  // Inspect the closest context at the cast, including an unchecked block
  // or an unchecked expression with parentheses around the conversion.
  if (
    !value.requiredBuiltin &&
    integralBits.has(target) &&
    isCsharpReservedTypeKeyword(target) &&
    uncheckedConstantCast(node, value)
  )
    return integralCast(target, value, true);
  const known = checkedCast(target, value);
  return known.type || (isCsharpNumericType(value.type) && isCsharpNumericType(target))
    ? known
    : undefined;
}

/** Source-local evidence for a constructor argument. Unnameable expressions and
 * bindings that shadow an outer declaration keep their unknown type. */
export class CsharpConstructorArguments {
  private readonly names = new Map<number, LexicalNames>();

  constructor(private readonly callableTypes: ReadonlySet<string>) {}

  argument(arg: SyntaxNode) {
    const value = lastExpression(arg);
    const name = arg.childForFieldName('name');
    const mode = arg.children.find((child) => ['ref', 'out', 'in'].includes(child.type))?.type;
    const evidence = value ? this.expression(value, 0) : unknown;
    const legalMode =
      !mode ||
      evidence.variable === 'writable' ||
      (mode === 'in' && evidence.variable === 'readonly');
    return {
      type: legalMode ? evidence.type : '',
      details: {
        ...(name && { name: canonicalName(name.text) }),
        ...(mode && { mode }),
        ...(legalMode &&
          evidence.constantBranches && { constantBranches: evidence.constantBranches }),
        ...(legalMode && evidence.stackAllocated && { stackAllocated: true as const }),
        ...(evidence.constantValue !== undefined && { constantValue: evidence.constantValue }),
        ...(legalMode &&
          evidence.elementConstants && { elementConstants: evidence.elementConstants }),
        ...(evidence.lookup && !mode && { lookup: evidence.lookup }),
        ...(legalMode && evidence.conversion && { conversion: evidence.conversion }),
        ...(evidence.requiredBuiltin && { requiredBuiltin: evidence.requiredBuiltin }),
        ...(evidence.invalidReason && { invalidReason: evidence.invalidReason }),
      },
    };
  }

  fieldConstant(declarator: SyntaxNode): string | undefined {
    const initializer = variableInitializer(declarator);
    if (!initializer) return undefined;
    const type = spelling(declarator.parent?.childForFieldName('type') ?? null);
    return declaredConstant(type, this.expression(initializer, 0)).constantValue;
  }

  private scopeNames(owner: SyntaxNode): LexicalNames | undefined {
    const cached = this.names.get(owner.id);
    if (cached) return cached;
    const names = this.readNames(owner);
    if (names) this.names.set(owner.id, names);
    return names;
  }

  private readNames(owner: SyntaxNode): LexicalNames | undefined {
    if (this.callableTypes.has(owner.type)) {
      const names: LexicalNames =
        owner.type === 'lambda_expression' ? statementNames(owner, this.callableTypes) : new Map();
      addParameters(names, owner.childForFieldName('parameters'));
      return names;
    }
    if (statementScopes.has(owner.type)) return statementNames(owner, this.callableTypes);
    if (owner.type === 'query_expression') return queryNames(owner);
    if (!typeScopes.has(owner.type)) return undefined;
    const names = memberNames(owner);
    const primary = owner.namedChildren.find((child) => child.type === 'parameter_list');
    const parameters: LexicalNames = new Map();
    addParameters(parameters, primary ?? null);
    for (const [key, node] of parameters) if (!names.has(key)) names.set(key, node);
    return names;
  }

  private lookup(use: SyntaxNode, key: string, memberOnly = false): Lookup | undefined {
    let staticContext = false;
    let nestedCallable = false;
    for (let owner = use.parent; owner; owner = owner.parent) {
      const withinType = typeScopes.has(owner.type);
      if (!memberOnly || withinType) {
        const declaration = this.scopeNames(owner)?.get(key);
        if (declaration !== undefined && visibleAt(declaration, use))
          return { declaration, staticContext, nestedCallable };
      }
      if (withinType) {
        if (memberOnly) break;
        // A nested type can name static members of its containing type.
        staticContext = true;
      }
      if (this.callableTypes.has(owner.type)) {
        staticContext ||= modifier(owner, 'static');
        nestedCallable = true;
      }
    }
    return undefined;
  }

  private binding(use: SyntaxNode, key: string, depth: number, memberOnly = false): ExpressionType {
    const binding = this.lookup(use, key, memberOnly);
    if (!binding) return memberOnly ? unknown : { type: '', lookup: { name: key, kind: 'value' } };
    const node = binding.declaration;
    if (!node) return unknown;
    if (unavailableInitializerMember(node, use))
      return { type: '', invalidReason: 'instance member unavailable in constructor initializer' };
    switch (node.type) {
      case 'parameter':
      case 'parameter_list':
        return parameterEvidence(node, binding, memberOnly);
      case 'property_declaration':
        return propertyEvidence(node, binding.staticContext, memberOnly);
      case 'foreach_statement':
      case 'catch_declaration':
      case 'declaration_expression':
        if (binding.staticContext) return unknown;
        return {
          type: spelling(node.childForFieldName('type')),
          variable: node.type === 'foreach_statement' ? 'readonly' : 'writable',
        };
      case 'tuple_pattern':
        return binding.staticContext ? unknown : this.tupleBinding(node, use, key, depth);
      case 'declaration_pattern':
      case 'var_pattern':
      case 'recursive_pattern':
      case 'list_pattern':
        return this.patternBinding(node, use, binding, depth);
      case 'from_clause':
        return binding.staticContext ? unknown : this.rangeVariable(node, depth);
      case 'variable_declarator':
        return this.variable(node, use, depth, binding, memberOnly);
      default:
        return unknown;
    }
  }

  private patternBinding(
    node: SyntaxNode,
    use: SyntaxNode,
    binding: Lookup,
    depth: number,
  ): ExpressionType {
    if (binding.staticContext || node.endIndex > use.startIndex) return unknown;
    const annotation = node.childForFieldName('type');
    const type = spelling(annotation);
    if (type) return { type, variable: 'writable' };
    const input = patternInput(node);
    if (!input) return unknown;
    const inferred = this.expression(input, depth + 1);
    // A pattern introduces a variable even when the input is a literal.
    if (!inferred.type || inferred.type === 'null' || inferred.type === 'default') return unknown;
    // Recursive and list patterns require a non-null input. A var pattern
    // captures the original type, including a nullable value wrapper.
    const narrowed = node.type === 'recursive_pattern' || node.type === 'list_pattern';
    return {
      type: narrowed ? inferred.type.replace(/\?$/u, '') : inferred.type,
      requiredBuiltin: inferred.requiredBuiltin,
      variable: 'writable',
    };
  }

  private tupleBinding(
    pattern: SyntaxNode,
    use: SyntaxNode,
    key: string,
    depth: number,
  ): ExpressionType {
    const declaration = pattern.parent;
    if (declaration?.type !== 'variable_declarator' || declaration.endIndex > use.startIndex)
      return unknown;
    const tuple = variableInitializer(declaration);
    if (tuple?.type !== 'tuple_expression') return unknown;
    const names = pattern.namedChildren.filter((node) => node.type !== 'comment');
    if (!names.every((n) => n.type === 'identifier' || n.type === 'discard')) return unknown;
    const values = tuple.namedChildren
      .filter((node) => node.type === 'argument')
      .map((arg) => {
        const value = lastExpression(arg);
        return value ? this.expression(value, depth + 1) : unknown;
      });
    if (
      values.length !== names.length ||
      values.some((v) => !v.type || v.type === 'null' || v.type === 'default' || v.requiredBuiltin)
    )
      return unknown;
    const selected = values[names.findIndex((n) => canonicalName(n.text) === key)];
    return selected ? { type: selected.type, variable: 'writable' } : unknown;
  }

  private rangeVariable(clause: SyntaxNode, depth: number): ExpressionType {
    const query = clause.parent?.namedChildren.filter((n) => n.type !== 'comment');
    if (
      query?.length !== 2 ||
      query[1].type !== 'select_clause' ||
      clause.childForFieldName('type')
    )
      return unknown;
    const source = lastExpression(clause);
    if (!source) return unknown;
    const input = this.expression(source, depth + 1);
    const array = csharpArraySuffix(input.type);
    if (
      input.requiredBuiltin ||
      array?.ranks.length !== 1 ||
      array.ranks[0] !== '[]' ||
      !isCsharpReservedTypeKeyword(array.element)
    )
      return unknown;
    return { type: '', lookup: { kind: 'sequence', name: 'Select', inputType: input.type } };
  }

  private variable(
    node: SyntaxNode,
    use: SyntaxNode,
    depth: number,
    binding: Lookup,
    memberOnly: boolean,
  ): ExpressionType {
    const declaration = node.parent;
    if (!declaration) return unknown;
    const statement = declaration.parent;
    const field = statement?.type === 'field_declaration';
    const constant = modifier(statement, 'const');
    const isStatic = constant || (field && modifier(statement, 'static'));
    if ((binding.staticContext && !isStatic) || (memberOnly && isStatic)) return unknown;
    if (!field && node.endIndex > use.startIndex) return unknown;
    const annotation = declaration.childForFieldName('type');
    if (annotation?.type === 'ref_type')
      return this.referenceLocal(node, annotation, depth, binding.nestedCallable);
    const type = spelling(annotation);
    if (constant || annotation?.type === 'implicit_type')
      return this.initializedVariable(node, type, constant, depth);
    return { type, variable: modifier(statement, 'readonly') ? 'readonly' : 'writable' };
  }

  private referenceLocal(
    node: SyntaxNode,
    annotation: SyntaxNode,
    depth: number,
    captured: boolean,
  ): ExpressionType {
    const initializer = variableInitializer(node);
    if (captured || initializer?.type !== 'ref_expression') return unknown;
    const target = lastExpression(initializer);
    if (!target) return unknown;
    const value = this.expression(target, depth + 1);
    const declared = spelling(annotation.childForFieldName('type'));
    const readonly = annotation.children.some((c) => c.type === 'readonly');
    if (!value.variable || !value.type || (declared && declared !== value.type)) return unknown;
    if (!readonly && value.variable !== 'writable') return unknown;
    return { type: value.type, variable: readonly ? 'readonly' : 'writable' };
  }

  private initializedVariable(
    node: SyntaxNode,
    type: string,
    constant: boolean,
    depth: number,
  ): ExpressionType {
    const value = variableInitializer(node);
    if (!value) return unknown;
    const initializer = this.expression(value, depth + 1);
    const inferred = constant ? declaredConstant(type, initializer) : initializer;
    if (inferred.type === 'null' || inferred.type === 'default') return unknown;
    return {
      type: inferred.type,
      constantValue: constant ? inferred.constantValue : undefined,
      booleanConstant: constant ? inferred.booleanConstant : undefined,
      requiredBuiltin: initializer.requiredBuiltin,
      conversion: inferred.conversion,
      sourceCall: inferred.sourceCall,
      lookup: inferred.conversion ? inferred.lookup : undefined,
      variable: constant ? undefined : 'writable',
    };
  }

  private expression(node: SyntaxNode, depth: number): ExpressionType {
    if (depth > 12 || node.hasError) return unknown;
    switch (node.type) {
      case 'identifier':
        return this.binding(node, canonicalName(node.text), depth);
      case 'boolean_literal':
        return { type: 'bool', booleanConstant: node.text === 'true' };
      case 'checked_expression':
        return this.checked(node, depth);
      case 'conditional_expression':
        return this.conditional(node, depth);
      case 'switch_expression':
        return this.booleanSwitch(node, depth);
      case 'stackalloc_expression':
        return this.stackAllocation(node, depth);
      case 'integer_literal':
        return integerLiteralType(node.text);
      case 'prefix_unary_expression':
        return signedLiteral(node);
      case 'parenthesized_expression': {
        const inside = lastExpression(node);
        return inside ? this.expression(inside, depth + 1) : unknown;
      }
      case 'character_literal':
        return characterLiteralEvidence(node.text);
      case 'real_literal':
        return realLiteralEvidence(node.text);
      case 'cast_expression':
      case 'as_expression':
        return this.cast(node, depth);
      case 'object_creation_expression':
        return {
          type: simpleArgumentType(node),
          sourceCall: {
            startLine: node.startPosition.row + 1,
            startCol: node.startPosition.column,
          },
        };
      case 'declaration_expression':
        return { type: spelling(node.childForFieldName('type')), variable: 'writable' };
      case 'default_expression': {
        const type = spelling(node.childForFieldName('type'));
        return {
          type: type || 'default',
          ...(isCsharpNumericType(type) && { constantValue: '0' }),
          ...(type === 'bool' && { booleanConstant: false }),
        };
      }
      case 'array_creation_expression':
        return { type: arrayCreationType(node.childForFieldName('type')) };
      case 'implicit_array_creation_expression':
        return this.implicitArray(node, depth);
      case 'tuple_expression':
        return this.tuple(node, depth);
      case 'invocation_expression':
        return this.invocation(node, depth);
      case 'member_access_expression':
        return this.member(node, depth);
      default:
        return { type: simpleArgumentType(node) };
    }
  }

  private cast(node: SyntaxNode, depth: number): ExpressionType {
    const conditional = node.type === 'as_expression';
    const target = spelling(node.childForFieldName(conditional ? 'right' : 'type'));
    const operand = node.childForFieldName(conditional ? 'left' : 'value');
    if (!target || !operand) return unknown;
    const value = this.expression(operand, depth + 1);
    if (value.invalidReason) return value;
    if (!value.type && !value.lookup && !value.conversion) return unknown;
    const known =
      conditional || value.conversion ? undefined : numericCastResult(node, target, value);
    if (known) return known;
    const original = value.conversion;
    const sourceVariable = value.variable ? true : undefined;
    return {
      type: '',
      lookup: value.lookup,
      requiredBuiltin: value.requiredBuiltin,
      conversion: {
        source: original?.source ?? value.type,
        sourceInteger: original ? original.sourceInteger : value.constantValue,
        ...(uncheckedConstantCast(node, value) && { sourceUnchecked: true as const }),
        sourceVariable: original ? original.sourceVariable : sourceVariable,
        sourceCall: original?.sourceCall ?? value.sourceCall,
        steps: [...(original?.steps ?? []), { target, ...(conditional && { conditional: true }) }],
      },
    };
  }

  private branchValue(node: SyntaxNode, depth: number): ExpressionType {
    if (depth > 12 || node.hasError) return unknown;
    if (node.type === 'parenthesized_expression') {
      const inside = lastExpression(node);
      return inside ? this.branchValue(inside, depth + 1) : unknown;
    }
    if (node.type === 'identifier') {
      const declaration = this.lookup(node, canonicalName(node.text))?.declaration;
      if (!declaration || unreadableBranchVariable(declaration)) return unknown;
    } else if (node.type === 'cast_expression') {
      const source = node.childForFieldName('value');
      const value = source && this.branchValue(source, depth + 1);
      if (!value || !(value.type || unboxedNumericCast(value))) return unknown;
    } else if (!branchTokens.has(node.type)) {
      return unknown;
    }
    return this.expression(node, depth + 1);
  }

  private checked(node: SyntaxNode, depth: number): ExpressionType {
    const inner = lastExpression(node);
    if (!inner) return unknown;
    const value = this.branchValue(inner, depth + 1);
    if (value.conversion && unboxedNumericCast(value))
      return requireNativeBuiltin(
        value,
        value.conversion.steps.map((step) => step.target),
      );
    // Checked user-defined conversions can select a different operator.
    return value.type || value.invalidReason || value.conversion?.sourceUnchecked ? value : unknown;
  }

  private conditional(node: SyntaxNode, depth: number): ExpressionType {
    const condition = node.childForFieldName('condition');
    const yes = node.childForFieldName('consequence');
    const no = node.childForFieldName('alternative');
    if (!condition || !yes || !no) return unknown;
    const test = this.branchValue(condition, depth + 1);
    if (test.type !== 'bool' || test.booleanConstant === null) return unknown;
    const left = this.branchValue(yes, depth + 1);
    const right = this.branchValue(no, depth + 1);
    if (!sameBranchType(left, right)) return unknown;
    if (test.booleanConstant !== undefined && constantArm(yes, left) && constantArm(no, right)) {
      const chosen = test.booleanConstant ? left : right;
      return {
        type: chosen.type,
        constantValue: chosen.constantValue,
        booleanConstant: chosen.booleanConstant,
      };
    }
    return { type: left.type };
  }

  private booleanSwitch(node: SyntaxNode, depth: number): ExpressionType {
    const [input, first, second, ...extra] = node.namedChildren.filter(
      (child) => child.type !== 'comment',
    );
    if (
      extra.length ||
      !input ||
      !first ||
      !second ||
      this.branchValue(input, depth + 1).type !== 'bool'
    )
      return unknown;
    const left = booleanArm(first);
    const right = booleanArm(second);
    if (!left || !right || left.pattern === '_' || left.pattern === right.pattern) return unknown;
    const yes = this.branchValue(left.value, depth + 1);
    const no = this.branchValue(right.value, depth + 1);
    return sameBranchType(yes, no) ? switchArmType(yes, no) : unknown;
  }

  private stackAllocation(node: SyntaxNode, depth: number): ExpressionType {
    if (!directStackArgument(node)) return unknown;
    const array = node.childForFieldName('type');
    const element = spelling(array?.childForFieldName('type') ?? null);
    const rank = array?.childForFieldName('rank');
    const count = rank?.namedChildren.filter((part) => part.type !== 'comment');
    if (!stackElements.has(element) || count?.length !== 1 || rank?.text.includes(','))
      return unknown;
    const size = this.expression(count[0], depth + 1);
    if (size.type !== 'int' || size.constantValue === undefined) return unknown;
    if (BigInt(size.constantValue) < 0n)
      return { type: '', invalidReason: 'negative stack allocation size' };
    return requireNativeBuiltin({ type: `global::System.Span<${element}>`, stackAllocated: true }, [
      element,
    ]);
  }

  private implicitArray(node: SyntaxNode, depth: number): ExpressionType {
    const values = node.namedChildren.find((child) => child.type === 'initializer_expression');
    const types = values?.namedChildren
      .filter((c) => c.type !== 'comment')
      .map((item) => this.expression(item, depth + 1).type);
    const first = types?.[0];
    if (!first || first === 'null' || first === 'default' || types?.some((t) => t !== first))
      return unknown;
    const rank = node.children.filter((child) => child.type === ',').length;
    return { type: first + '[' + ','.repeat(rank) + ']' };
  }

  private tuple(node: SyntaxNode, depth: number): ExpressionType {
    const elements = node.namedChildren
      .filter((c) => c.type === 'argument')
      .map((entry) => {
        const value = lastExpression(entry);
        return value ? this.expression(value, depth + 1) : unknown;
      });
    if (
      elements.some((e) => !e.type || e.type === 'null' || e.type === 'default' || e.invalidReason)
    )
      return unknown;
    const constants = elements.map((e) => e.elementConstants ?? e.constantValue ?? null);
    return {
      type: '(' + elements.map((e) => e.type).join(',') + ')',
      ...(constants.some((value) => value !== null) && { elementConstants: constants }),
    };
  }

  private invocation(node: SyntaxNode, depth: number): ExpressionType {
    // nameof is a contextual keyword. A declared callable of that name wins.
    const fn = node.childForFieldName('function');
    if (fn?.type !== 'identifier') return unknown;
    const name = canonicalName(fn.text);
    const binding = this.lookup(fn, name);
    const operand = fn.text === 'nameof' && !binding ? nameOfOperand(node) : undefined;
    if (operand) {
      const value = this.expression(operand, depth + 1);
      const inputType =
        !value.requiredBuiltin && isCsharpReservedTypeKeyword(value.type) ? value.type : undefined;
      return { type: '', lookup: { name, kind: 'call', fallbackType: 'string', inputType } };
    }
    if (node.childForFieldName('arguments')?.namedChildren.some((arg) => arg.type === 'argument'))
      return unknown;
    if (!binding) return { type: '', lookup: { name, kind: 'call' } };
    const method = binding.declaration;
    if (
      !method ||
      !['method_declaration', 'local_function_statement'].includes(method.type) ||
      (binding.staticContext && !modifier(method, 'static')) ||
      method.childForFieldName('type_parameters') ||
      method.childForFieldName('parameters')?.namedChildren.some((p) => p.type !== 'comment')
    )
      return unknown;
    return {
      type: spelling(method.childForFieldName('returns') ?? method.childForFieldName('type')),
    };
  }

  private qualifiedMember(receiver: SyntaxNode, name: SyntaxNode): ExpressionType {
    if (receiver.type === 'predefined_type') {
      const field = frameworkFieldType(receiver.text, canonicalName(name.text));
      return field ? { type: field } : unknown;
    }
    let root: SyntaxNode | null = receiver;
    while (root?.type === 'member_access_expression') {
      if (root.childForFieldName('name')?.type !== 'identifier') return unknown;
      root = root.childForFieldName('expression');
    }
    if (root?.type !== 'alias_qualified_name') {
      if (root?.type !== 'identifier') return unknown;
      const binding = this.lookup(receiver, canonicalName(root.text));
      if (binding && !typeScopes.has(binding.declaration?.type ?? '')) return unknown;
    }
    return {
      type: '',
      lookup: { name: canonicalName(name.text), kind: 'value', qualifier: receiver.text },
    };
  }

  private member(node: SyntaxNode, depth: number): ExpressionType {
    const receiver = node.childForFieldName('expression');
    const name = node.childForFieldName('name');
    if (!receiver || !name) return unknown;
    if (receiver.type === 'this') return this.binding(node, canonicalName(name.text), depth, true);
    if (receiver.type !== 'identifier') return this.qualifiedMember(receiver, name);
    const qualifier = canonicalName(receiver.text);
    const binding = this.lookup(node, qualifier);
    if (!binding || typeScopes.has(binding.declaration?.type ?? ''))
      return { type: '', lookup: { name: canonicalName(name.text), kind: 'value', qualifier } };
    const target = binding.declaration;
    const members = target?.childForFieldName('body');
    if (
      target?.type === 'enum_declaration' &&
      members?.namedChildren.some(
        (member) =>
          member.type === 'enum_member_declaration' &&
          canonicalName(member.childForFieldName('name')?.text ?? '') === canonicalName(name.text),
      )
    ) {
      return { type: receiver.text };
    }
    return unknown;
  }
}
