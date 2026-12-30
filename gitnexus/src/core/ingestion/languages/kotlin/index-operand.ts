import type { IndexOperand, NameClaimResult } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexOnlyElementType } from '../../type-extractors/shared.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { extractTemplateArguments } from '../../utils/template-arguments.js';
import {
  declaredKotlinIndexKey,
  kotlinIndexClass,
  kotlinIndexEnum,
  returnedKotlinParameter,
  unboundedKotlinParameter,
} from './index-operators.js';
import { isKotlinOrdinaryGetter } from './capture-side-channel.js';
import { canonicalName } from './identifiers.js';

const SIGNS = new Set(['+', '-']);
const NON_NOMINAL_KEYS = new Set(['Nothing?', 'IntRange', '<function>']);

export interface KotlinIndexFacts {
  evidence?: typeof kotlinIndexOperand;
  readonly ordinaryGetters: string[];
}

// These platform packages supply no alternative get for the standard receivers below.
const STANDARD_INDEX_IMPORTS = new Set([
  'kotlin',
  'kotlin.collections',
  'java.lang',
  'java.time',
  'java.util',
]);

export function recordKotlinIndexFact(
  facts: KotlinIndexFacts,
  tag: string,
  node: SyntaxNode,
): void {
  if (
    tag === 'import.statement' &&
    node.namedChildren.some((child) => child.type === 'wildcard_import') &&
    !STANDARD_INDEX_IMPORTS.has(
      node.namedChildren.find((child) => child.type === 'identifier')?.text,
    )
  ) {
    // An external wildcard can make an otherwise unseen extension get available.
    facts.evidence = undefined;
  }
  if (tag !== 'declaration.function' || node.type !== 'function_declaration') return;
  const name = node.namedChildren.find((child) => child.type === 'simple_identifier');
  if (name?.text !== 'get' || node.children.some((child) => child.type === '.')) return;
  facts.ordinaryGetters.push(`${name.startPosition.row + 1}:${name.startPosition.column}`);
}

const INDEX_LITERAL_TYPES: Readonly<Record<string, string>> = {
  integer_literal: 'integer',
  hex_literal: 'integer',
  bin_literal: 'integer',
  long_literal: 'Long',
  string_literal: 'String',
  line_string_literal: 'String',
  multi_line_string_literal: 'String',
  character_literal: 'Char',
  boolean_literal: 'Boolean',
  null_literal: 'Nothing?',
};

const NUMERIC_LITERALS = new Set([
  'integer_literal',
  'hex_literal',
  'bin_literal',
  'long_literal',
  'real_literal',
]);

function kotlinIndexExpression(expression: SyntaxNode): SyntaxNode {
  while (expression.type === 'parenthesized_expression' && expression.namedChildCount === 1)
    expression = expression.firstNamedChild;
  return expression;
}

const INTEGER_WIDTHS = new Map([
  ['Byte', 8],
  ['Short', 16],
  ['Int', 32],
  ['Long', 64],
]);
function integerKey(node: SyntaxNode, negative: boolean): string | undefined {
  if (node.type === 'long_literal') return 'Long';
  const unsigned = node.type === 'unsigned_literal';
  if (!unsigned && !NUMERIC_LITERALS.has(node.type)) return;
  if (node.type === 'real_literal') return;
  if (unsigned && /l$/i.test(node.text)) return 'ULong';
  return integerWidth(node.text, negative, unsigned);
}

function integerWidth(spelling: string, negative: boolean, unsigned: boolean): string | undefined {
  const digits = spelling.replaceAll('_', '').replace(/u$/i, '');
  if (!/^(?:0[xX][\da-fA-F]+|0[bB][01]+|\d+)$/.test(digits)) return;
  const significant = digits.replace(/^(?:0[xXbB])?0*/, '');
  if (significant.length > 64) return '<overflow>';
  const prefix = /^(0[xXbB])/.exec(digits)?.[1] ?? '';
  const n = BigInt(prefix + (significant || '0')) * (negative ? -1n : 1n);
  for (const width of INTEGER_WIDTHS.values()) {
    if ((unsigned ? BigInt.asUintN(width, n) : BigInt.asIntN(width, n)) === n)
      return (unsigned ? 'unsigned' : 'integer') + width;
  }
  return '<overflow>';
}

