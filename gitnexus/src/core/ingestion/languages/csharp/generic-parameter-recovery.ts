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

/** Reparse an ambiguous declaration only when the grammar confirms that the
 * contextual tokens belong to type parameters. Source ranges and names stay
 * anchored to the original input, including for a worker-provided tree. */
export function recoverNativeTypeParameters(tree: Parser.Tree, source: string): Parser.Tree {
  if (!tree.rootNode.hasError || (!source.includes('nint') && !source.includes('nuint')))
    return tree;
  const parameters = tree.rootNode
    .descendantsOfType(['generic_name', 'type_parameter'])
    .flatMap((node) => {
      if (node.type === 'generic_name') return misparsedParameters(node);
      // A malformed method can make its sibling parse as a local function. Repair
      // both in one pass, before the second declaration changes context.
      const name = node.childForFieldName('name');
      return name && isCsharpNativeInteger(name.text) ? [name] : [];
    });
  if (!parameters.some((token) => token.type === 'predefined_type')) return tree;
  const chunks: string[] = [];
  let end = 0;
  for (const token of parameters) {
    chunks.push(source.slice(end, token.startIndex), 'N');
    end = token.startIndex + 1;
  }
  chunks.push(source.slice(end));
  const input = chunks.join('');
  const reparsed = parseSourceSafe(getCsharpParser(), input, undefined, {
    bufferSize: getTreeSitterBufferSize(input),
  });
  const confirmed = parameters.every((token) => {
    const name = reparsed.rootNode.descendantForIndex(token.startIndex, token.endIndex);
    return name.type === 'identifier' && name.parent?.type === 'type_parameter';
  });
  if (!confirmed) return tree;
  reparsed.getText = (node) => source.slice(node.startIndex, node.endIndex);
  return reparsed;
}
