// gitnexus/src/core/ingestion/class-extractors/configs/typescript-javascript.ts

import { SupportedLanguages } from 'gitnexus-shared';
import type { ClassExtractionConfig } from '../../class-types.js';
import {
  findObjectLiteralBindingName,
  outerParenthesizedExpression,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import type { LanguageProvider } from '../../language-provider.js';
import { createClassExtractor } from '../generic.js';
import { positionQualifiedCallableName } from '../../workers/callable-id.js';
import {
  beginNamespaceExports,
  isDeclarationFileTree,
  namespacePublications,
} from '../../languages/typescript/namespace-exports.js';

const classDeclarations = new Set(['class_declaration', 'abstract_class_declaration']);
const repeatedClasses = new WeakMap<SyntaxNode['tree'], ReadonlySet<number>>();
const localDeclarationSites = [
  'enum_declaration',
  'interface_declaration',
  'type_alias_declaration',
];
const typeOwnerIndex = new WeakMap<
  SyntaxNode['tree'],
  { declarationFile: boolean; positions: ReadonlyMap<number, SyntaxNode['startPosition']> }
>();

function localBlock(node: SyntaxNode): SyntaxNode | undefined {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'statement_block' || parent.type === 'switch_body') {
      // Private members belong to their own namespace block. Public ones can
      // merge across declarations, including implicit exports in ambient code.
      const owner = parent.parent?.type;
      if (owner !== 'internal_module' && owner !== 'module' && owner !== 'ambient_declaration')
        return parent;
      if (node.parent?.id === parent.id && !namespacePublications(parent).implicit) return parent;
      return;
    }
  }
}

function memberOwnerKey(declaration: SyntaxNode): string | undefined {
  if (declaration.type === 'object') return findObjectLiteralBindingName(declaration)?.text;
  const name = declaration.childForFieldName('name')?.text;
  return name && (positionlessClassExtractor.qualifyScopeName!(declaration, name) ?? name);
}

function needsPosition(node: SyntaxNode): boolean {
  if (node.type === 'class') return true;
  if (!classDeclarations.has(node.type)) return false;
  // A file-level object and a nested class can both publish Owner.method.
  // Keep the public graph IDs of module declarations and unique local classes.
  if (!localBlock(node)) return false;
  const tree = node.tree;
  if (!tree) return false;
  let repeated = repeatedClasses.get(tree);
  if (!repeated) {
    const first = new Map<string, number>();
    const duplicates = new Set<number>();
    for (const declaration of tree.rootNode.descendantsOfType([...classDeclarations, 'object'])) {
      const name = memberOwnerKey(declaration);
      if (!name) continue;
      const prior = first.get(name);
      if (prior !== undefined) {
        duplicates.add(prior);
        duplicates.add(declaration.id);
      } else first.set(name, declaration.id);
    }
    repeatedClasses.set(tree, duplicates);
    repeated = duplicates;
  }
  return repeated.has(node.id);
}

// The first declaration in a scope anchors all of that scope's merged
// interfaces or enums. Aliases cannot merge and have historically used
// simple IDs, so even declarations in distinct namespaces can collide.
function declarationOwner(node: SyntaxNode): number | undefined {
  const block = localBlock(node);
  if (node.type === 'type_alias_declaration')
    return block || node.closest('statement_block') ? node.id : undefined;
  return block?.id;
}

function localDeclarationGroups(tree: SyntaxNode['tree']) {
  const groups = new Map<string, Map<number, SyntaxNode[]>>();
  for (const decl of tree.rootNode.descendantsOfType(localDeclarationSites)) {
    const simple = decl.childForFieldName('name')?.text;
    if (!simple) continue;
    const name =
      decl.type === 'type_alias_declaration'
        ? simple
        : (positionlessClassExtractor.qualifyScopeName?.(decl, simple) ?? simple);
    const key = decl.type + ':' + name;
    let scopes = groups.get(key);
    if (!scopes) {
      scopes = new Map();
      groups.set(key, scopes);
    }
    const owner = declarationOwner(decl) ?? 0;
    const group = scopes.get(owner);
    if (group) group.push(decl);
    else scopes.set(owner, [decl]);
  }
  return groups;
}

