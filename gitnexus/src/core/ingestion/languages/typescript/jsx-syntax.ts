import type Parser from 'tree-sitter';
import { afterTrivia } from './identifiers.js';
import type { Change } from './syntax-recovery.js';

const none: readonly Change[] = [];

// Before a JSX expression the scanner may leave a missing semicolon on a
// module declaration. A line break in the gap, including a comment, is required.
function moduleBoundary(statement: Parser.SyntaxNode, root: Parser.SyntaxNode, source: string) {
  if (statement.type !== 'import_statement' && statement.type !== 'export_statement') return;
  const missing = statement.lastChild;
  if (!missing?.isMissing || missing.type !== ';') return;
  let last = missing.previousSibling;
  while (last?.type === 'comment') last = last.previousSibling;
  if (!last) return;
  // An exported expression may instead continue across the line break.
  if (
    statement.type === 'export_statement' &&
    last.type !== 'export_clause' &&
    !statement.childForFieldName('source')
  )
    return;
  const at = last.endIndex;
  const next = afterTrivia(root, source, at);
  if (source[next] === '<' && /[\r\n\u2028\u2029]/u.test(source.slice(at, next))) {
    return { at, end: at, token: ';' };
  }
}

// TSX may split a long reference into two valid text fragments. Only the
// leading ampersand inside JSX text or a quoted attribute counts.
function splitReference(token: Parser.SyntaxNode, at: number) {
  if (token.startIndex !== at || token.endIndex !== at + 1) return false;
  return (
    token.type === 'jsx_text' ||
    (token.type === 'string_fragment' && token.parent?.parent?.type === 'jsx_attribute')
  );
}

function numericReferences(root: Parser.SyntaxNode, source: string, changes: Change[]) {
  // Both grammars cap numeric references at five decimal or six hex digits.
  // The temporary token is undone before validating the original range.
  if (!source.includes('&#')) return;
  let displaced = false;
  for (const match of source.matchAll(/&#(?:\d{6,}|x[\da-fA-F]{7,});/gu)) {
    const at = match.index;
    // The first broken attribute can make later JSX look like a string.
    // A nonempty span steps over a missing node before the ampersand.
    const token = root.descendantForIndex(at, at + 1);
    const split = splitReference(token, at);
    if (!split && token.type !== '&' && !(displaced && token.type === 'string_fragment')) continue;
    const hex = source[at + 2] === 'x';
    if (Number.parseInt(match[0].slice(hex ? 3 : 2, -1), hex ? 16 : 10) > 0x10ffff) continue;
    changes.push({ at, end: at + match[0].length, token: '&#0;' });
    if (!split) displaced = true;
  }
}

export function jsxChanges(root: Parser.SyntaxNode, source: string): readonly Change[] {
  if (!source.includes('<') || (!root.hasError && !source.includes('&#'))) return none;
  const changes: Change[] = [];
  if (root.hasError && (source.includes('import') || source.includes('export'))) {
    for (const statement of root.namedChildren) {
      const change = moduleBoundary(statement, root, source);
      if (change) changes.push(change);
    }
  }

  numericReferences(root, source, changes);
  return changes;
}

function validReference(root: Parser.SyntaxNode, at: number, end: number) {
  const ref = root.descendantForIndex(at, at + 1);
  // A later occurrence inside an expression can be ordinary string content.
  if (ref.type === 'string_fragment' && ref.parent?.type === 'string') return ref.endIndex >= end;
  return ref.type === 'html_character_reference' && ref.startIndex === at && ref.endIndex === end;
}

export function validJsxChanges(
  root: Parser.SyntaxNode,
  source: string,
  changes: readonly Change[],
): boolean {
  if (!changes.length) return true;
  for (const { at, end, token } of changes) {
    if (token === ';') {
      const tag = root.descendantForIndex(afterTrivia(root, source, at)).parent;
      if (tag?.type !== 'jsx_opening_element' && tag?.type !== 'jsx_self_closing_element')
        return false;
    } else if (!validReference(root, at, end)) return false;
  }
  // Both grammars admit mismatched tag names even on a clean parse.
  const name = (node: Parser.SyntaxNode, field: string) =>
    node.childForFieldName(field)?.childForFieldName('name')?.text;
  return root
    .descendantsOfType('jsx_element')
    .every((node) => name(node, 'open_tag') === name(node, 'close_tag'));
}
