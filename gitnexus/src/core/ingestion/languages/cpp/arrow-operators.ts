import type { SymbolDefinition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** What "operator->" of a class returns, e.g. "const T*". The qualifiers come first. */
export interface CppArrowOperator {
  /** Empty if the declaration cannot be read. */
  readonly type: string;
  /** Declared with a trailing const, so a const object can use it. */
  readonly onConst: boolean;
  /** Declared with a trailing & or &&, which restricts the category of the object. */
  readonly onRef?: '&' | '&&';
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
  const { type, onConst, onRef, startLine, startCol } = value as Partial<CppArrowOperator>;
  return (
    typeof type === 'string' &&
    typeof onConst === 'boolean' &&
    (onRef === undefined || onRef === '&' || onRef === '&&') &&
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

/** The object before an arrow. */
export interface CppArrowReceiver {
  readonly isConst: boolean;
  /** The result of a call, and not an object that has a name or is returned by reference. */
  readonly isTemporary: boolean;
}

/** The operator that an arrow on the object calls. */
export function selectCppArrowOperator(
  operators: readonly CppArrowOperator[],
  object: CppArrowReceiver,
): CppArrowOperator | undefined {
  const viable = operators.filter(({ onConst, onRef }) => {
    if (object.isConst && !onConst) return false;
    return object.isTemporary ? onRef !== '&' || onConst : onRef !== '&&';
  });
  return (
    viable.find(({ onRef }) => onRef === '&&') ??
    viable.find(({ onConst }) => onConst === object.isConst) ??
    viable[0] ??
    operators[0]
  );
}

const isConst = (node: SyntaxNode) => node.type === 'type_qualifier' && node.text === 'const';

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
  const unread = { type: '', onConst: false, startLine: 0, startCol: 0 };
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
  const ref = fn.children.find((node) => node.type === 'ref_qualifier')?.text;
  return {
    type: isRead ? cv.join('') + type.text + result.suffix : '',
    onConst: fn.children.some(isConst),
    ...((ref === '&' || ref === '&&') && { onRef: ref }),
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
