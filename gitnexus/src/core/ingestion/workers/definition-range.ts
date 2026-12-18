import type { NodeLabel } from 'gitnexus-shared';
import type { DefinitionEndPosition, LanguageProvider } from '../language-provider.js';
import type { SyntaxNode } from '../utils/ast-helpers.js';

/**
 * A provider can extend a signature capture through its body. Other captures
 * end at their syntax node.
 */
export function definitionEndPosition(
  provider: Pick<LanguageProvider, 'definitionEndPosition'>,
  definitionNode: SyntaxNode | undefined,
  nodeLabel: NodeLabel,
): DefinitionEndPosition | undefined {
  if (definitionNode === undefined) return undefined;
  return provider.definitionEndPosition?.(definitionNode, nodeLabel) ?? definitionNode.endPosition;
}

export function storedDefinitionRange(
  provider: Pick<LanguageProvider, 'definitionEndPosition'>,
  node: SyntaxNode | undefined,
  label: NodeLabel,
  startLine: number,
  mapRow: (row: number) => number,
) {
  const end = definitionEndPosition(provider, node, label);
  if (!end) return { endLine: startLine };
  if (node && end.sharedLineSource) {
    // The change detector attributes whole lines. Keep every line of the
    // original capture and extend it only through unshared body lines.
    const lastRow = Math.max(node.endPosition.row, end.row - 1);
    return { endLine: mapRow(lastRow), sharedLineSource: end.sharedLineSource };
  }
  return { endLine: mapRow(end.row) };
}
