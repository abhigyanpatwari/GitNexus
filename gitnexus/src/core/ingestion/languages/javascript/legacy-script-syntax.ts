import type Parser from 'tree-sitter';
import { hasEsmSyntax } from '../../ts-js-export-marker.js';
import { FUNCTION_NODE_TYPES } from '../../utils/ast-helpers.js';
import { strictBody } from '../typescript/contextual-keywords.js';
import type { Change } from '../typescript/syntax-recovery.js';
import { jsCachedTreeMatchesGrammar } from './grammar.js';

const lineBreak = /[\r\n\u2028\u2029]/u;

// B.1.1. A line terminator inside a block comment also starts a line,
// including when more single-line delimited comments follow it.
function startsLine(root: Parser.SyntaxNode, source: string, at: number): boolean {
  while (at > 0) {
    const last = source[at - 1];
    if (lineBreak.test(last)) return true;
    if (/\s/u.test(last)) {
      at--;
      continue;
    }
    if (last !== '/' || source[at - 2] !== '*') return false;
    const comment = root.descendantForIndex(at - 1);
    if (comment.type !== 'comment' || comment.endIndex !== at) return false;
    if (lineBreak.test(comment.text)) return true;
    at = comment.startIndex;
  }
  return true;
}

// Script grammar has two exact tokens. In particular --!> does not start a comment.
function scriptComment(source: string, from: number) {
  let dash = source.indexOf('--', from);
  while (dash >= 0) {
    if (dash >= from + 2 && source.startsWith('<!', dash - 2))
      return { at: dash - 2, end: dash + 2 };
    if (source[dash + 2] === '>') return { at: dash, end: dash + 3 };
    dash = source.indexOf('--', dash + 1);
  }
}

export function htmlCommentChanges(tree: Parser.Tree, source: string): Change[] {
  const root = tree.rootNode;
  const comments =
    source.includes('-->') || (source.includes('<!--') && (root.hasError || source.includes('\r')));
  if (!comments || !jsCachedTreeMatchesGrammar(tree)) return [];
  const changes: Change[] = [];
  const endOfLine = /[\r\n\u2028\u2029]/gu;
  let cursor = 0;
  for (let match = scriptComment(source, cursor); match; match = scriptComment(source, cursor)) {
    const { at } = match;
    cursor = match.end;
    const token = root.descendantForIndex(at);
    // Following a declaration, the grammar can split <!-- into <, ! and --.
    // A temporary line comment keeps the source width and the same terminator.
    if (token.type === '<' && token.startIndex === at && token.parent?.isError)
      changes.push({ at, end: at + 2, token: '//' });
    else if (token.type === '--' && token.startIndex === at && startsLine(root, source, at))
      changes.push({ at, end: at, token: '\n' });
    else if (token.type !== 'html_comment') continue;
    // The scanner can absorb several CR-delimited comments into one token.
    endOfLine.lastIndex = at;
    const end = endOfLine.exec(source)?.index;
    if (end === undefined) break;
    if (source[end] === '\r' && (token.type === '--' || token.endIndex > end))
      changes.push({ at: end, end: end + 1, token: '\n' });
    cursor = end;
  }
  return changes;
}

// A malformed loop head can place the opening parenthesis and keyword
// in different ERROR nodes. Follow original token positions through trivia.
function precedingCodeToken(root: Parser.SyntaxNode, source: string, at: number) {
  while (at > 0) {
    if (/\s/u.test(source[at - 1])) {
      at--;
      continue;
    }
    const token = root.descendantForIndex(at - 1);
    if (token.type !== 'comment' && token.type !== 'html_comment') return token;
    at = token.startIndex;
  }
}

// B.3.9. Group the existing call so the grammar retains its assignment
// operator and both operands. No name or property is introduced.
const assignment = /(?:(?:>>>|>>|<<|\*\*|[+\-*/%&|^])?=(?![=>])|(?:in|of)\b)/uy;

