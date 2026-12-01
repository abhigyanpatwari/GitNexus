import type { ClassExtractionConfig } from '../class-types.js';
import type { SyntaxNode } from '../utils/ast-helpers.js';
import { splitQualifiedName } from '../utils/qualified-name.js';
import { createScopeSegmentReader, extractTypeNameFromNode } from './generic.js';

/** Per-file lexical owners. Nodes with identical normalized scope segments share an identity,
 * including partial declarations written as either dotted or nested namespaces. */
export interface ClassOwner {
  children?: Map<string, ClassOwner>;
}

function extendOwner(owner: ClassOwner, segments: readonly string[]): ClassOwner {
  for (const segment of segments) {
    const children = (owner.children ??= new Map<string, ClassOwner>());
    let child = children.get(segment);
    if (!child) {
      child = {};
      children.set(segment, child);
    }
    owner = child;
  }
  return owner;
}

/** Visit declarations in source order. A file/package prefix is shared by every owner. */
export function visitClassOwners(
  config: ClassExtractionConfig,
  tree: SyntaxNode['tree'],
  visit: (node: SyntaxNode, name: string, owner: ClassOwner) => void,
  ownerSegments?: (node: SyntaxNode) => readonly string[] | undefined,
  excludeWithin: readonly string[] = [],
): ClassOwner {
  const root: ClassOwner = {};
  const stack: Array<{ end: number; owner: ClassOwner }> = [];
  const declarations = new Set(config.typeDeclarationNodes);
  const scopes = new Set(config.ancestorScopeNodeTypes);
  const readScopeSegments = createScopeSegmentReader(config);
  const excluded = new Set(excludeWithin);
  const kinds = [...new Set([...declarations, ...scopes, ...excluded])];
  let excludedEnd = -1;
  for (const node of tree.rootNode.descendantsOfType(kinds)) {
    if (node.startIndex < excludedEnd) continue;
    if (excluded.has(node.type)) {
      excludedEnd = node.endIndex;
      continue;
    }
    let enclosing = stack.at(-1);
    while (enclosing && enclosing.end <= node.startIndex) {
      stack.pop();
      enclosing = stack.at(-1);
    }
    const parent = enclosing?.owner ?? root;
    const customSegments = ownerSegments?.(node);
    if (declarations.has(node.type)) {
      const name = config.extractName?.(node) ?? extractTypeNameFromNode(node);
      if (name) visit(node, name, extendOwner(parent, customSegments ?? splitQualifiedName(name)));
    }
    if (scopes.has(node.type)) {
      const parts = customSegments ?? readScopeSegments(node);
      stack.push({ end: node.endIndex, owner: extendOwner(parent, parts) });
    }
  }
  return root;
}
