import type Parser from 'tree-sitter';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { getCsharpParser } from './query.js';
import { isCsharpNativeInteger } from './identifiers.js';

function misparsedParameters(generic: Parser.SyntaxNode): readonly Parser.SyntaxNode[] {
  const parent = generic.parent;
  // With a block body the grammar can absorb the whole signature into an
  // error before the body. Expression bodies can look like interface specifiers.
  if (parent?.type === 'ERROR') {
    if (generic.nextSibling?.type !== '(') return [];
  } else {
    if (parent?.type !== 'explicit_interface_specifier') return [];
    const error = parent.namedChildren.find((node) => node.type === 'ERROR');
    if (!error?.text.trimStart().startsWith('(') || !error.text.includes('=>')) return [];
  }
  const args = generic.namedChildren.find((node) => node.type === 'type_argument_list');
  return (
    args?.namedChildren.filter(
      (node) => node.type === 'predefined_type' && isCsharpNativeInteger(node.text),
    ) ?? []
  );
}

// At file scope the grammar can read `using nint = Key;` as a disposable
// local with a missing variable name. Only retry an erroneous declaration.
function misparsedAlias(node: Parser.SyntaxNode): readonly Parser.SyntaxNode[] {
  if (
    !node.hasError ||
    node.parent?.type !== 'global_statement' ||
    node.firstChild?.type !== 'using'
  )
    return [];
  const declaration = node.namedChildren.find((child) => child.type === 'variable_declaration');
  const type = declaration?.childForFieldName('type');
  return type?.type === 'predefined_type' && isCsharpNativeInteger(type.text) ? [type] : [];
}

function recoverableTokens(root: Parser.SyntaxNode) {
  return root
    .descendantsOfType(['generic_name', 'type_parameter', 'local_declaration_statement'])
    .flatMap((node) => {
      if (node.type === 'local_declaration_statement') return misparsedAlias(node);
      if (node.type === 'generic_name') return misparsedParameters(node);
      // A malformed method can make its sibling parse as a local function. Repair
      // both in one pass, before the second declaration changes context.
      const name = node.childForFieldName('name');
      return name && isCsharpNativeInteger(name.text) ? [name] : [];
    });
}

/** Require the grammar to confirm each type parameter or alias declaration.
 * Preserve the original offsets and spellings, including on worker trees. */
export function recoverNativeTypeParameters(tree: Parser.Tree, source: string): Parser.Tree {
  if (!tree.rootNode.hasError || (!source.includes('nint') && !source.includes('nuint')))
    return tree;
  const tokens = recoverableTokens(tree.rootNode);
  if (!tokens.some((token) => token.type === 'predefined_type')) return tree;
  const chunks: string[] = [];
  let end = 0;
  for (const token of tokens) {
    // The Node binding exposes UTF-16 code-unit indices, like String.slice.
    // Nint and Nuint preserve the token lengths and all later ranges.
    chunks.push(source.slice(end, token.startIndex), 'N' + token.text.slice(1));
    end = token.endIndex;
  }
  chunks.push(source.slice(end));
  const input = chunks.join('');
  const reparsed = parseSourceSafe(getCsharpParser(), input, undefined, {
    bufferSize: getTreeSitterBufferSize(input),
  });
  const confirmed = tokens.every((token) => {
    const name = reparsed.rootNode.descendantForIndex(token.startIndex, token.endIndex);
    const expected =
      token.parent?.type === 'variable_declaration' ? 'using_directive' : 'type_parameter';
    return (
      name.type === 'identifier' &&
      name.parent?.type === expected &&
      name.parent.childForFieldName('name')?.id === name.id
    );
  });
  if (!confirmed) return tree;
  reparsed.getText = (node) => source.slice(node.startIndex, node.endIndex);
  return reparsed;
}
