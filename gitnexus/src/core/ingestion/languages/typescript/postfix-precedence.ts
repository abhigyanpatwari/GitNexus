import type Parser from 'tree-sitter';
import { jsCachedTreeMatchesGrammar } from '../javascript/grammar.js';
import type { Change } from './syntax-recovery.js';

/** A prefix operator or a preceding binary operator applies to the result of
 * the generic call. Parenthesized callees already have an explicit boundary. */
function genericCallHead(node: Parser.SyntaxNode) {
  let head: Parser.SyntaxNode | null = node;
  while (head) {
    if (head.type === 'instantiation_expression')
      return typeQueryOperand(head.childForFieldName('type_arguments')) ?? head;
    if (head.type === 'binary_expression') head = head.childForFieldName('right');
    else if (head.type === 'unary_expression') head = head.childForFieldName('argument');
    else if (head.type === 'await_expression')
      head = head.namedChildren.find((n) => !n.isExtra) ?? null;
    else break;
  }
  return head;
}

/** Include the entire postfix chain so that !, subsequent calls and
 * property accesses still bind more tightly than the preceding operator. */
function genericCallEnd(call: Parser.SyntaxNode) {
  let inner = call;
  for (let outer = call.parent; outer; outer = outer.parent) {
    if (
      outer.type !== 'non_null_expression' &&
      outer.childForFieldName('object')?.id !== inner.id &&
      outer.childForFieldName('function')?.id !== inner.id
    )
      break;
    inner = outer;
  }
  return inner.endIndex;
}

/** For a < typeof f<T>() the grammar can insert a missing '>' after
 * the type query. A real a<typeof f<T>>() has a complete outer list. */
function typeQueryOperand(args: Parser.SyntaxNode | null) {
  if (!args?.hasError || !args.lastChild?.isMissing || args.lastChild.type !== '>') return;
  const types = args.namedChildren.filter((node) => !node.isExtra);
  if (types.length !== 1) return;
  let query: Parser.SyntaxNode | null = types[0];
  while (query?.type === 'lookup_type') query = query.firstNamedChild;
  if (query?.type === 'type_query') return query.namedChildren.find((node) => !node.isExtra);
}

/** An indexed operand with multiple type arguments can split at the comma.
 * The left and right comparisons must frame a complete argument list. */
function splitCallArguments(node: Parser.SyntaxNode) {
  const left = node.parent;
  if (
    left?.childForFieldName('operator')?.type !== '<' ||
    left.parent?.type !== 'sequence_expression'
  )
    return;
  let right = left.nextNamedSibling;
  while (right && (right.isExtra || right.type === 'identifier')) right = right.nextNamedSibling;
  if (right?.childForFieldName('operator')?.type !== '>') return;
  let args = right.childForFieldName('right');
  while (args && args.type !== 'parenthesized_expression') {
    args =
      args.childForFieldName('left') ??
      args.childForFieldName('object') ??
      args.childForFieldName('function');
  }
  return args;
}

function validComparisonType(node: Parser.SyntaxNode | null) {
  let value = node;
  while (value?.type === 'parenthesized_expression') value = value.firstNamedChild;
  if (value?.type !== 'binary_expression') return true;
  const operator = value.childForFieldName('operator')?.type;
  return (
    operator === '&' ||
    operator === '|' ||
    operator === '<' ||
    operator === '>>' ||
    operator === '>>>'
  );
}

/** In a < f<T | U>(x) the grammar can split both '<' tokens into
 * comparisons. Only a type argument list can accept a trailing comma
 * immediately before '>'. Require the projected call at the original span. */
function comparisonCallee(close: Parser.SyntaxNode) {
  const expr = close.parent;
  if (expr?.type !== 'binary_expression') return;
  const call = expr.childForFieldName('right');
  if (call?.type !== 'parenthesized_expression') return;
  let left = expr.childForFieldName('left');
  const parent = expr.parent;
  if (parent?.type === 'arrow_function') left = parent.parent?.parent ?? null;
  else if (parent?.type === 'binary_expression') {
    const op = parent.childForFieldName('operator')?.type;
    if (op === '&' || op === '|') left = parent.childForFieldName('left');
  }
  if (left?.childForFieldName('operator')?.type !== '<') return;
  const nested = left.childForFieldName('right');
  if (nested?.childForFieldName('operator')?.type !== '<') return;
  if (!validComparisonType(nested.childForFieldName('right'))) return;
  const head = nested.childForFieldName('left');
  if (head) return { head, call };
}

function nonNullBounds(call: Parser.SyntaxNode) {
  if (call.lastChild?.isMissing) return;
  const operand = call.firstNamedChild;
  const head = operand && genericCallHead(operand);
  if (head && operand && head.id !== operand.id) return { head, call };
}

