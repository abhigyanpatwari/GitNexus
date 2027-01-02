import type { SymbolDefinition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { withoutTypeComments } from '../../utils/type-parameters.js';
import {
  cppMethodQualifiers,
  cppObjectCanBind,
  cppObjectNoWorse,
  isCppImplicitObject,
  type CppImplicitObject,
} from './implicit-object.js';

/** What "operator->" of a class returns, e.g. "const T*". The qualifiers come first. */
export interface CppArrowOperator {
  /** Empty if the declaration cannot be read. */
  readonly type: string;
  /** Its trailing const, volatile, & or &&, which decide the objects that can use it. */
  readonly object: CppImplicitObject;
  /** It has a "requires" clause. */
  readonly isConstrained?: true;
  readonly startLine: number;
  readonly startCol: number;
}
export type CppArrowOperators = Record<string, readonly CppArrowOperator[]>;

/** By file and the start of the class. */
const operatorsByFile = new Map<string, CppArrowOperators>();

export function clearCppArrowOperators(): void {
  operatorsByFile.clear();
}

export function cppArrowOperatorFacts(filePath: string): CppArrowOperators | undefined {
  return operatorsByFile.get(filePath);
}

export function cppArrowOperators({
  filePath,
  declarationRange: at,
}: SymbolDefinition): readonly CppArrowOperator[] {
  return (at && operatorsByFile.get(filePath)?.[`${at.startLine}:${at.startCol}`]) || [];
}

function isArrowOperator(value: unknown): value is CppArrowOperator {
  if (!value || typeof value !== 'object') return false;
  const { type, object, isConstrained, startLine, startCol } = value as Partial<CppArrowOperator>;
  return (
    typeof type === 'string' &&
    (isConstrained === undefined || isConstrained) &&
    isCppImplicitObject(object) &&
    typeof startLine === 'number' &&
    typeof startCol === 'number'
  );
}

export function setCppArrowOperators(filePath: string, facts?: CppArrowOperators): void {
  operatorsByFile.delete(filePath);
  if (!facts || typeof facts !== 'object') return;
  const lists = Object.values(facts);
  if (lists.length && lists.every((list) => Array.isArray(list) && list.every(isArrowOperator)))
    operatorsByFile.set(filePath, facts);
}

/** The operator that an arrow on the object calls. */
export function selectCppArrowOperator(
  operators: readonly CppArrowOperator[],
  receiver: CppImplicitObject,
): CppArrowOperator | undefined {
  const viable = operators.filter(({ object }) => cppObjectCanBind(object, receiver));
  const isBetter = ({ object: left }: CppArrowOperator, { object: right }: CppArrowOperator) =>
    cppObjectNoWorse(left, right, receiver) && !cppObjectNoWorse(right, left, receiver);
  const best = viable.find((operator) => !viable.some((other) => isBetter(other, operator)));
  if (!best) return operators[0];
  // A "requires" clause can remove one of them, and then another one is called.
  const isOpen = viable.some(
    (other) =>
      other.type !== best.type &&
      (best.isConstrained || (other.isConstrained && !isBetter(best, other))),
  );
  return isOpen ? { ...best, type: '' } : best;
}

const REFERENCE_DECLARATOR = /^(?:abstract_)?reference_declarator$/;

/** The * or & that a declarator adds to the type. */
function declaratorSuffix({ type, text }: SyntaxNode) {
  if (REFERENCE_DECLARATOR.test(type)) return text.startsWith('&&') ? '&&' : '&';
  return type.endsWith('pointer_declarator') ? '*' : '';
}

/** The type after "->", as in "auto operator->() const -> const T*". */
function trailingType(fn: SyntaxNode) {
  const trailing = fn.namedChildren.find(({ type }) => type === 'trailing_return_type');
  const written = trailing?.namedChildren.find(({ type }) => type === 'type_descriptor');
  if (!written) return;
  let suffix = '';
  let layer = written.childForFieldName('declarator');
  while (layer) {
    suffix += declaratorSuffix(layer);
    layer = layer.namedChildren.find(({ type }) => type.startsWith('abstract_')) ?? null;
  }
  return { written, suffix };
}

function readArrowOperator(name: SyntaxNode): CppArrowOperator {
  const fn = name.parent;
  const unread = { type: '', object: { cv: 'none' as const }, startLine: 0, startCol: 0 };
  if (fn?.type !== 'function_declarator') return unread;
  let member = fn.parent;
  let suffix = '';
  while (member && /^(?:pointer|reference)_declarator$/.test(member.type)) {
    suffix = declaratorSuffix(member) + suffix;
    member = member.parent;
  }
  const owner = member?.parent?.type === 'template_declaration' ? member.parent : member;
  if (!member || owner?.parent?.type !== 'field_declaration_list') return unread;
  const result = trailingType(fn) ?? { written: member, suffix };
  const type = result.written.childForFieldName('type');
  const { row, column } = member.startPosition;
  const isRead = type && type.type !== 'placeholder_type_specifier';
  const qualifiers = result.written.children.filter((node) => node.type === 'type_qualifier');
  const cv = qualifiers.flatMap(({ text }) =>
    /^(?:const|volatile)$/.test(text) ? text + ' ' : [],
  );
  const isConstrained = [fn, member, owner].some((node) =>
    node.namedChildren.some((child) => child.type === 'requires_clause'),
  );
  return {
    type: isRead ? cv.join('') + type.text + result.suffix : '',
    object: cppMethodQualifiers(fn),
    ...(isConstrained && { isConstrained: true as const }),
    startLine: row + 1,
    startCol: column,
  };
}

const NO_DECLARATION =
  /^(?:using_declaration|compound_statement|qualified_identifier|field_expression)$/;

/** The class that declares the operator. A using-declaration or a call only names one. */
function declaringClass(node: SyntaxNode) {
  let body = node.parent;
  while (body && body.type !== 'field_declaration_list') {
    if (NO_DECLARATION.test(body.type)) return;
    body = body.parent;
  }
  return body?.parent;
}

export function captureCppArrowOperators(root: SyntaxNode, filePath: string): void {
  const facts: Record<string, CppArrowOperator[]> = {};
  // A comment can stand before the arrow.
  const mayDeclare = /\boperator\s*(?:->|\/[*/])/.test(root.text);
  const names = mayDeclare ? root.descendantsOfType('operator_name') : [];
  for (const name of names) {
    const isArrow = withoutTypeComments(name.text).replace(/\s/g, '') === 'operator->';
    const owner = isArrow && declaringClass(name);
    if (!owner) continue;
    const { row, column } = owner.startPosition;
    const key = `${row + 1}:${column}`;
    facts[key] = [...(facts[key] ?? []), readArrowOperator(name)];
  }
  setCppArrowOperators(filePath, facts);
}