export function kotlinIndexOperand(
  subscript: SyntaxNode,
  declaredValue?: (node: SyntaxNode) => string | undefined,
): IndexOperand | undefined {
  const operands = subscript.lastNamedChild?.namedChildren.filter((child) => !child.isExtra);
  if (operands?.length !== 1) return undefined;
  let operand = kotlinIndexExpression(operands[0]);
  let negative = false;
  if (operand.type === 'prefix_expression' && SIGNS.has(operand.firstChild?.text)) {
    negative = operand.firstChild.text === '-';
    operand = kotlinIndexExpression(operand.firstNamedChild);
    // Unary +/- may promote a narrow value or be overloaded by user code.
    if (!NUMERIC_LITERALS.has(operand.type)) return undefined;
  }
  return kotlinOperandValue(operand, negative, declaredValue);
}

function kotlinOperandValue(
  operand: SyntaxNode,
  negative: boolean,
  declaredValue?: (node: SyntaxNode) => string | undefined,
): IndexOperand | undefined {
  const declared = declaredValue?.(operand);
  if (declared) return { kind: 'literal', value: declared };
  if (operand.type === 'simple_identifier') {
    return { kind: 'binding', value: canonicalName(operand.text) };
  }
  const integer = integerKey(operand, negative);
  if (integer) return { kind: 'literal', value: integer };
  if (operand.type === 'lambda_literal' || operand.type === 'callable_reference')
    return { kind: 'literal', value: '<function>' };
  if (operand.type === 'real_literal') {
    return { kind: 'literal', value: /f$/i.test(operand.text) ? 'Float' : 'Double' };
  }
  if (
    operand.type === 'range_expression' &&
    operand.namedChildren.every((n) => n.type === 'integer_literal')
  ) {
    return { kind: 'literal', value: 'IntRange' };
  }
  const value = INDEX_LITERAL_TYPES[operand.type];
  return value === undefined ? undefined : { kind: 'literal', value };
}

const LITERAL_INTEGER_TARGETS = new Set(['Byte', 'Short', 'Int', 'Long']);
const UNSIGNED_INTEGER_TARGETS = new Set(['UByte', 'UShort', 'UInt', 'ULong']);
const STANDARD_KEYS = new Set([
  ...LITERAL_INTEGER_TARGETS,
  ...UNSIGNED_INTEGER_TARGETS,
  'Boolean',
  'Char',
  'String',
  'Float',
  'Double',
]);
const NON_INT_KEYS = new Set([...STANDARD_KEYS, 'Nothing?', 'IntRange', 'unsigned']);
NON_INT_KEYS.delete('Int');
const KOTLIN_CONTAINER =
  /^(kotlin(?:\.collections)?\.)?(Array|List|MutableList|ArrayList|Map|MutableMap|HashMap|LinkedHashMap|Pair|Triple)\s*</;

type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;

function incompatibleNominalKey(
  expected: string,
  nullable: boolean,
  value: string,
  via: IndexRoute,
): boolean {
  const ctx = via.declarationContext;
  if (!ctx) return false;
  if (unboundedKotlinParameter(expected, ctx.scope, via) || returnedKotlinParameter(expected, via))
    return (
      STANDARD_KEYS.has(value) ||
      /^(integer|unsigned)\d+$/.test(value) ||
      value.startsWith('<class>.') ||
      value.startsWith('<enum>.') ||
      NON_NOMINAL_KEYS.has(value)
    );
  const owner = kotlinIndexClass(expected, via);
  if (!owner) return false;
  if (value === 'Nothing?') return !nullable;
  if (value.startsWith('<enum>.')) return value.slice(7) !== expected;
  if (value.startsWith('<class>.')) {
    const name = value.slice(8);
    if (name === expected) return false;
    return kotlinIndexEnum(owner) || kotlinIndexEnum(kotlinIndexClass(name, via));
  }
  return (
    STANDARD_KEYS.has(value) ||
    /^(integer|unsigned)\d+$/.test(value) ||
    value === '<function>' ||
    value === 'IntRange' ||
    value.startsWith('<parameter>.')
  );
}

