/**
 * How a member finds its owner on the worker path: the owner name that
 * qualifies the member's id, and the owner's class node.
 *
 * Extracted from `parse-worker.ts`, which posts a `ready` message to
 * `parentPort` at import and therefore cannot be value-imported by a unit test
 * (see `callable-id.ts`). These functions are pure.
 */

import type { LanguageProvider } from '../language-provider.js';
import { singleLineName, type EnclosingClassInfo, type SyntaxNode } from '../utils/ast-helpers.js';
import { stripTemplateArguments } from '../utils/template-arguments.js';
import { normalizeQualifiedName } from '../utils/qualified-name.js';
import { classNodeIndex } from './class-node-index.js';

const POINTER_OR_REFERENCE_DECLARATORS = new Set(['pointer_declarator', 'reference_declarator']);

/**
 * #1978: the class-extractor's qualifier for the owner walk when the language
 * opts into qualified node ids, so a nested member's owner resolves to the
 * *qualified* class id (Outer.Inner). Undefined when off → byte-identical ids.
 * Mirrors parsing-processor.ts.
 */
export const getQualifiedOwnerNameForProvider = (
  provider: LanguageProvider,
): ((node: SyntaxNode, simpleName: string) => string | null) | undefined => {
  const extractor = provider.classExtractor;
  if (extractor?.qualifiedNodeId !== true) return undefined;
  return (node: SyntaxNode, simpleName: string): string | null =>
    // #1991: LOCKSTEP — a module owner that is not a typeDeclaration makes
    // extractQualifiedName return null; fall back to the scope walk so a method
    // inside a nested module owns through the SAME qualified id its node uses.
    extractor.extractQualifiedName(node, simpleName) ??
    extractor.qualifyScopeName?.(node, simpleName) ??
    null;
};

/**
 * The detached owner (an out-of-line definition's written class) names a
 * callable only for languages that opt into qualified member ids, so callables
 * in every other language keep the ids they had before that opt-in existed.
 * The written owner can span lines, so it is named on one line like the
 * in-class owner (#4384).
 */
export const detachedMemberOwner = (
  provider: LanguageProvider,
  node: SyntaxNode,
): string | undefined => {
  const owner =
    provider.classExtractor?.qualifiedMemberIds === true
      ? provider.resolveDetachedOwnerName?.(node)
      : undefined;
  return owner === undefined ? undefined : singleLineName(owner);
};

/** The owner name a member id is qualified by (the qualified name when the language opts in). */
export const memberOwnerName = (info: EnclosingClassInfo | null | undefined): string | undefined =>
  info?.qualifiedClassName ?? info?.className;

/** Prefer the exact owner. Fall back to the primary for a dependent name. */
function findClassNodeByOwnerName(
  node: SyntaxNode,
  owner: string,
  provider?: LanguageProvider,
): SyntaxNode | null {
  const { byQualified } = classNodeIndex(node.tree.rootNode, provider);
  const key = provider?.classOwnerKey?.(node, owner);
  const exact = byQualified.get(key ?? owner);
  if (exact) return exact;
  if (key !== undefined) return byQualified.get(stripTemplateArguments(key)) ?? null;
  const normalized = normalizeQualifiedName(owner);
  return byQualified.get(normalized) ?? byQualified.get(stripTemplateArguments(normalized)) ?? null;
}

/**
 * The `function_declarator` under a definition's declarator, unwrapping
 * pointer/reference chains (`int** Foo::bar()` has pointer_declarator →
 * pointer_declarator → function_declarator).
 */
function unwrapFunctionDeclarator(declarator: SyntaxNode): SyntaxNode | null {
  if (declarator.type === 'function_declarator') return declarator;
  let current: SyntaxNode | undefined = declarator;
  while (current) {
    const children: SyntaxNode[] = current.namedChildren;
    const funcDecl = children.find((c) => c.type === 'function_declarator');
    if (funcDecl) return funcDecl;
    current = children.find((c) => POINTER_OR_REFERENCE_DECLARATORS.has(c.type));
  }
  return null;
}

/**
 * For an out-of-class method definition (e.g. `void Foo::bar() {}`), the class
 * declaration in the file's AST that owns it, or null. A provider that names
 * the definition's detached owner answers first; otherwise the owner is the
 * class the qualified declarator's scope names.
 */
export function findClassNodeByQualifiedName(
  node: SyntaxNode,
  provider?: LanguageProvider,
): SyntaxNode | null {
  const detachedOwner = provider?.resolveDetachedOwnerName?.(node);
  if (detachedOwner !== undefined) {
    return findClassNodeByOwnerName(node, detachedOwner, provider);
  }
  const declarator = node.childForFieldName('declarator');
  const funcDecl = declarator ? unwrapFunctionDeclarator(declarator) : null;
  // Only a qualified name (`Foo::bar`) names its class.
  const innerDecl = funcDecl?.childForFieldName('declarator');
  const scope =
    innerDecl?.type === 'qualified_identifier' ? innerDecl.childForFieldName('scope') : null;
  return scope
    ? (classNodeIndex(node.tree.rootNode, provider).byName.get(scope.text) ?? null)
    : null;
}
