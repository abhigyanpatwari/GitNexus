/**
 * Lua owner hooks for the shared ingestion pipeline (`parse-worker.ts`).
 */

import type { DefinitionPropertiesContext } from '../../language-provider.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { dottedTablePath } from './ast-utils.js';
import {
  enclosingTableConstructor,
  isOwnedInlineTableMember,
  ownedTableQualifiedName,
  resolveLuaOwnerHint,
} from './table-owners.js';

function isMethodNamePosition(node: SyntaxNode): boolean {
  if (node.parent?.type === 'function_declaration') {
    return node.parent.childForFieldName('name')?.id === node.id;
  }
  return false;
}

/** `LanguageProvider.resolveMemberOwnerNode` for Lua (MUST return `null`, never `undefined`). */
export const luaResolveMemberOwnerNode = (defNode: SyntaxNode): SyntaxNode | null =>
  isOwnedInlineTableMember(defNode) ? enclosingTableConstructor(defNode) : null;

/** `LanguageProvider.resolveDetachedOwnerName` for Lua. */
export const luaResolveDetachedOwnerName = (ancestor: SyntaxNode): string | undefined => {
  if (ancestor.type === 'field') return ownedTableQualifiedName(ancestor.parent);
  if (ancestor.type === 'function_declaration') {
    const name = ancestor.childForFieldName('name');
    if (name?.type === 'dot_index_expression' || name?.type === 'method_index_expression') {
      return dottedTablePath(name.childForFieldName('table')) ?? undefined;
    }
    return undefined;
  }
  if (ancestor.type === 'dot_index_expression' || ancestor.type === 'method_index_expression') {
    return isMethodNamePosition(ancestor)
      ? (dottedTablePath(ancestor.childForFieldName('table')) ?? undefined)
      : undefined;
  }
  return undefined;
};

/** `LanguageProvider.definitionPropertiesExtractor` for Lua. */
export const luaDefinitionProperties = (
  ctx: DefinitionPropertiesContext,
): Readonly<Record<string, unknown>> | undefined => {
  if (ctx.nodeLabel !== 'Method' && ctx.nodeLabel !== 'Property') return undefined;
  const hint = resolveLuaOwnerHint(ctx.definitionNode, ctx.nodeLabel);
  return hint ? { ownerNameHint: hint.qualifiedName, ownerIsLocal: hint.isLocal } : undefined;
};
