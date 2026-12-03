import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** Raw and ordinary spellings address the same module. */
export const canonicalRustIdent = (name: string): string => name.replace(/^r#/, '');

const isComment = (node: SyntaxNode): boolean =>
  node.type === 'block_comment' || node.type === 'line_comment';

/** Read identifier and punctuation tokens without whitespace or comment trivia. */
export function rustVisibilityTokens(node: SyntaxNode): string {
  if (isComment(node)) return '';
  if (node.childCount === 0) return node.text;
  return node.children.map(rustVisibilityTokens).join('');
}

const CONSTANT_CFG = new Map([
  ['true', true],
  ['false', false],
]);

/** Evaluate only predicates whose result is independent of the build configuration. */
function cfgPredicate(tokens: readonly SyntaxNode[]): boolean | undefined {
  const [name, operands] = tokens;
  if (tokens.length === 1) return CONSTANT_CFG.get(name.text);
  if (tokens.length !== 2 || operands?.type !== 'token_tree') return undefined;
  const values = cfgOperands(operands).map(cfgPredicate);
  switch (name.text) {
    case 'all':
      if (values.includes(false)) return false;
      return values.includes(undefined) ? undefined : true;
    case 'any':
      if (values.includes(true)) return true;
      return values.includes(undefined) ? undefined : false;
    case 'not':
      if (values.length === 1 && values[0] !== undefined) return !values[0];
      return undefined;
    default:
      return undefined;
  }
}

function cfgOperands(tree: SyntaxNode): SyntaxNode[][] {
  const groups: SyntaxNode[][] = [];
  let tokens: SyntaxNode[] = [];
  for (const token of tree.children.slice(1, -1)) {
    if (isComment(token)) continue;
    if (token.type === ',') {
      groups.push(tokens);
      tokens = [];
    } else {
      tokens.push(token);
    }
  }
  if (tokens.length > 0) groups.push(tokens);
  return groups;
}

export function* rustCfgAttributes(node: SyntaxNode): Generator<SyntaxNode> {
  for (let attr = node.previousNamedSibling; attr; attr = attr.previousNamedSibling) {
    if (isComment(attr)) continue;
    if (attr.type !== 'attribute_item') break;
    const spec = attr.firstNamedChild;
    if (spec?.firstNamedChild?.text === 'cfg') yield spec;
  }
}

export function isExcludedRustItem(node: SyntaxNode): boolean {
  for (const spec of rustCfgAttributes(node)) {
    const args = spec.childForFieldName('arguments');
    if (args && cfgPredicate(cfgOperands(args)[0] ?? []) === false) return true;
  }
  return false;
}
