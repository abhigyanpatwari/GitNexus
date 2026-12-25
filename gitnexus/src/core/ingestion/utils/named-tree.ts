import type { SyntaxNode } from './ast-helpers.js';

/** A file-local preorder traversal. Depth identifies the enclosing scope even
 * when a recovered syntax node shares a source range with its parent. */
export interface NamedTree {
  readonly root: SyntaxNode;
  readonly nodes: readonly SyntaxNode[];
  readonly depths: readonly number[];
  readonly parentById: ReadonlyMap<number, SyntaxNode>;
}

export function indexNamedTree(root: SyntaxNode): NamedTree {
  const nodes: SyntaxNode[] = [];
  const depths: number[] = [];
  const parentById = new Map<number, SyntaxNode>();
  const pending = [{ node: root, depth: 0 }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { node, depth } = next;
    nodes.push(node);
    depths.push(depth);
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (!child) continue;
      parentById.set(child.id, node);
      pending.push({ node: child, depth: depth + 1 });
    }
  }
  return { root, nodes, depths, parentById };
}
