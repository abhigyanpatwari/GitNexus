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
  readonly firstComma?: number;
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
  const comma = tokens.children.find((child) => child.type === ',');
  return {
    path: rustVisibilityTokens(macro),
    tokens: tokens.text,
    origin: tokens.startPosition,
    ...(comma && { firstComma: comma.startIndex - tokens.startIndex }),
  };
}

/** Parse only after the registry and the matched arm establish an evaluation contract. */
export function rustArgumentList(input: RustMacroInput, standard?: string): SyntaxNode | undefined {
  const end = standard === 'matches' ? input.firstComma : input.tokens.length - 1;
  if (end === undefined) return;
  const content = input.tokens.slice(1, end);
  // Parentheses give comma-separated fragments expression grammar, regardless
  // of the invocation delimiter. vec! also accepts array repeat syntax.
  const source = standard === 'vec' ? '[' + content + '];' : '(' + content + ');';
  const root = parseMacroSource(source);
  if (!root.hasError) return root.firstNamedChild?.firstNamedChild ?? undefined;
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

/** Incomplete expression evidence for a wildcard or rest pattern. */
export function isRustPatternCall(call: SyntaxNode): boolean {
  const args = call.childForFieldName('arguments');
  const method = call.childForFieldName('function')?.type === 'field_expression';
  return (
    args?.namedChildren.some((arg) => arg.text === '_' || (!method && arg.text === '..')) ?? false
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
