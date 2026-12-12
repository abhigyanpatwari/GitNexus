/**
 * Lua export checker.
 *
 * Lives under `languages/lua/` (not shared `export-detection.ts`) so shared
 * code stays language-agnostic and `DIR_LANG` validates every tree-sitter
 * literal against `tree-sitter-lua`.
 */

import type { ExportChecker } from '../../export-detection.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

export const luaExportChecker: ExportChecker = (node: SyntaxNode, _name: string): boolean => {
  let cur: SyntaxNode | null = node; // parse-worker.ts:2996 passes nameNode || definitionNode
  while (cur) {
    if (cur.type === 'field') return true;
    if (cur.type === 'function_declaration') return cur.firstChild?.type !== 'local';
    if (cur.type === 'assignment_statement') return cur.parent?.type !== 'variable_declaration';
    if (cur.type === 'variable_declaration') return false;
    if (
      cur.type === 'block' ||
      cur.type === 'chunk' ||
      cur.type === 'table_constructor' ||
      cur.type === 'function_definition'
    ) {
      return false;
    }
    cur = cur.parent;
  }
  return false;
};
