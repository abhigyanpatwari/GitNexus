/**
 * Lua method extractor — hand-written because Lua methods appear across four
 * syntactic shapes: `function M.f()`, `function M:f()`, `M.f = function() end`,
 * and inline table-constructor fields `{ f = function() end }`.
 */

import { SupportedLanguages } from 'gitnexus-shared';
import type {
  ExtractedMethods,
  MethodExtractor,
  MethodExtractorContext,
  MethodInfo,
  ParameterInfo,
} from '../method-types.js';
import type { SyntaxNode } from '../utils/ast-helpers.js';
import {
  climbLuaDocAnchor,
  dottedTablePath,
  hasEnclosingCallable,
  leafFieldOrMethodName,
  matchPositionalAssignmentLhs,
} from '../languages/lua/ast-utils.js';
import { parseLeadingLuaLsAnnotations } from '../languages/lua/luals.js';
import {
  getOwnerForTableConstructor,
  isOwnedInlineTableMember,
  resolveLuaMethodOwner,
} from '../languages/lua/table-owners.js';

function extractLuaParameters(fnNode: SyntaxNode): readonly Readonly<ParameterInfo>[] {
  const anchor = climbLuaDocAnchor(fnNode);
  const luals = parseLeadingLuaLsAnnotations(anchor);
  const paramTypeMap = new Map<string, { rawType: string; optional: boolean }>();
  for (const p of luals.params) {
    if (!paramTypeMap.has(p.name)) {
      paramTypeMap.set(p.name, { rawType: p.rawType, optional: p.optional });
    }
  }

  const paramsNode = fnNode.childForFieldName('parameters');
  if (!paramsNode) return [];

  const params: ParameterInfo[] = [];
  for (const child of paramsNode.namedChildren) {
    if (child.type === 'identifier') {
      const ann = paramTypeMap.get(child.text);
      params.push({
        name: child.text,
        type: ann ? ann.rawType.replace(/\?+$/, '').trim() : null,
        ...(ann ? { rawType: ann.rawType } : {}),
        isOptional: ann?.optional ?? false,
        isVariadic: false,
      });
    } else if (child.type === 'vararg_expression') {
      const ann = paramTypeMap.get('...');
      params.push({
        name: '...',
        type: ann ? ann.rawType : null,
        ...(ann ? { rawType: ann.rawType } : {}),
        isOptional: true,
        isVariadic: true,
      });
    }
  }
  return params;
}

function extractLuaMethodInfo(
  fnNode: SyntaxNode,
  ctx: MethodExtractorContext,
  explicitOwner?: string | null,
  explicitName?: string | null,
): MethodInfo | null {
  let name = explicitName ?? null;
  let receiverType = explicitOwner ?? null;
  let isColon = false;

  if (fnNode.type === 'function_declaration') {
    const nameNode = fnNode.childForFieldName('name');
    if (nameNode?.type === 'identifier') {
      name = name ?? nameNode.text;
    } else if (nameNode?.type === 'dot_index_expression') {
      name = name ?? leafFieldOrMethodName(nameNode);
      receiverType = receiverType ?? dottedTablePath(nameNode.childForFieldName('table'));
    } else if (nameNode?.type === 'method_index_expression') {
      name = name ?? leafFieldOrMethodName(nameNode);
      receiverType = receiverType ?? dottedTablePath(nameNode.childForFieldName('table'));
      isColon = true;
    }
  } else if (fnNode.type === 'function_definition') {
    if (fnNode.parent?.type === 'field') {
      const fieldName = fnNode.parent.childForFieldName('name');
      if (fieldName?.type === 'identifier') name = name ?? fieldName.text;
      if (!receiverType) {
        const owner = resolveLuaMethodOwner(fnNode);
        receiverType = owner?.qualifiedName ?? null;
      }
    } else {
      const lhs = matchPositionalAssignmentLhs(fnNode);
      if (lhs?.type === 'identifier') {
        name = name ?? lhs.text;
      } else if (lhs?.type === 'dot_index_expression') {
        name = name ?? leafFieldOrMethodName(lhs);
        receiverType = receiverType ?? dottedTablePath(lhs.childForFieldName('table'));
      }
    }
  }

  if (!name) return null;

  const anchor = climbLuaDocAnchor(fnNode);
  const luals = parseLeadingLuaLsAnnotations(anchor);
  const parameters = extractLuaParameters(fnNode);
  const returnType = luals.returns[0]?.rawType ?? null;
  const firstParamIsSelf = parameters.length > 0 && parameters[0].name === 'self';

  return {
    name,
    graphIdSuffix: '',
    receiverType,
    returnType,
    parameters,
    visibility: 'public',
    isStatic: !(isColon || firstParamIsSelf),
    isAbstract: false,
    isFinal: false,
    annotations: [],
    sourceFile: ctx.filePath,
    line: fnNode.startPosition.row + 1,
    column: fnNode.startPosition.column,
  };
}