function genericCallBounds(args: Parser.SyntaxNode) {
  if (args.type === '>') return comparisonCallee(args);
  if (args.type === 'non_null_expression') return nonNullBounds(args);
  if (args.type !== 'type_arguments') return;
  const call = args.parent;
  if (call?.type === 'instantiation_expression') {
    const head = typeQueryOperand(args);
    const list = head && splitCallArguments(call);
    if (head && list) return { head, call: list };
    return;
  }
  if (call?.type !== 'call_expression' || call.childForFieldName('arguments')?.type !== 'arguments')
    return;
  const callee = call.childForFieldName('function');
  if (!callee) return;
  const head = typeQueryOperand(args) ?? genericCallHead(callee);
  if (head && head.id !== callee.id) return { head, call };
}

type CallChange = Change & {
  expected?: { start: number; end: number; kind: string; chainEnd?: number };
};

/** At a generic tag the grammar can split '<' and '>' into two
 * comparisons, or insert a missing assertion after the instantiation.
 * Use the grammar's tokens so nested types and comments keep their spans. */
function taggedCallBounds(nodes: Parser.SyntaxNode[], source: string, changes: CallChange[]) {
  const opens: Parser.SyntaxNode[] = [];
  let open: Parser.SyntaxNode | undefined;
  let end = 0;
  let gap = 0;
  for (const node of nodes) {
    switch (node.type) {
      case '<':
        opens.push(node);
        break;
      case '>':
      case '>>':
      case '>>>':
        // A shift token can close two or three nested argument lists.
        open = opens.at(-node.type.length);
        opens.length = Math.max(0, opens.length - node.type.length);
        end = node.endIndex;
        gap = end;
        break;
      case 'comment':
        if (open && !source.slice(gap, node.startIndex).trim()) gap = node.endIndex;
        break;
      case 'template_string': {
        if (!open || source.slice(gap, node.startIndex).trim()) break;
        const head = typeArgumentCallee(open);
        open = undefined;
        if (!head) break;
        const at = head.startIndex;
        const expected = { start: at, end: node.endIndex, kind: 'tag' };
        changes.push({ at, end: at, token: '(', expected }, { at: end, end, token: ')' });
        break;
      }
    }
  }
}

function typeArgumentCallee(open: Parser.SyntaxNode) {
  const pair = open.parent;
  if (pair?.type === 'type_arguments') {
    const owner = pair.parent;
    if (owner?.type === 'instantiation_expression' && owner.firstNamedChild)
      return genericCallHead(owner.firstNamedChild);
    if (owner?.type === 'generic_type' && owner.parent?.type === 'ERROR')
      return owner.childForFieldName('name');
    return;
  }
  if (pair?.type !== 'binary_expression') return;
  if (!validComparisonType(pair.childForFieldName('right'))) return;
  const callee = pair.childForFieldName('left');
  return callee && genericCallHead(callee);
}

function validTaggedCall(node: Parser.SyntaxNode) {
  const callee = node.childForFieldName('function');
  return (
    node.type === 'call_expression' &&
    node.childForFieldName('arguments')?.type === 'template_string' &&
    callee?.firstNamedChild?.type === 'instantiation_expression'
  );
}

export function genericCallChanges(root: Parser.SyntaxNode, source: string): CallChange[] {
  const changes: CallChange[] = [];
  const generic = source.includes('<') && />\s*[(/`]/u.test(source);
  const assertion = source.includes('!') && /[^\s(=:{[,?+|&<>!-][ \t]*!(?!=)/u.test(source);
  if ((!generic && !assertion) || jsCachedTreeMatchesGrammar(root.tree)) return changes;
  const tags = generic && source.includes('`') && />\s*[`/]/u.test(source);
  const kinds = ['type_arguments', 'non_null_expression', '>'];
  if (tags) kinds.push('<', '>>', '>>>', 'template_string', 'comment');
  const nodes = root.descendantsOfType(kinds);
  if (tags) taggedCallBounds(nodes, source, changes);
  for (const args of nodes) {
    const bounds = genericCallBounds(args);
    if (!bounds) continue;
    const { head, call } = bounds;
    const start = head.startIndex;
    const chainEnd = genericCallEnd(call);
    const kind = call.type === 'non_null_expression' ? call.type : 'call_expression';
    const expected = { start, end: call.endIndex, kind, chainEnd };
    if (args.type === '>') {
      changes.push({ at: args.startIndex, end: args.startIndex, token: ',', expected });
    } else {
      changes.push(
        { at: start, end: start, token: '(', expected },
        { at: chainEnd, end: chainEnd, token: ')' },
      );
    }
  }
  return changes;
}

export function validGenericCalls(root: Parser.SyntaxNode, changes: CallChange[]): boolean {
  for (const { expected } of changes) {
    if (!expected) continue;
    const { start, end, kind, chainEnd } = expected;
    const call = root.namedDescendantForIndex(start, end);
    if (kind === 'tag') {
      if (!validTaggedCall(call) || call.startIndex !== start || call.endIndex !== end)
        return false;
      continue;
    }
    if (
      call.type !== kind ||
      call.startIndex !== start ||
      call.endIndex !== end ||
      (call.type === 'call_expression' && !call.childForFieldName('type_arguments')) ||
      genericCallEnd(call) !== chainEnd
    )
      return false;
  }
  return true;
}
