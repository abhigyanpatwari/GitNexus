import type { NodeLabel } from 'gitnexus-shared';
import type { LanguageProvider } from '../language-provider.js';
import type { SyntaxNode } from '../utils/ast-helpers.js';

/**
 * Where a stored definition ends: the provider's own answer when its capture
 * anchors only the signature (Dart keeps a body in a sibling node), otherwise
 * the end of the captured node. Undefined when the definition has no node.
 */
export function definitionEndPosition(
  provider: Pick<LanguageProvider, 'definitionEndPosition'>,
  definitionNode: SyntaxNode | undefined,
  nodeLabel: NodeLabel,
): SyntaxNode['endPosition'] | undefined {
  if (definitionNode === undefined) return undefined;
  return provider.definitionEndPosition?.(definitionNode, nodeLabel) ?? definitionNode.endPosition;
}
