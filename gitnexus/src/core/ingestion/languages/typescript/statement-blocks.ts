import type { SyntaxNode } from 'tree-sitter';
import { afterTrivia, canonicalTypeScriptName, keywordNames } from './identifiers.js';
import type { Change } from './syntax-recovery.js';

interface BlockChange extends Change {
  open: number;
  close: number;
  following: number;
  statementEnd: number;
}

// Both grammars can put a re-export's 'with' in a preceding error and
// split its attributes into a new statement. Leave those to clause recovery.
function followsAttributeKeyword(statement: SyntaxNode): boolean {
  let previous = statement.previousSibling;
  while (previous) {
    if (previous.type === 'comment') previous = previous.previousSibling;
    else if (previous.hasError) previous = previous.lastChild;
    else return previous.parent?.isError === true && previous.text === 'with';
  }
  return false;
}

function leadingObject(root: SyntaxNode, open: number) {
  const object = root.descendantForIndex(open, open + 1).parent;
  if (object?.type !== 'object' || object.hasError) return;
  for (let node = object.parent; node?.startIndex === open; node = node.parent) {
    if (node.type !== 'expression_statement') continue;
    if (root.hasError && followsAttributeKeyword(node)) return;
    return { object, statementEnd: node.endIndex };
  }
}

// Terminate only the innermost expression. A separator after an enclosing
// block would add an empty statement, and one after trivia would extend the label.
function labelledValueEnd(object: SyntaxNode, source: string): number | undefined {
  const seen = new Set<string>();
  for (;;) {
    const entries = object.namedChildren.filter((child) => !child.isExtra);
    if (entries.length !== 1 || entries[0].type !== 'pair') return;
    const key = entries[0].childForFieldName('key');
    const value = entries[0].childForFieldName('value');
    if (key?.type !== 'property_identifier' || !value) return;
    const name = canonicalTypeScriptName(key.text);
    if (keywordNames.has(name) || seen.has(name)) return;
    seen.add(name);
    const start = value.startIndex;
    if (source[start] !== '{') return value.endIndex;
    const nested = value.descendantForIndex(start, start + 1).parent;
    if (nested?.type !== 'object') return;
    object = nested;
  }
}

function startsBlockStatement(source: string, open: number) {
  let before = open;
  while (before && /[^\S\r\n\u2028\u2029]/u.test(source[before - 1])) before--;
  return (
    !before ||
    ';{}):/\r\n\u2028\u2029'.includes(source[before - 1]) ||
    source.endsWith('else', before) ||
    source.endsWith('do', before)
  );
}

// ECMA-262 §14.5 excludes a leading { from ExpressionStatement. Both grammars
// can consume the next statement as a subscript, call or operator on an object.
export function blockChanges(root: SyntaxNode, source: string): BlockChange[] {
  const changes: BlockChange[] = [];
  if (!source.includes(':')) return changes;
  const label = /\s*(?:[\\/]|[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*\s*[:\\/])/uy;
  for (let open = source.indexOf('{'); open !== -1; open = source.indexOf('{', open + 1)) {
    if (!startsBlockStatement(source, open)) continue;
    label.lastIndex = open + 1;
    if (!label.test(source)) continue;
    const match = leadingObject(root, open);
    if (!match) continue;
    const at = labelledValueEnd(match.object, source);
    if (at === undefined) continue;
    const close = match.object.endIndex;
    const following = close < match.statementEnd ? afterTrivia(root, source, close) : close;
    changes.push({
      at,
      end: at,
      token: ';',
      open,
      close,
      following,
      statementEnd: match.statementEnd,
    });
  }
  return changes;
}

export function validBlockChanges(root: SyntaxNode, changes: readonly BlockChange[]): boolean {
  return changes.every(({ open, close, at, following, statementEnd }) => {
    const block = root.descendantForIndex(open, open + 1).parent;
    if (block?.type !== 'statement_block' || block.endIndex !== close) return false;
    const value = root.descendantForIndex(at - 1, at).closest('expression_statement');
    if (value?.endIndex !== at || value.parent?.type !== 'labeled_statement') return false;
    if (following >= statementEnd) return true;
    const next = root
      .descendantForIndex(following, following + 1)
      .closest(['expression_statement', 'empty_statement']);
    return next?.startIndex === following && next.endIndex === statementEnd;
  });
}