function incompatibleMapKey(spelling: string, value: string, via: IndexRoute): boolean {
  const match = /^(?:kotlin\.)?(\w+)(\?)?$/.exec(spelling.trim());
  const expected = match?.[1];
  if (!expected) return false;
  if (
    expected === 'Nothing' &&
    match[2] &&
    (spelling.trim().startsWith('kotlin.') || !via.hasDeclaration?.(expected))
  )
    return value !== 'Nothing?' && value !== 'Nothing';
  if (!STANDARD_KEYS.has(expected)) return incompatibleNominalKey(expected, !!match[2], value, via);
  if (via.hasDeclaration?.(expected)) return false;
  if (value === 'Nothing?') return !match[2];
  const literal = /^(integer|unsigned)(\d+)$/.exec(value);
  if (literal) {
    const unsigned = expected.startsWith('U');
    const width = INTEGER_WIDTHS.get(unsigned ? expected.slice(1) : expected);
    return (
      width === undefined || unsigned !== (literal[1] === 'unsigned') || Number(literal[2]) > width
    );
  }
  return (
    value === '<function>' ||
    value.startsWith('<parameter>.') ||
    value.startsWith('<class>.') ||
    value.startsWith('<enum>.') ||
    value === 'IntRange' ||
    value === '<overflow>' ||
    (STANDARD_KEYS.has(value) && expected !== value)
  );
}

function maySupplyExtensionGet(claim: NameClaimResult): boolean {
  if (claim.status === 'blocked' || claim.bindings.length === 0) return true;
  return claim.bindings.some((binding) => !isKotlinOrdinaryGetter(binding.def));
}

function standardKotlinContainer(
  written: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
) {
  if (via.hasDeclaration?.('get', maySupplyExtensionGet)) return undefined;
  const match = KOTLIN_CONTAINER.exec(written);
  if (!match || via.hasDeclaration?.('kotlin')) return undefined;
  if (!match[1] && via.hasDeclaration?.(match[2])) return undefined;
  return match;
}

function kotlinKeyValue(
  key: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): string | undefined {
  if (key.startsWith('<run>.')) {
    if (via.hasDeclaration?.('run')) return;
    key = key.slice(6);
  }
  if (!key.startsWith('<conversion>.')) return key.replace(/^kotlin\./, '');
  const [, source, target] = key.split('.');
  if (!via.hasDeclaration?.(source) && !via.hasDeclaration?.(target)) return target;
}

function incompatibleKotlinKey(
  container: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  const key = via.operand;
  if (key === undefined) return false;
  // A matching extension operator get can add a key type even to kotlin.Array.
  const written = container.trim();
  const match = standardKotlinContainer(written, via);
  if (!match) {
    if (via.hasDeclaration?.('get', maySupplyExtensionGet)) return false;
    const parameter = declaredKotlinIndexKey(written, via);
    const value = kotlinKeyValue(key.value, via);
    return !!parameter && value !== undefined && incompatibleMapKey(parameter, value, via);
  }
  if (match[2] === 'Pair' || match[2] === 'Triple') return true;
  const value = kotlinKeyValue(key.value, via);
  if (!value) return false;
  if (key.kind === 'type' && via.hasDeclaration?.(value)) return false;
  if (!match[2].endsWith('Map')) {
    if (value.startsWith('integer')) return value === 'integer64';
    return (
      value.startsWith('unsigned') ||
      value.startsWith('<parameter>.') ||
      value.startsWith('<class>.') ||
      value.startsWith('<enum>.') ||
      value === '<overflow>' ||
      value === '<function>' ||
      NON_INT_KEYS.has(value)
    );
  }
  const expected = extractTemplateArguments(written)?.[0];
  return expected !== undefined && incompatibleMapKey(expected, value, via);
}

export function kotlinElementType(type: string, via: ElementAccessRoute): string | undefined {
  if (via.kind === 'index' && !via.operandChecked && incompatibleKotlinKey(type, via)) {
    return via.rejectOperand?.();
  }
  return indexOnlyElementType(type, via);
}

/** Follow standard collection arguments during validation, including an
 * inner List<T> whose complete spelling does not name a workspace class. */
export function kotlinIndexValidationElementType(
  type: string,
  via: ElementAccessRoute,
): string | undefined {
  if (via.kind !== 'index') return undefined;
  const written = type.trim();
  if (incompatibleKotlinKey(written, via)) return via.rejectOperand?.();
  const match = standardKotlinContainer(written, via);
  if (!match) return undefined;
  return extractTemplateArguments(written)?.[match[2].endsWith('Map') ? 1 : 0];
}
