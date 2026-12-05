// gitnexus/src/core/ingestion/class-extractors/configs/swift.ts

import { SupportedLanguages } from 'gitnexus-shared';
import { createClassExtractor } from '../generic.js';
import { visitClassOwners, type ClassOwner } from '../class-owner-index.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ClassExtractionConfig, ClassExtractor } from '../../class-types.js';

export const swiftClassConfig: ClassExtractionConfig = {
  language: SupportedLanguages.Swift,
  typeDeclarationNodes: ['class_declaration', 'protocol_declaration'],
  ancestorScopeNodeTypes: ['class_declaration', 'protocol_declaration'],
  qualifiedNodeId: true,
  extractScopeSegments(node) {
    return swiftOwnerSegments(node, false);
  },
  extractType(node) {
    if (node.type === 'protocol_declaration') return 'Interface';
    if (node.type !== 'class_declaration') return undefined;
    if (node.children.some((child) => child?.type === 'struct')) return 'Struct';
    if (node.children.some((child) => child?.type === 'enum')) return 'Enum';
    return 'Class';
  },
};

function declaredName(node: SyntaxNode): SyntaxNode | null {
  return node.childForFieldName('name');
}

function extensionType(node: SyntaxNode): SyntaxNode | undefined {
  if (node.type !== 'class_declaration') return undefined;
  const name = declaredName(node);
  return name?.type === 'user_type' ? name : undefined;
}

// Swift permits whitespace, comments, and escaped identifiers in a type path.
function swiftOwnerSegments(node: SyntaxNode, unescape = true): string[] | undefined {
  const name = declaredName(node);
  if (!name) return undefined;
  const components =
    name.type === 'user_type' ? name.namedChildren.filter((child) => !child.isExtra) : [name];
  if (components.some((child) => child.type !== 'type_identifier')) return undefined;
  return components.map((child) => (unescape ? child.text.replace(/^`(.*)`$/, '$1') : child.text));
}

function indexSwiftDeclarations(tree: SyntaxNode['tree']) {
  const declarations = new Map<ClassOwner, SyntaxNode>();
  const root = visitClassOwners(
    swiftClassConfig,
    tree,
    (candidate, _name, owner) => {
      if (!extensionType(candidate)) declarations.set(owner, candidate);
    },
    swiftOwnerSegments,
    // A type declared inside an executable scope cannot be named by a file-level extension.
    ['statements'],
  );

  return { root, declarations };
}

const declarationsByTree = new WeakMap<
  SyntaxNode['tree'],
  ReturnType<typeof indexSwiftDeclarations>
>();

function indexFor(node: SyntaxNode) {
  let index = declarationsByTree.get(node.tree);
  if (!index) {
    index = indexSwiftDeclarations(node.tree);
    declarationsByTree.set(node.tree, index);
  }
  return index;
}

const declaredTypes = createClassExtractor(swiftClassConfig, { cacheEnclosingScopes: true });

function extendedDeclaration(node: SyntaxNode): SyntaxNode | undefined {
  if (!extensionType(node)) return undefined;
  const segments = swiftOwnerSegments(node);
  if (!segments) return undefined;
  const { root, declarations } = indexFor(node);
  let owner: ClassOwner | undefined = root;
  for (const segment of segments) owner = owner?.children?.get(segment);
  return owner && declarations.get(owner);
}

export const swiftClassExtractor: ClassExtractor = {
  ...declaredTypes,
  extract(node, fallback) {
    const declaration = extendedDeclaration(node);
    return declaredTypes.extract(declaration ?? node, fallback);
  },
  shouldSkipClassCapture({ definitionNode }) {
    return definitionNode != null && extendedDeclaration(definitionNode) !== undefined;
  },
};
