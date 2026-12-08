import type { IndexOperand, NameClaimResult } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { indexOnlyElementType } from '../../type-extractors/shared.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { extractTemplateArguments } from '../../utils/template-arguments.js';
import { isKotlinOrdinaryGetter } from './capture-side-channel.js';
import { canonicalName } from './identifiers.js';

export interface KotlinIndexFacts {
  evidence?: typeof kotlinIndexOperand;
  readonly ordinaryGetters: string[];
}

export function recordKotlinIndexFact(
  facts: KotlinIndexFacts,
  tag: string,
  node: SyntaxNode,
): void {
  if (
    tag === 'import.statement' &&
    node.namedChildren.some((child) => child.type === 'wildcard_import')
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
  const literal = expression.firstNamedChild;
  if (expression.type !== 'prefix_expression' || !literal || !NUMERIC_LITERALS.has(literal.type))
    return expression;
  const sign = expression.firstChild?.text;
  return sign === '-' || sign === '+' ? literal : expression;
}

export function kotlinIndexOperand(subscript: SyntaxNode): IndexOperand | undefined {
  const argumentsNode = subscript.lastNamedChild;
  const operands = argumentsNode?.namedChildren.filter((child) => !child.isExtra);
  if (operands?.length !== 1) return undefined;
  const operand = kotlinIndexExpression(operands[0]);
  if (operand.type === 'simple_identifier') {
    return { kind: 'binding', value: canonicalName(operand.text) };
  }
  if (operand.type === 'unsigned_literal') {
    return { kind: 'literal', value: /l$/i.test(operand.text) ? 'ULong' : 'unsigned' };
  }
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
  /^(kotlin(?:\.collections)?\.)?(Array|List|MutableList|ArrayList|Map|MutableMap|HashMap|LinkedHashMap)\s*</;

function incompatibleMapKey(
  args: string,
  value: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  const expected = /^(?:kotlin\.)?(\w+)\s*,/.exec(args.trimStart())?.[1];
  if (!STANDARD_KEYS.has(expected) || via.hasDeclaration?.(expected)) return false;
  if (value === 'integer') return !LITERAL_INTEGER_TARGETS.has(expected);
  if (value === 'unsigned') return !UNSIGNED_INTEGER_TARGETS.has(expected);
  // A key type spelled without `?` does not admit the null literal.
  return value === 'Nothing?' || (STANDARD_KEYS.has(value) && expected !== value);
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

function incompatibleKotlinKey(
  container: string,
  via: Extract<ElementAccessRoute, { kind: 'index' }>,
): boolean {
  const key = via.operand;
  if (key === undefined) return false;
  // A matching extension operator get can add a key type even to kotlin.Array.
  const written = container.trim();
  const match = standardKotlinContainer(written, via);
  if (!match) return false;
  const value = key.value.replace(/^kotlin\./, '');
  if (key.kind === 'type' && via.hasDeclaration?.(value)) return false;
  if (!match[2].endsWith('Map')) return NON_INT_KEYS.has(value);
  return incompatibleMapKey(written.slice(match[0].length), value, via);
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