function extractLuaTableMethods(
  tableNode: SyntaxNode,
  ctx: MethodExtractorContext,
): ExtractedMethods | null {
  const owner = getOwnerForTableConstructor(tableNode);
  if (!owner) return null;

  const methods: MethodInfo[] = [];
  for (const child of tableNode.namedChildren) {
    if (child.type !== 'field') continue;
    const fieldName = child.childForFieldName('name');
    const fieldValue = child.childForFieldName('value');
    if (fieldName?.type !== 'identifier' || fieldValue?.type !== 'function_definition') continue;
    const info = extractLuaMethodInfo(fieldValue, ctx, owner.qualifiedName, fieldName.text);
    if (info) methods.push(info);
  }
  return methods.length > 0 ? { ownerName: owner.qualifiedName, methods } : null;
}

export const luaMethodExtractor: MethodExtractor = {
  language: SupportedLanguages.Lua,
  isTypeDeclaration: (node) => node.type === 'table_constructor',
  extract(tableNode, ctx) {
    return extractLuaTableMethods(tableNode, ctx);
  },
  extractFromNode(fnNode, ctx) {
    return extractLuaMethodInfo(fnNode, ctx);
  },
  extractFunctionName(node, _filePath) {
    const isNested = hasEnclosingCallable(node);
    if (node.type === 'function_declaration') {
      const nameNode = node.childForFieldName('name');
      if (nameNode?.type === 'identifier') return { funcName: nameNode.text, label: 'Function' };
      if (
        nameNode?.type === 'dot_index_expression' ||
        nameNode?.type === 'method_index_expression'
      ) {
        const funcName = leafFieldOrMethodName(nameNode);
        const owner = dottedTablePath(nameNode.childForFieldName('table'));
        return isNested || !funcName || !owner
          ? { funcName, label: 'Method' }
          : { funcName, label: 'Method', identityName: `${owner}.${funcName}` };
      }
    }
    if (node.type === 'function_definition') {
      if (node.parent?.type === 'field') {
        if (!isOwnedInlineTableMember(node)) return null;
        const fieldName = node.parent.childForFieldName('name');
        return {
          funcName: fieldName?.type === 'identifier' ? fieldName.text : null,
          label: 'Method',
        };
      }
      const lhs = matchPositionalAssignmentLhs(node);
      if (!lhs) return null;
      if (lhs.type === 'identifier') return { funcName: lhs.text, label: 'Function' };
      if (lhs.type === 'dot_index_expression') {
        const funcName = lhs.childForFieldName('field')?.text ?? null;
        const owner = dottedTablePath(lhs.childForFieldName('table'));
        return isNested || !funcName || !owner
          ? { funcName, label: 'Method' }
          : { funcName, label: 'Method', identityName: `${owner}.${funcName}` };
      }
    }
    return null;
  },
};
