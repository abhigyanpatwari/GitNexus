import type { SyntaxNode } from '../../utils/ast-helpers.js';

// The default is a sibling of the parameter in tree-sitter-swift.
export function hasSwiftDefault(parameter: SyntaxNode): boolean {
  let token = parameter.nextSibling;
  while (token?.type === 'comment' || token?.type === 'multiline_comment')
    token = token.nextSibling;
  return token?.type === '=';
}

export function isVariadicParameter(parameter: SyntaxNode): boolean {
  return parameter.children.some((child) => child.type === '...');
}

export function omissible(parameter: SyntaxNode): boolean {
  return hasSwiftDefault(parameter) || isVariadicParameter(parameter);
}
