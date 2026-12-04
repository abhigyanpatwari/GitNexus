import type { SyntaxNode } from '../utils/ast-helpers.js';
import type { NodeLabel } from 'gitnexus-shared';
import type {
  ClassExtractionConfig,
  ClassExtractor,
  ClassLikeNodeLabel,
  ExtractedClassSymbol,
} from '../class-types.js';
import { splitQualifiedName } from '../utils/qualified-name.js';

const DEFAULT_SCOPE_NAME_NODE_TYPES = new Set([
  'nested_namespace_specifier',
  'scoped_identifier',
  'scoped_type_identifier',
  'qualified_name',
  'namespace_name',
  'namespace_identifier',
  'package_identifier',
  'type_identifier',
  'identifier',
  'name',
  'constant',
]);

const DEFAULT_TYPE_NAME_NODE_TYPES = new Set([
  'type_identifier',
  'identifier',
  'simple_identifier',
  'namespace_identifier',
  'constant',
  'name',
]);

const DEFAULT_LABEL_BY_NODE_TYPE: Record<string, ClassLikeNodeLabel> = {
  class_declaration: 'Class',
  abstract_class_declaration: 'Class',
  interface_declaration: 'Interface',
  struct_declaration: 'Struct',
  record_declaration: 'Record',
  enum_declaration: 'Enum',
  class_definition: 'Class',
  struct_specifier: 'Struct',
  class_specifier: 'Class',
  enum_specifier: 'Enum',
  struct_item: 'Struct',
  enum_item: 'Enum',
  class: 'Class',
  object_declaration: 'Class',
  companion_object: 'Class',
  protocol_declaration: 'Interface',
  extension_declaration: 'Class',
};

const CLASS_LIKE_LABELS = new Set<ClassLikeNodeLabel>([
  'Class',
  'Struct',
  'Interface',
  'Enum',
  'Record',
  'Union',
]);

const extractScopeSegmentsFromNode = (
  scopeNode: SyntaxNode,
  scopeNameNodeTypes: ReadonlySet<string>,
): string[] => {
  const nameNode =
    scopeNode.childForFieldName?.('name') ??
    scopeNode.namedChildren?.find((child) => scopeNameNodeTypes.has(child.type));
  return nameNode ? splitQualifiedName(nameNode.text) : [];
};

export const extractTypeNameFromNode = (node: SyntaxNode): string | undefined => {
  const nameField = node.childForFieldName?.('name');
  if (nameField) return nameField.text;
  const nameChild = node.namedChildren?.find((child) =>
    DEFAULT_TYPE_NAME_NODE_TYPES.has(child.type),
  );
  return nameChild?.text;
};

const isClassLikeLabel = (label: NodeLabel | null | undefined): label is ClassLikeNodeLabel =>
  label !== undefined && label !== null && CLASS_LIKE_LABELS.has(label as ClassLikeNodeLabel);

export function createScopeSegmentReader(config: ClassExtractionConfig) {
  const scopeNameNodeTypes = new Set([
    ...DEFAULT_SCOPE_NAME_NODE_TYPES,
    ...(config.scopeNameNodeTypes ?? []),
  ]);

  return (scopeNode: SyntaxNode): string[] =>
    config.extractScopeSegments?.(scopeNode) ??
    extractScopeSegmentsFromNode(scopeNode, scopeNameNodeTypes);
}