function assignmentCallStart(root: Parser.SyntaxNode, source: string, node: Parser.SyntaxNode) {
  if (node.type === 'call_expression') {
    if (!node.hasError) return node.startIndex;
    // Recovery may start the call at a preceding loop's target and leave
    // the real callee or receiver at the end of the intervening ERROR.
    const gap = node.descendantForIndex(node.startIndex).nextSibling;
    const base = gap?.isError ? gap.lastNamedChild : null;
    if (base?.type === 'identifier' || base?.type === 'this') return base.startIndex;
    return node.startIndex;
  }
  // Adjacent loop heads can split a call into a name and parameters,
  // or absorb its empty arguments into the preceding broken group.
  const parameters = node.type === 'formal_parameters';
  if (parameters && !node.parent?.isError) return;
  if (!parameters && (!node.hasError || node.lastChild?.type !== ')')) return;
  const open = parameters ? node.firstChild : precedingCodeToken(root, source, node.endIndex - 1);
  if (open?.type !== '(') return;
  const name = precedingCodeToken(root, source, open.startIndex);
  if (name?.type === 'identifier' || name?.type === 'async') return name.startIndex;
}

// An ordinary membership test or a standalone `of` after ASI must
// not invalidate an unrelated repair in the same file.
function isCallAssignmentTarget(
  root: Parser.SyntaxNode,
  source: string,
  at: number,
  node: Parser.SyntaxNode,
) {
  let offset = node.endIndex;
  for (let next = node.nextSibling; next?.type === 'comment'; next = next.nextSibling)
    offset = next.endIndex;
  while (offset < source.length && /\s/u.test(source[offset])) offset++;
  assignment.lastIndex = offset;
  const operator = assignment.exec(source)?.[0];
  if (operator !== 'in' && operator !== 'of') return operator !== undefined;
  const open = precedingCodeToken(root, source, at);
  if (open?.type !== '(') return false;
  // Recovery can label the second loop's `for` or `await` as an identifier.
  let head = precedingCodeToken(root, source, open.startIndex);
  if (operator === 'of' && head?.text === 'await')
    head = precedingCodeToken(root, source, head.startIndex);
  return head?.type === 'for' || (head?.type === 'identifier' && head.text === 'for');
}

function assignmentTargets(root: Parser.SyntaxNode, source: string, changes: Change[]) {
  const candidates = ['call_expression', 'formal_parameters', 'parenthesized_expression'];
  for (const node of root.descendantsOfType(candidates)) {
    const at = assignmentCallStart(root, source, node);
    if (at === undefined || !isCallAssignmentTarget(root, source, at, node)) continue;
    const end = node.endIndex;
    changes.push({ at, end: at, token: '(' }, { at: end, end, token: ')' });
  }
}

export function legacyScriptChanges(tree: Parser.Tree, source: string): Change[] {
  const root = tree.rootNode;
  if (
    !root.hasError ||
    !source.includes(')') ||
    !jsCachedTreeMatchesGrammar(tree) ||
    hasEsmSyntax(root, source) ||
    strictBody(root)
  )
    return [];
  const changes: Change[] = [];
  assignmentTargets(root, source, changes);
  return changes;
}

function validTarget(call: Parser.SyntaxNode): boolean {
  const grouped = call.parent;
  const statement = grouped?.parent;
  if (
    call.type !== 'call_expression' ||
    // The grammar also labels direct tagged templates and import() as calls.
    call.childForFieldName('arguments')?.type !== 'arguments' ||
    call.childForFieldName('function')?.type === 'import' ||
    grouped?.type !== 'parenthesized_expression' ||
    statement?.childForFieldName('left')?.id !== grouped.id ||
    !['assignment_expression', 'augmented_assignment_expression', 'for_in_statement'].includes(
      statement.type,
    )
  )
    return false;
  for (
    let part: Parser.SyntaxNode | null = call;
    part;
    part = part.childForFieldName('function') ?? part.childForFieldName('object')
  ) {
    if (part.childForFieldName('optional_chain')) return false;
  }
  for (let owner = statement.parent; owner; owner = owner.parent) {
    if (owner.type === 'class_body') return false;
    if (FUNCTION_NODE_TYPES.has(owner.type) && strictBody(owner.childForFieldName('body')))
      return false;
  }
  return true;
}

export function validLegacyScriptChanges(
  root: Parser.SyntaxNode,
  changes: readonly Change[],
  source: string,
) {
  if (!changes.length) return true;
  if (hasEsmSyntax(root, source)) return false;
  const strict = strictBody(root);
  for (let i = 0; i < changes.length; i++) {
    const { at, end, token } = changes[i];
    if (token === '(') {
      const close = changes[++i].at;
      const call = root.descendantForIndex(at, close);
      if (call.startIndex !== at || call.endIndex !== close || strict || !validTarget(call))
        return false;
    } else if (token === '//' && root.descendantForIndex(at).type !== 'comment') return false;
    else if (end === at && root.descendantForIndex(at).type !== 'html_comment') return false;
  }
  return true;
}