function localDeclarationPositions(tree: SyntaxNode['tree']) {
  // The first qualified-name lookup can precede registration of the file path.
  const declarationFile = isDeclarationFileTree(tree);
  const cached = typeOwnerIndex.get(tree);
  if (cached?.declarationFile === declarationFile) return cached.positions;
  const positions = new Map<number, SyntaxNode['startPosition']>();
  for (const scopes of localDeclarationGroups(tree).values()) {
    if (scopes.size === 1) continue;
    for (const [owner, group] of scopes) {
      if (owner === 0) continue;
      const position = group[0].startPosition;
      for (const decl of group) positions.set(decl.id, position);
    }
  }
  typeOwnerIndex.set(tree, { declarationFile, positions });
  return positions;
}

function localTypeName(node: SyntaxNode, name: string): string | undefined {
  if (node.type === 'internal_module') {
    const parent = node.parent;
    const body = parent?.type === 'expression_statement' ? parent.parent : parent;
    // A private subnamespace can merge within one block, but not across
    // separate declarations of its enclosing namespace.
    if (
      body?.type === 'statement_block' &&
      (body.parent?.type === 'internal_module' || body.parent?.type === 'module') &&
      !namespacePublications(body).implicit
    )
      return positionQualifiedCallableName(name, body.startPosition);
  }
  if (!localDeclarationSites.includes(node.type))
    return needsPosition(node)
      ? positionQualifiedCallableName(name, node.startPosition)
      : undefined;
  if (!node.tree || declarationOwner(node) === undefined) return;
  const anchor = localDeclarationPositions(node.tree).get(node.id);
  return anchor && positionQualifiedCallableName(name, anchor);
}

const shared: Omit<ClassExtractionConfig, 'language'> = {
  // Nested class expressions and their member-owner edges must use the same
  // qualified identity, including when an outer class has the same name.
  qualifiedNodeId: true,
  typeDeclarationNodes: [
    'class',
    'class_declaration',
    'abstract_class_declaration',
    'interface_declaration',
    'enum_declaration',
  ],
  ancestorScopeNodeTypes: [
    'internal_module',
    'module',
    'class',
    'class_declaration',
    'abstract_class_declaration',
    'interface_declaration',
    'enum_declaration',
  ],
  extractScopeSegments(node) {
    const name = node.childForFieldName('name');
    const localName = name && localTypeName(node, name.text);
    return localName ? [localName] : undefined;
  },
};

const groupedClassKeywords = new WeakMap<SyntaxNode['tree'], Map<number, SyntaxNode | undefined>>();

function defaultKeyword(statement: SyntaxNode | null): SyntaxNode | undefined {
  if (statement?.type === 'export_statement')
    return statement.children.find((child) => child.type === 'default');
}

/** ECMAScript named evaluation carries `default` through grouping parentheses. */
export function anonymousDefaultKeyword(node: SyntaxNode): SyntaxNode | undefined {
  if (node.type === 'class') return anonymousDefaultClassKeyword(node);
  if (node.childForFieldName('name')) return;
  return defaultKeyword(outerParenthesizedExpression(node).parent);
}

/** Mutable and explicitly typed variables do not identify this exact class. */
function classInitializerName(declarator: SyntaxNode | null): SyntaxNode | undefined {
  if (declarator?.type !== 'variable_declarator') return defaultKeyword(declarator);
  if (declarator.parent?.firstChild?.type !== 'const' || declarator.childForFieldName('type'))
    return;
  const name = declarator.childForFieldName('name');
  if (name?.type === 'identifier') return name;
}

export function classExpressionBinding(node: SyntaxNode): SyntaxNode | undefined {
  const name = classExpressionName(node);
  return name?.type === 'identifier' ? name : undefined;
}

/** Preserve the private name of a named class expression. */
export function classNameAnchor(node: SyntaxNode): SyntaxNode | undefined {
  return node.childForFieldName('name') ?? classExpressionName(node);
}

export function anonymousDefaultClassKeyword(node: SyntaxNode): SyntaxNode | undefined {
  if (node.type !== 'class' || node.childForFieldName('name')) return;
  const name = classExpressionName(node);
  return name?.type === 'default' ? name : undefined;
}

function classExpressionName(node: SyntaxNode): SyntaxNode | undefined {
  if (node.type !== 'class') return;
  const parent = node.parent;
  if (parent?.type !== 'parenthesized_expression') return classInitializerName(parent);
  // Extraction asks for the enclosing class of each member. Follow deep grouping once per class.
  const tree = node.tree;
  let keywords = tree && groupedClassKeywords.get(tree);
  if (keywords?.has(node.id)) return keywords.get(node.id);
  const keyword = classInitializerName(outerParenthesizedExpression(parent).parent);
  if (tree) {
    if (!keywords) {
      keywords = new Map();
      groupedClassKeywords.set(tree, keywords);
    }
    keywords.set(node.id, keyword);
  }
  return keyword;
}

