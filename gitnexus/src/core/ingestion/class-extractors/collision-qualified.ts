import type { NodeLabel } from 'gitnexus-shared';
import type { ClassExtractionConfig, ClassExtractor } from '../class-types.js';
import type { LanguageProvider } from '../language-provider.js';
import type { SyntaxNode } from '../utils/ast-helpers.js';
import { createClassExtractor, extractTypeNameFromNode } from './generic.js';
import { visitClassOwners, type ClassOwner } from './class-owner-index.js';

/**
 * Qualify a type only when distinct owners in one file share its simple name.
 * The class node reads the per-symbol qualifiedNodeId flag. For member owners,
 * the worker forwards resolveContainerTypeOwner independently of the extractor-wide
 * flag. Both paths use the same per-tree set, so their graph IDs agree.
 */
export function createCollisionQualifiedClassExtractor(config: ClassExtractionConfig): {
  readonly classExtractor: ClassExtractor;
  readonly resolveContainerTypeOwner: NonNullable<LanguageProvider['resolveContainerTypeOwner']>;
} {
  const collisionsByTree = new WeakMap<SyntaxNode['tree'], ReadonlySet<string>>();
  const base = createClassExtractor(
    { ...config, qualifiedNodeId: false },
    { cacheEnclosingScopes: true },
  );

  function collidingNames(node: SyntaxNode) {
    const tree = node.tree;
    if (!tree) return undefined;
    const cached = collisionsByTree.get(tree);
    if (cached) return cached;
    const firstOwner = new Map<string, ClassOwner>();
    const collisions = new Set<string>();
    visitClassOwners(config, tree, (_declaration, name, owner) => {
      const first = firstOwner.get(name);
      if (!first) firstOwner.set(name, owner);
      else if (first !== owner) collisions.add(name);
    });
    collisionsByTree.set(tree, collisions);
    return collisions;
  }

  const extract: ClassExtractor['extract'] = (node, fallback) => {
    const symbol = base.extract(node, fallback);
    if (symbol !== null && collidingNames(node)?.has(symbol.name)) {
      symbol.qualifiedNodeId = true;
    }
    return symbol;
  };

  const classExtractor: ClassExtractor = { ...base, extract };

  const resolveContainerTypeOwner = (
    node: SyntaxNode,
  ): { readonly name: string; readonly label: NodeLabel } | null => {
    if (!base.isTypeDeclaration(node)) return null;
    const name = config.extractName?.(node) ?? extractTypeNameFromNode(node);
    if (!name || !collidingNames(node)?.has(name)) return null;
    const symbol = base.extract(node);
    return symbol ? { name: symbol.qualifiedName, label: symbol.type } : null;
  };

  return { classExtractor, resolveContainerTypeOwner };
}
