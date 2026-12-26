import type Parser from 'tree-sitter';
import { FUNCTION_NODE_TYPES } from '../../utils/ast-helpers.js';
import type { Change } from './syntax-recovery.js';

const lineBreak = /[\n\r\u2028\u2029]/u;
const escapedUsing = String.raw`\u0075sing`;
const escapedLine = escapedUsing + '\n';
const awaitOwners = [...FUNCTION_NODE_TYPES, 'generator_function', 'class_static_block'];

/** A resource declaration requires initialized identifiers except in for-of.
 * Newlines between its keywords or before its first name end the declaration. */
export function validResourceDeclaration(node: Parser.SyntaxNode): boolean {
  if (node.hasError) return false;
  const loop = node.type === 'for_in_statement';
  if (!loop && !['program', 'statement_block', 'for_statement'].includes(node.parent?.type ?? ''))
    return false;
  const items = loop ? [node] : node.namedChildren.filter((n) => n.type === 'variable_declarator');
  const first = items[0]?.childForFieldName(loop ? 'left' : 'name');
  const kind = node.childForFieldName('kind');
  if (
    !first ||
    !kind ||
    lineBreak.test(
      node.text.slice(kind.startIndex - node.startIndex, first.startIndex - node.startIndex),
    )
  )
    return false;
  if (kind.text === 'await') {
    const owner = node.closest(awaitOwners);
    if (owner && !owner.children.some((n) => n.type === 'async')) return false;
  }
  if (loop)
    return (
      node.childForFieldName('operator')?.text === 'of' &&
      first.type === 'identifier' &&
      (first.text !== 'of' || kind.text === 'await')
    );
  return items.every(
    (item) =>
      item.childForFieldName('name')?.type === 'identifier' &&
      item.childForFieldName('value') !== null,
  );
}

function resourceHead(keyword: Parser.SyntaxNode) {
  let previous = keyword.previousSibling ?? keyword.parent?.previousSibling;
  while (previous?.type === 'comment') previous = previous.previousSibling;
  return previous && previous.endIndex - previous.startIndex === 5 && previous.text === 'await'
    ? previous
    : keyword;
}

/** `using[x]` is an element access. In `for (using of xs)` the loop assigns
 * to an existing identifier, while `for (using of = x;;)` declares `of`. */
function contextualUsing(keyword: Parser.SyntaxNode, source: string): string | undefined {
  const parent = keyword.parent;
  if (parent?.type === 'for_in_statement') {
    if (parent.childForFieldName('left')?.text === 'of' && resourceHead(keyword).id === keyword.id)
      return escapedUsing;
    return;
  }
  let next = keyword.nextSibling ?? keyword.parent?.nextSibling;
  while (next?.type === 'comment') next = next.nextSibling;
  if (!next) return escapedUsing;
  const at = next.startIndex;
  // Line terminators inside block comments still participate in ASI.
  if (lineBreak.test(source.slice(keyword.endIndex, at))) return escapedLine;
  if (!/^[$_\\\p{ID_Start}]/u.test(source.slice(at, at + 2))) return escapedUsing;
  if (
    parent?.type !== 'ERROR' ||
    !/^of(?![$\\\u200c\u200d\p{ID_Continue}])/u.test(source.slice(at, at + 4)) ||
    resourceHead(keyword).id !== keyword.id
  )
    return;
  let after = next.nextSibling;
  while (after?.type === 'comment') after = after.nextSibling;
  return after?.type === '=' ? undefined : escapedUsing;
}

function resourceProjection(keyword: Parser.SyntaxNode, source: string, changes: Change[]) {
  const token = contextualUsing(keyword, source);
  if (token) {
    changes.push({ at: keyword.startIndex, end: keyword.endIndex, token });
  } else if (keyword.parent?.type === 'assignment_expression' || keyword.parent?.type === 'ERROR') {
    const start = resourceHead(keyword);
    changes.push({ at: start.startIndex, end: start.endIndex, token: 'const' });
    if (start !== keyword)
      changes.push({ at: keyword.startIndex, end: keyword.endIndex, token: '     ' });
  }
}

/**
 * TS treats resource bindings as assignments. Both grammars can lose entire
 * functions when a loop head recovers. Project only grammar keyword tokens
 * to equivalent lexical bindings, retaining comments between await and using.
 * Escaping the initial 'u' forces the same name to parse as an identifier.
 */
export function resourceChanges(root: Parser.SyntaxNode, source: string): Change[] {
  if (!source.includes('using')) return [];
  const changes: Change[] = [];
  // A recovered parameter list or label can hide a resource declaration
  // inside an error or put `using[x]` in a malformed object literal.
  const tokens = root.hasError ? ['using', 'ERROR', 'shorthand_property_identifier'] : 'using';
  for (const keyword of root.descendantsOfType(tokens)) {
    if (keyword.isError) {
      for (const child of keyword.namedChildren)
        if (child.type === 'identifier' && child.text === 'using')
          resourceProjection(child, source, changes);
    } else if (keyword.type === 'using' || (keyword.text === 'using' && keyword.parent?.hasError)) {
      resourceProjection(keyword, source, changes);
    }
  }
  return changes;
}

/** Each projected token must recover exactly the expected grammar role. */
export function validResourceChanges(root: Parser.SyntaxNode, changes: readonly Change[]): boolean {
  for (const { at, end, token } of changes) {
    if (token === '     ') continue; // checked with the preceding await
    const node = root.descendantForIndex(at);
    if (node.startIndex !== at || node.endIndex !== end) return false;
    if (token === escapedUsing || token === escapedLine) {
      if (
        (node.type !== 'identifier' && node.type !== 'statement_identifier') ||
        node.text !== 'using'
      )
        return false;
    } else if (node.type !== 'const' || !node.parent || !validResourceDeclaration(node.parent))
      return false;
  }
  return true;
}