function anonymousDefaultClassName(node: SyntaxNode): string | undefined {
  if (node.type === 'class' && !node.childForFieldName('name'))
    return classExpressionName(node)?.text;
}

export const typescriptClassConfig: ClassExtractionConfig = {
  ...shared,
  language: SupportedLanguages.TypeScript,
  extractName: anonymousDefaultClassName,
};

export const javascriptClassConfig: ClassExtractionConfig = {
  ...shared,
  language: SupportedLanguages.JavaScript,
  extractName: anonymousDefaultClassName,
};

// Use the same enclosing namespace and class segments as the published ID,
// before any local position suffix is added.
const positionlessClassExtractor = createClassExtractor({
  ...typescriptClassConfig,
  extractScopeSegments: undefined,
});

export const vueClassConfig: ClassExtractionConfig = {
  ...shared,
  language: SupportedLanguages.Vue,
};

/** Expressions can reuse a local name in sibling factories or methods. */
export const createTsJsClassExtractor = (config: ClassExtractionConfig) => {
  const extractor = createClassExtractor(config);
  const extract: typeof extractor.extract = (node, fallback) => {
    // Direct extraction can precede scope capture. Register the file before caching owners.
    if (config.language === SupportedLanguages.TypeScript && fallback?.filePath && node.tree)
      beginNamespaceExports(node.tree, fallback.filePath);
    const owner = extractor.extract(node, fallback);
    const qualifiedName = owner && localTypeName(node, owner.qualifiedName);
    return owner && qualifiedName ? { ...owner, qualifiedName } : owner;
  };
  return {
    ...extractor,
    extract,
    extractQualifiedName: (node: Parameters<typeof extract>[0], name: string) =>
      node.type === 'type_alias_declaration'
        ? (localTypeName(node, name) ?? null)
        : (extract(node, { name })?.qualifiedName ?? null),
    // Keep the simple ID for a unique type alias.
    qualifyScopeName: (node: Parameters<typeof extract>[0], name: string) =>
      node.type === 'type_alias_declaration'
        ? name
        : (extractor.qualifyScopeName?.(node, name) ?? name),
  };
};

const ownerExtractor = createTsJsClassExtractor(typescriptClassConfig);

/** Only direct namespace declarations take the enclosing namespace path.
 * Nested callables already have a position-qualified enclosing function. */
export function namespaceCallableName(node: SyntaxNode, name: string): string | undefined {
  let parent = node.parent;
  if (node.type === 'variable_declarator') parent = parent?.parent;
  if (parent?.type === 'ambient_declaration') parent = parent.parent;
  const exported = parent?.type === 'export_statement';
  if (exported) parent = parent.parent;
  if (parent?.type !== 'statement_block') return;
  const owner = parent.parent?.type;
  if (owner !== 'internal_module' && owner !== 'module') return;
  const fullName = ownerExtractor.qualifyScopeName?.(node, name);
  if (!fullName) return;
  // The worker already prefixes a module owner. Keep nested namespace
  // segments in the callable's own name.
  const moduleName = parent.closest('module')?.childForFieldName('name')?.text;
  const qualified =
    moduleName && fullName.startsWith(moduleName + '.')
      ? fullName.slice(moduleName.length + 1)
      : fullName;
  if (exported || namespacePublications(parent).implicit) return qualified;
  return positionQualifiedCallableName(qualified, parent.startPosition);
}

/** Use the definition's qualified name for both the owner and its member IDs. */
export const resolveTsJsContainerTypeOwner = ((node: SyntaxNode) => {
  if (node.type === 'type_alias_declaration') {
    const id = node.childForFieldName('name');
    const name = id && localTypeName(node, id.text);
    return name ? { name, label: 'TypeAlias' } : null;
  }
  const owner = ownerExtractor.extract(node);
  return owner === null ? null : { name: owner.qualifiedName, label: owner.type };
}) satisfies NonNullable<LanguageProvider['resolveContainerTypeOwner']>;

/** A class expression with no graph owner still owns its members lexically. */
export const resolveTsJsEnclosingTypeOwner = ((node: SyntaxNode) =>
  resolveTsJsContainerTypeOwner(node) ??
  (node.type === 'class' ? false : null)) satisfies NonNullable<
  LanguageProvider['resolveContainerTypeOwner']
>;
