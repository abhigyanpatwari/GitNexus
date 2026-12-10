import type { Capture, NameClaim } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { getRustParser } from './query.js';

import { rustVisibilityTokens } from './visibility.js';

export function parseMacroSource(text: string): SyntaxNode {
  return parseSourceSafe(getRustParser(), text, undefined, {
    bufferSize: getTreeSitterBufferSize(text),
  }).rootNode;
}

export interface RustMacroInput {
  readonly path: string;
  readonly tokens: string;
  readonly origin: { readonly row: number; readonly column: number };
  /** The offset of each comma that is a direct child of the token tree, in string indices. One
   * inside a nested delimiter belongs to a token tree of its own and is not listed. */
  readonly commas?: readonly number[];
}

/** Only resolved source calls inside the argument tokens belong to the enclosing statement.
 * A closure or async block among the tokens is not entered when evaluation builds its value
 * (`isEvaluatedIn`), so no call inside its body resolves at a position in this range. */
export function macroArgumentRange(node: SyntaxNode) {
  if (node.type !== 'macro_invocation') return;
  const tokens = node.namedChildren.find((child) => child.type === 'token_tree');
  if (tokens)
    return [
      tokens.startPosition.row + 1,
      tokens.startPosition.column,
      tokens.endPosition.row + 1,
      tokens.endPosition.column,
    ] as const;
}

/** The path an invocation names, as written. */
export const rustMacroPath = (invocation: SyntaxNode): string | undefined => {
  const macro = invocation.childForFieldName('macro');
  return macro ? rustVisibilityTokens(macro) : undefined;
};

/** The block an invocation is a statement of (`m!(..);`, `m! { .. }` with or without a `;`). Such a
 * statement can expand to items, which are in scope in the whole block. A trailing `m!(..)` without
 * `;`, a `let` initializer and an argument are expression positions, where rustc accepts no item. */
export function rustStatementBlock(invocation: SyntaxNode): SyntaxNode | undefined {
  const parent = invocation.parent;
  if (parent?.type === 'expression_statement')
    return parent.parent?.type === 'block' ? parent.parent : undefined;
  const braced =
    invocation.namedChildren.find((child) => child.type === 'token_tree')?.text[0] === '{';
  return parent?.type === 'block' && braced ? parent : undefined;
}

/** Keep source coordinates across worker and parse-cache boundaries. */
export function rustMacroInput(
  invocation: SyntaxNode,
  template = false,
): RustMacroInput | undefined {
  const macro = invocation.childForFieldName('macro');
  const tokens = invocation.namedChildren.find((child) => child.type === 'token_tree');
  if (
    !macro ||
    !tokens ||
    (!template && !tokens.namedChildren.some((child) => child.type === 'token_tree'))
  )
    return;
  const commas = tokens.children
    .filter((child) => child.type === ',')
    .map((comma) => comma.startIndex - tokens.startIndex);
  return {
    path: rustVisibilityTokens(macro),
    tokens: tokens.text,
    origin: tokens.startPosition,
    ...(commas.length > 0 && { commas }),
  };
}

/** Parentheses give comma-separated fragments expression grammar, regardless
 * of the invocation delimiter. vec! also accepts array repeat syntax. */
function parseArguments(content: string, standard?: string): SyntaxNode | undefined {
  const source = standard === 'vec' ? '[' + content + '];' : '(' + content + ');';
  const root = parseMacroSource(source);
  if (!root.hasError) return root.firstNamedChild?.firstNamedChild ?? undefined;
}

/** Parse only after the registry and the matched arm establish an evaluation contract. */
export function rustArgumentList(input: RustMacroInput, standard?: string): SyntaxNode | undefined {
  if (standard !== 'matches') return parseArguments(input.tokens.slice(1, -1), standard);
  // The scrutinee of matches! ends at the first comma that follows a complete expression. A comma
  // between the generic arguments of a turbofish or a qualified path, or between closure
  // parameters, is a direct child of the token tree too; the text before it is no expression.
  for (const comma of input.commas ?? []) {
    const scrutinee = parseArguments(input.tokens.slice(1, comma));
    if (scrutinee) return scrutinee;
  }
}

/** Names active at one point in a separately parsed argument. */
export function rustBoundAt(
  node: SyntaxNode,
  claims: ReadonlyMap<number, readonly NameClaim[]>,
  inherited: ReadonlySet<string>,
): ReadonlySet<string> {
  if (!claims.size) return inherited;
  const names = new Set(inherited);
  const position = node.startPosition;
  for (let scope: SyntaxNode | null = node; scope; scope = scope.parent) {
    for (const claim of claims.get(scope.id) ?? []) {
      const after = claim.availableFrom;
      if (
        !after ||
        after.startLine < position.row + 1 ||
        (after.startLine === position.row + 1 && after.startCol <= position.column)
      )
        names.add(claim.name);
    }
  }
  return names;
}

// The expressions a destructuring assignment target is written with (`(a, Point(b, ..)) = v`).
const TARGET_PARTS = new Set([
  'tuple_expression',
  'array_expression',
  'parenthesized_expression',
  'call_expression',
  'arguments',
  'struct_expression',
  'field_initializer_list',
  'field_initializer',
  'base_field_initializer',
]);

/** Whether `node` is written where a pattern stands: in the target of an assignment, the only
 * place the expression grammar takes `_` and a rest `..` for what they are in a pattern. */
function inAssignmentTarget(node: SyntaxNode): boolean {
  let child = node;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'assignment_expression')
      return parent.childForFieldName('left')?.id === child.id;
    if (!TARGET_PARTS.has(parent.type)) return false;
    child = parent;
  }
  return false;
}

/** A call written as a pattern. `_` is no expression, so a call with one in its arguments is
 * evidence of a pattern; `..` is the full range, a valid argument, and rests only in a target. */
export function isRustPatternCall(call: SyntaxNode): boolean {
  const args = call.childForFieldName('arguments');
  const method = call.childForFieldName('function')?.type === 'field_expression';
  if (args?.namedChildren.some((arg) => arg.text === '_')) return true;
  return (
    !method &&
    args?.namedChildren.some((arg) => arg.text === '..') === true &&
    inAssignmentTarget(call)
  );
}

/** The leftmost name of a receiver expression: `item` in `item.owner.save()`. */
export function rustReceiverRoot(receiver: SyntaxNode): string {
  let node = receiver;
  while (node.firstNamedChild !== null) node = node.firstNamedChild;
  return node.text;
}

/** Move a capture from parsed-argument coordinates back to the invocation's. */
export function offsetRustCapture(
  capture: Capture,
  { row, column }: RustMacroInput['origin'],
): Capture {
  const { startLine, startCol, endLine, endCol } = capture.range;
  return {
    ...capture,
    range: {
      startLine: startLine + row,
      startCol: startLine === 1 ? startCol + column : startCol,
      endLine: endLine + row,
      endCol: endLine === 1 ? endCol + column : endCol,
    },
  };
}
