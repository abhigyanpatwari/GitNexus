import type Parser from 'tree-sitter';
import type { Change } from './syntax-recovery.js';

function taggedTemplate(node: Parser.SyntaxNode | null): boolean {
  return (
    node?.type === 'template_string' &&
    node.parent?.type === 'call_expression' &&
    node.parent.childForFieldName('arguments')?.id === node.id
  );
}

// ECMA-262 §13.2.8 permits NotEscapeSequence only in a tagged template.
// Project the escape introducer, never the tag, delimiters or substitutions.
export function taggedEscapeChanges(root: Parser.SyntaxNode, source: string): Change[] {
  const changes: Change[] = [];
  if (!root.hasError || (!source.includes('\\x') && !source.includes('\\u'))) return changes;
  for (const error of root.descendantsOfType('ERROR')) {
    if (!taggedTemplate(error.parent)) continue;
    for (const escape of error.text.matchAll(/\\[xu]/gu)) {
      const at = error.startIndex + escape.index + 1;
      changes.push({ at, end: at + 1, token: 'n' });
    }
  }
  return changes;
}

export function validTaggedEscapeChanges(
  root: Parser.SyntaxNode,
  changes: readonly Change[],
): boolean {
  return changes.every(({ at, end }) => {
    const node = root.descendantForIndex(at);
    return (
      node.type === 'escape_sequence' &&
      node.startIndex === at - 1 &&
      node.endIndex === end &&
      taggedTemplate(node.parent)
    );
  });
}
