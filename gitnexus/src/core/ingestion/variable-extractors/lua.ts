/**
 * Lua variable extractor — matches per-identifier LHS nodes inside
 * `variable_declaration` (matching `@definition.variable` anchors) and reads
 * per-identifier Lua 5.4 `<const>` attributes and leading `---@type` annotations.
 */

import { SupportedLanguages } from 'gitnexus-shared';
import type { SyntaxNode } from '../utils/ast-helpers.js';
import type {
  VariableExtractor,
  VariableExtractorContext,
  VariableInfo,
} from '../variable-types.js';
import {
  getLuaLocalAttribute,
  hasEnclosingCallable,
  variableListNames,
} from '../languages/lua/ast-utils.js';
import { parseLeadingLuaLsAnnotations } from '../languages/lua/luals.js';

function enclosingVariableDeclaration(lhsId: SyntaxNode): SyntaxNode | null {
  const varList = lhsId.parent;
  if (!varList || varList.type !== 'variable_list') return null;
  const parent = varList.parent;
  if (parent?.type === 'variable_declaration') return parent;
  if (parent?.type === 'assignment_statement' && parent.parent?.type === 'variable_declaration') {
    return parent.parent;
  }
  return null;
}

function extractLuaVariableInfoForLhs(
  node: SyntaxNode,
  ctx: VariableExtractorContext,
): VariableInfo[] {
  if (node.type !== 'identifier') return [];
  const varDecl = enclosingVariableDeclaration(node);
  if (!varDecl) return [];

  const varList = node.parent;
  const names = variableListNames(varList);
  const lhsIndex = names.findIndex((n) => n.id === node.id);
  if (lhsIndex < 0) return [];

  const attr = getLuaLocalAttribute(node);
  const isConst = attr === 'const';
  const luals = parseLeadingLuaLsAnnotations(varDecl);
  const rawType =
    luals.types[0]?.rawTypes[lhsIndex] ??
    (names.length === 1 ? luals.types[0]?.rawTypes[0] : undefined);

  return [
    {
      name: node.text,
      type: rawType ?? null,
      visibility: 'private',
      isConst,
      isStatic: false,
      isMutable: !isConst,
      scope: hasEnclosingCallable(varDecl) ? 'block' : 'file',
      sourceFile: ctx.filePath,
      line: node.startPosition.row + 1,
    },
  ];
}

export const luaVariableExtractor: VariableExtractor = {
  language: SupportedLanguages.Lua,
  isVariableDeclaration: (node) =>
    node.type === 'identifier' && enclosingVariableDeclaration(node) !== null,
  extract(node, ctx) {
    return this.extractAll(node, ctx)[0] ?? null;
  },
  extractAll(node, ctx) {
    return extractLuaVariableInfoForLhs(node, ctx);
  },
};