export function createClassExtractor(
  config: ClassExtractionConfig,
  options: { cacheEnclosingScopes?: boolean } = {},
): ClassExtractor {
  const typeDeclarationSet = new Set(config.typeDeclarationNodes);
  const fileScopeSet = new Set(config.fileScopeNodeTypes ?? []);
  const ancestorScopeSet = new Set(config.ancestorScopeNodeTypes ?? []);
  const readScopeSegments = createScopeSegmentReader(config);

  const EMPTY_SEGMENTS: readonly string[] = Object.freeze([]);

  const collectFileScopeSegments = (node: SyntaxNode): readonly string[] => {
    let root = node.tree?.rootNode;
    if (!root) {
      root = node;
      while (root.parent) root = root.parent;
    }
    const segments: string[] = [];
    for (const child of root.namedChildren ?? []) {
      if (fileScopeSet.has(child.type)) {
        segments.push(...readScopeSegments(child));
      }
    }
    return Object.freeze(segments);
  };

  // File-scope segments (the root's file-scope children read through this extractor's
  // fixed config) are identical for every class in one parse tree, so read them once per
  // tree rather than re-walking root.namedChildren per class (O(N^2) wrapper allocations
  // for N top-level classes). Keyed by the Tree object, not the root SyntaxNode: node
  // wrappers are re-created on navigation and have no stable identity.
  const fileScopeSegmentsByTree = new WeakMap<SyntaxNode['tree'], readonly string[]>();

  const fileScopeSegmentsFor = (node: SyntaxNode): readonly string[] => {
    if (fileScopeSet.size === 0) return EMPTY_SEGMENTS;
    const tree: SyntaxNode['tree'] | undefined = node.tree;
    if (!tree) return collectFileScopeSegments(node);
    let segments = fileScopeSegmentsByTree.get(tree);
    if (segments === undefined) {
      segments = collectFileScopeSegments(node);
      fileScopeSegmentsByTree.set(tree, segments);
    }
    return segments;
  };

  // Tree-sitter finds a node's parent by descending from the root. Index enclosing
  // scopes in source order so short names below deep blocks need no root descents.
  type ScopePath = { parent: ScopePath | null; segments: readonly string[] };
  type Scope = { node: SyntaxNode; parent: Scope | null; path?: ScopePath | null };
  const scopeKinds = [...new Set([...typeDeclarationSet, ...ancestorScopeSet])];
  type SinglePath = { id: number; path: ScopePath | null };
  const scopesByTree = new WeakMap<SyntaxNode['tree'], SinglePath | Map<number, Scope | null>>();
  const extendPath = (path: ScopePath | null, node: SyntaxNode): ScopePath | null => {
    const segments = readScopeSegments(node);
    return segments.length ? { parent: path, segments } : path;
  };

  // Follow the requested path from root once. A file with just one requested
  // type, including repeated queries of that type, need not scan unrelated bodies.
  function firstPath(root: SyntaxNode, node: SyntaxNode): ScopePath | null | undefined {
    let current: SyntaxNode | null = root;
    let path: ScopePath | null = null;
    while (current && current.id !== node.id) {
      if (ancestorScopeSet.has(current.type)) path = extendPath(path, current);
      current = current.childWithDescendant(node);
    }
    return current ? path : undefined;
  }

  function indexScopes(root: SyntaxNode) {
    const scopes = new Map<number, Scope | null>();
    const stack: Array<{ end: number; scope: Scope }> = [];
    for (const item of root.descendantsOfType(scopeKinds)) {
      let enclosing = stack.at(-1);
      while (enclosing && enclosing.end <= item.startIndex) {
        stack.pop();
        enclosing = stack.at(-1);
      }
      const parent = enclosing?.scope ?? null;
      scopes.set(item.id, parent);
      if (ancestorScopeSet.has(item.type)) {
        stack.push({ end: item.endIndex, scope: { node: item, parent } });
      }
    }
    return scopes;
  }

  function materializePath(scope: Scope | null | undefined): ScopePath | null | undefined {
    if (scope === undefined) return undefined;
    // Read names only when the caller needs this path. Empty scopes share their
    // parent's resolved path, so subsequent reads charge only returned segments.
    const pending: Scope[] = [];
    while (scope && scope.path === undefined) {
      pending.push(scope);
      scope = scope.parent;
    }
    let path = scope?.path ?? null;
    for (let i = pending.length - 1; i >= 0; i--) {
      const entry = pending[i];
      path = extendPath(path, entry.node);
      entry.path = path;
    }
    return path;
  }

  function enclosingPath(node: SyntaxNode): ScopePath | null | undefined {
    if (!options.cacheEnclosingScopes || !node.tree || typeof node.id !== 'number')
      return undefined;
    const cached = scopesByTree.get(node.tree);
    if (cached instanceof Map) return materializePath(cached.get(node.id));
    if (cached?.id === node.id) return cached.path;
    const root = node.tree.rootNode;
    if (!cached && typeof root?.childWithDescendant === 'function') {
      const path = firstPath(root, node);
      if (path !== undefined) {
        scopesByTree.set(node.tree, { id: node.id, path });
        return path;
      }
    }
    if (typeof root?.descendantsOfType !== 'function') return undefined;
    const scopes = indexScopes(root);
    scopesByTree.set(node.tree, scopes);
    return materializePath(scopes.get(node.id));
  }

  const buildQualifiedName = (node: SyntaxNode, simpleName: string): string => {
    const fileScopeSegments = fileScopeSegmentsFor(node);
    const ancestorScopes: Array<readonly string[]> = [];
    const indexed = enclosingPath(node);
    if (indexed !== undefined) {
      for (let scope = indexed; scope; scope = scope.parent) {
        ancestorScopes.push(scope.segments);
      }
    } else {
      let current = node.parent;
      while (current) {
        if (ancestorScopeSet.has(current.type)) {
          const segments = readScopeSegments(current);
          if (segments.length > 0) ancestorScopes.push(segments);
        }
        current = current.parent;
      }
    }

    return [
      ...fileScopeSegments,
      ...ancestorScopes.reverse().flat(),
      ...splitQualifiedName(simpleName),
    ]
      .filter(Boolean)
      .join('.');
  };

  const extract = (
    node: SyntaxNode,
    fallback?: {
      name?: string;
      type?: NodeLabel | null;
      filePath?: string;
    },
  ): ExtractedClassSymbol | null => {
    if (!typeDeclarationSet.has(node.type)) return null;

    const name =
      config.extractName?.(node, fallback?.filePath) ??
      extractTypeNameFromNode(node) ??
      fallback?.name;
    const type =
      config.extractType?.(node) ??
      DEFAULT_LABEL_BY_NODE_TYPE[node.type] ??
      (isClassLikeLabel(fallback?.type) ? fallback.type : undefined);

    if (!name || !type) return null;

    const templateArguments = config.extractTemplateArguments?.(node);
    return {
      name,
      type,
      qualifiedName: buildQualifiedName(node, name) || name,
      ...(templateArguments !== undefined ? { templateArguments } : {}),
    };
  };

  return {
    language: config.language,
    qualifiedNodeId: config.qualifiedNodeId ?? false,
    qualifiedMemberIds: (config.qualifiedNodeId && config.qualifiedMemberIds) ?? false,

    isTypeDeclaration(node: SyntaxNode): boolean {
      return typeDeclarationSet.has(node.type);
    },

    extract,

    extractQualifiedName(node: SyntaxNode, simpleName: string): string | null {
      return extract(node, { name: simpleName })?.qualifiedName ?? null;
    },

    // #1991: qualify a non-typeDeclaration scope node (e.g. a Ruby `module` → Trait)
    // by the same ancestor-scope walk the node-id path uses, so two same-tail nested
    // mixin modules stay distinct. extract()/extractQualifiedName cannot be reused —
    // they bail on non-typeDeclarations (a module is not in typeDeclarationNodes).
    qualifyScopeName(node: SyntaxNode, simpleName: string): string {
      return buildQualifiedName(node, simpleName);
    },

    shouldSkipClassCapture(context): boolean {
      return config.shouldSkipClassCapture?.(context) ?? false;
    },

    extractTemplateArgumentsFromCapture(context): string[] | undefined {
      return config.extractTemplateArgumentsFromCapture?.(context);
    },
  };
}
