import type Parser from 'tree-sitter';
import type { Change } from './syntax-recovery.js';

function anonymousDeclaration(node: Parser.SyntaxNode) {
  return (
    (node.type === 'function_expression' ||
      node.type === 'generator_function' ||
      node.type === 'class') &&
    !node.childForFieldName('name')
  );
}

// Descend through calls and member access only while they share the opening token.
function leadingExpression(value: Parser.SyntaxNode): Parser.SyntaxNode {
  let first = value;
  let child = first.firstNamedChild;
  while (child?.startIndex === value.startIndex) {
    first = child;
    child = first.firstNamedChild;
  }
  return first;
}

// ECMA-262 §16.2.3. The unparenthesized form is a declaration. Both
// grammars can absorb the next statement into a default expression.
export function anonymousDefaultChange(
  root: Parser.SyntaxNode,
  source: string,
): Change | undefined {
  const keyword = source.indexOf('default');
  if (keyword < 0 || (!source.includes('function', keyword) && !source.includes('class', keyword)))
    return;
  if (root.isError) {
    // The TS grammar can put the entire module in ERROR, with just the
    // closing brace of the function body in a child ERROR.
    const closing = root.children.find(
      (child) =>
        child.isError &&
        child.endIndex === child.startIndex + 1 &&
        source[child.startIndex] === '}',
    );
    if (closing) return { at: closing.endIndex, end: closing.endIndex, token: ';' };
    return;
  }
  for (const statement of root.namedChildren) {
    if (statement.type !== 'export_statement') continue;
    const value = statement.childForFieldName('value');
    if (!value || !statement.children.some((child) => child.type === 'default')) continue;
    const first = leadingExpression(value);
    if (!anonymousDeclaration(first)) return;
    if (first.id === value.id && !statement.lastChild?.isMissing) return;
    return { at: first.endIndex, end: first.endIndex, token: ';' };
  }
}

// A repaired tree must prove that the inserted boundary was the end of
// the declaration itself. Arrows and grouped expressions require normal ASI.
export function validAnonymousDefaultChange(root: Parser.SyntaxNode, change?: Change): boolean {
  if (!change) return true;
  return root.namedChildren.some((statement) => {
    if (statement.type !== 'export_statement') return false;
    const value = statement.childForFieldName('value');
    return (
      value?.endIndex === change.at &&
      anonymousDeclaration(value) &&
      statement.children.some((child) => child.type === 'default')
    );
  });
}
