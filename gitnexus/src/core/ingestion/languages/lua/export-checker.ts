/**
 * Lua export checker.
 *
 * Lives under `languages/lua/` (not shared `export-detection.ts`) so shared
 * code stays language-agnostic and `DIR_LANG` validates every tree-sitter
 * literal against `tree-sitter-lua`.
 */

import type { ExportChecker } from '../../export-detection.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  assignmentLists,
  dottedRootIdentifier,
  dottedTablePath,
  expressionListValues,
  getLuaCallArguments,
  matchPositionalAssignmentLhs,
  variableListNames,
} from './ast-utils.js';
import { analyzeLuaFileOwners } from './table-owners.js';

function unwrapSetmetatableCall(tableCtor: SyntaxNode): SyntaxNode {
  const args = tableCtor.parent;
  if (args?.type !== 'arguments') return tableCtor;
  const call = args.parent;
  if (call?.type !== 'function_call') return tableCtor;
  const fnName = call.childForFieldName('name');
  if (fnName?.type !== 'identifier' || fnName.text !== 'setmetatable') return tableCtor;
  const callArgs = getLuaCallArguments(call);
  return callArgs[0]?.id === tableCtor.id ? call : tableCtor;
}

function moduleReturnedTableInfo(moduleReturnNode: SyntaxNode | null): {
  readonly returnedExprId: number | null;
  readonly returnedTableName: string | null;
} {
  if (!moduleReturnNode) return { returnedExprId: null, returnedTableName: null };
  const exprList = moduleReturnNode.namedChildren.find((c) => c.type === 'expression_list');
  const vals = expressionListValues(exprList);
  if (vals.length !== 1) return { returnedExprId: null, returnedTableName: null };
  const retExpr = vals[0];
  let returnedTableName = dottedTablePath(retExpr);
  if (!returnedTableName && retExpr.type === 'function_call') {
    const fnName = retExpr.childForFieldName('name');
    if (fnName?.type === 'identifier' && fnName.text === 'setmetatable') {
      const args = getLuaCallArguments(retExpr);
      if (args.length >= 1) returnedTableName = dottedTablePath(args[0]);
    }
  }
  return { returnedExprId: retExpr.id, returnedTableName };
}

function isModuleReturnedOwner(qualifiedName: string, returnedTableName: string | null): boolean {
  if (!returnedTableName) return false;
  return qualifiedName === returnedTableName || qualifiedName.startsWith(`${returnedTableName}.`);
}

function isModuleLocalName(root: SyntaxNode, name: string): boolean {
  for (const stmt of root.namedChildren) {
    if (stmt.type !== 'variable_declaration') continue;
    const assign = stmt.namedChildren.find((c) => c.type === 'assignment_statement');
    const varList = assign
      ? assignmentLists(assign).varList
      : (stmt.namedChildren.find((c) => c.type === 'variable_list') ?? null);
    for (const lhs of variableListNames(varList)) {
      if (lhs.type === 'identifier' && lhs.text === name) return true;
    }
  }
  return false;
}

function isFieldTableExported(fieldNode: SyntaxNode): boolean {
  const tableCtor = fieldNode.parent;
  if (!tableCtor || tableCtor.type !== 'table_constructor') return false;

  const root = tableCtor.tree.rootNode;
  const analysis = analyzeLuaFileOwners(root);
  const { returnedExprId, returnedTableName } = moduleReturnedTableInfo(analysis.moduleReturnNode);
  const initExpr = unwrapSetmetatableCall(tableCtor);

  // Direct module return: `return { value = 1 }` or `return setmetatable({ value = 1 }, mt)`.
  if (returnedExprId !== null && initExpr.id === returnedExprId) {
    return true;
  }

  // Owned table constructor: align field/method visibility with owner visibility.
  const owner = analysis.ownerByTableCtor.get(tableCtor.id);
  if (owner) {
    if (owner.isSyntheticFactory) return false;
    return !owner.isLocal || isModuleReturnedOwner(owner.qualifiedName, returnedTableName);
  }

  // Plain (unowned) table constructor: inspect its binding statement.
  const lhs = matchPositionalAssignmentLhs(initExpr);
  if (!lhs) return false;
  const assign = initExpr.parent?.parent;
  if (assign?.type !== 'assignment_statement') return false;

  if (assign.parent?.type === 'variable_declaration') {
    const isTopLevel = assign.parent.parent?.type === 'chunk';
    return (
      isTopLevel && lhs.type === 'identifier' && isModuleReturnedOwner(lhs.text, returnedTableName)
    );
  }

  // Non-local assignment (`M = { ... }` or `A.B = { ... }`): exported unless rooted at an unreturned module local.
  const lhsPath = dottedTablePath(lhs);
  if (!lhsPath) return false;
  const rootId = dottedRootIdentifier(lhs);
  if (rootId && isModuleLocalName(root, rootId.text)) {
    return isModuleReturnedOwner(lhsPath, returnedTableName);
  }
  return true;
}

export const luaExportChecker: ExportChecker = (node: SyntaxNode, _name: string): boolean => {
  let cur: SyntaxNode | null = node; // parse-worker.ts:2996 passes nameNode || definitionNode
  while (cur) {
    if (cur.type === 'field') return isFieldTableExported(cur);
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
