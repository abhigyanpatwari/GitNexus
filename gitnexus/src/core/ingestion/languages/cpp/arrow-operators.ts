import type { SymbolDefinition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** What "operator->" of a class returns, as written, e.g. "const T*". */
export interface CppArrowOperator {
  /** Empty if the declaration cannot be read. */
  readonly type: string;
  /** Declared with a trailing const, so a const object can use it. */
  readonly onConst: boolean;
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
  const { type, onConst, startLine, startCol } = value as Partial<CppArrowOperator>;
  return (
    typeof type === 'string' &&
    typeof onConst === 'boolean' &&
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

function readArrowOperator(name: SyntaxNode): CppArrowOperator {
  const fn = name.parent;
  const unread = { type: '', onConst: false, startLine: 0, startCol: 0 };
  if (fn?.type !== 'function_declarator') return unread;
  let member = fn.parent;
  let pointers = '';
  for (; member?.type === 'pointer_declarator'; member = member.parent) pointers += '*';
  const type = member?.childForFieldName('type');
  if (!type || member?.parent?.type !== 'field_declaration_list') return unread;
  const isConst = (node: SyntaxNode) => node.type === 'type_qualifier' && node.text === 'const';
  const { row, column } = member.startPosition;
  return {
    type: (member.children.some(isConst) ? 'const ' : '') + type.text + pointers,
    onConst: fn.children.some(isConst),
    startLine: row + 1,
    startCol: column,
  };
}

function enclosingClass(node: SyntaxNode) {
  let body = node.parent;
  while (body && body.type !== 'field_declaration_list') body = body.parent;
  return body?.parent;
}

export function captureCppArrowOperators(root: SyntaxNode, filePath: string): void {
  const facts: Record<string, CppArrowOperator[]> = {};
  const names = /\boperator\s*->/.test(root.text) ? root.descendantsOfType('operator_name') : [];
  for (const name of names) {
    const owner = name.text.replace(/\s/g, '') === 'operator->' && enclosingClass(name);
    if (!owner) continue;
    const { row, column } = owner.startPosition;
    const key = `${row + 1}:${column}`;
    facts[key] = [...(facts[key] ?? []), readArrowOperator(name)];
  }
  setCppArrowOperators(filePath, facts);
}
