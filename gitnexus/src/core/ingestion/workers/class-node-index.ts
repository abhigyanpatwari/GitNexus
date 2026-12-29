import {
  FUNCTION_NODE_TYPES,
  LOCAL_SCOPE_BODY_NODE_TYPES,
  type SyntaxNode,
} from '../utils/ast-helpers.js';
import type { LanguageProvider } from '../language-provider.js';

export interface ClassNodeIndex {
  /** First definition per bare name, falling back to the first declaration. */
  readonly byName: Map<string, SyntaxNode>;
  /** Same preference per qualified owner, preserving the written name. */
  readonly byQualified: Map<string, SyntaxNode>;
}

const CLASS_SPECIFIER_TYPES = new Set(['class_specifier', 'struct_specifier']);
const classNodeIndexByTree = new WeakMap<object, ClassNodeIndex>();

function preferOwner(previous: SyntaxNode | undefined, candidate: SyntaxNode): boolean {
  return (
    !previous || (!previous.childForFieldName('body') && !!candidate.childForFieldName('body'))
  );
}

/**
 * Each provider's type declarations outside executable bodies, including inside
 * namespace/template/nested-type containers. Built once per tree, so each
 * out-of-line method is a map lookup rather than a walk of the whole file.
 */
export function classNodeIndex(root: SyntaxNode, provider?: LanguageProvider): ClassNodeIndex {
  const treeKey = root.tree as object;
  const cached = classNodeIndexByTree.get(treeKey);
  if (cached) return cached;
  const index: ClassNodeIndex = { byName: new Map(), byQualified: new Map() };
  const extractor = provider?.classExtractor;
  const visit = (parent: SyntaxNode): void => {
    for (const child of parent.namedChildren) {
      const name =
        (extractor?.isTypeDeclaration(child) ?? CLASS_SPECIFIER_TYPES.has(child.type))
          ? child.childForFieldName('name')?.text
          : undefined;
      if (name) {
        if (preferOwner(index.byName.get(name), child)) index.byName.set(name, child);
        // The provider can group declarations under one symbol name.
        // Detached definitions need the exact owner within that group.
        const qualified =
          extractor?.qualifyScopeName?.(child, name) ??
          extractor?.extractQualifiedName(child, name) ??
          name;
        const key = provider?.classOwnerKey?.(child, qualified) ?? qualified;
        if (preferOwner(index.byQualified.get(key), child)) {
          index.byQualified.set(key, child);
        }
      }
      if (
        !FUNCTION_NODE_TYPES.has(child.type) &&
        !LOCAL_SCOPE_BODY_NODE_TYPES.has(child.type) &&
        child.namedChildCount > 0
      ) {
        visit(child);
      }
    }
  };
  visit(root);
  classNodeIndexByTree.set(treeKey, index);
  return index;
}
