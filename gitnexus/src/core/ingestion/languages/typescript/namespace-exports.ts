import { collectEsmExportEvidence, localExportSpecifiers } from '../../ts-js-export-marker.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalModuleExportName } from '../../utils/ecmascript-literals.js';
import { fixedNodeModuleFormat } from './cjs-export-assignment.js';

/** Export clauses and assignments end implicit publication in an ambient
 * container. A modifier on a declaration and `export as namespace` do not. */
function isExplicitExport(statement: SyntaxNode) {
  if (statement.type !== 'export_statement' || statement.childForFieldName('declaration'))
    return false;
  const value = statement.childForFieldName('value');
  if (value)
    return (
      value.type !== 'class' &&
      value.type !== 'function_expression' &&
      value.type !== 'generator_function'
    );
  return !statement.children.some((token) => token.type === 'namespace');
}

/** The file and each of its ambient namespaces own independent export lists. */
export function collectTsExportEvidence(root: SyntaxNode, filePath: string, sourceText: string) {
  beginNamespaceExports(root.tree, filePath);
  if (
    isDeclarationFileTree(root.tree) &&
    (!sourceText.includes('export') || !root.namedChildren.some(isExplicitExport))
  )
    return;
  return collectEsmExportEvidence(root, sourceText, fixedNodeModuleFormat(filePath));
}

type NamespaceAliases = Map<string, { values: Set<string>; types: Set<string> }>;

function collectNamespaceAliases(
  statement: SyntaxNode,
  clause: SyntaxNode,
  aliases: NamespaceAliases,
) {
  for (const { name, publicName, typeOnly } of localExportSpecifiers(statement, clause)) {
    const key = canonicalModuleExportName(publicName.text);
    if (key === null) continue;
    let entry = aliases.get(name);
    if (!entry) {
      entry = { values: new Set(), types: new Set() };
      aliases.set(name, entry);
    }
    (typeOnly ? entry.types : entry.values).add(key);
  }
}

/** Each ambient namespace block owns its export list, even when declarations merge. */
function namespaceExportEvidence(body: SyntaxNode) {
  const ambient = isDeclarationFileTree(body.tree) || body.closest('ambient_declaration') !== null;
  const aliases: NamespaceAliases = new Map();
  if (!ambient) return { implicit: false, aliases };
  let implicit = true;
  for (const statement of body.namedChildren) {
    if (!isExplicitExport(statement)) continue;
    implicit = false;
    const clause = statement.namedChildren.find((child) => child.type === 'export_clause');
    if (clause && !statement.childForFieldName('source'))
      collectNamespaceAliases(statement, clause, aliases);
  }
  return { implicit, aliases };
}

const declarationFiles = new WeakSet<SyntaxNode['tree']>();
const publicationsByTree = new WeakMap<
  SyntaxNode['tree'],
  Map<number, ReturnType<typeof namespaceExportEvidence>>
>();

export function isDeclarationFileTree(tree: SyntaxNode['tree']): boolean {
  return declarationFiles.has(tree);
}

/** Declaration files can omit the declare keyword on exported namespaces. */
export function beginNamespaceExports(tree: SyntaxNode['tree'], filePath: string) {
  if (!/\.d\.[cm]?ts$/i.test(filePath) || declarationFiles.has(tree)) return;
  declarationFiles.add(tree);
  publicationsByTree.delete(tree);
}

/** Scope captures and graph IDs must agree on the visibility of a bare member. */
export function namespacePublications(body: SyntaxNode) {
  let bodies = publicationsByTree.get(body.tree);
  if (!bodies) {
    bodies = new Map();
    publicationsByTree.set(body.tree, bodies);
  }
  let publications = bodies.get(body.id);
  if (!publications) {
    publications = namespaceExportEvidence(body);
    bodies.set(body.id, publications);
  }
  return publications;
}
