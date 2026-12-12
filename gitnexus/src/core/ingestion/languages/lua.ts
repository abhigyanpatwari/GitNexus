/**
 * Lua Language Provider (`defineLanguage`).
 */

import { SupportedLanguages, type NodeLabel } from 'gitnexus-shared';
import { createCallExtractor } from '../call-extractors/generic.js';
import { luaCallConfig } from '../call-extractors/configs/lua.js';
import { createLuaCfgVisitor } from '../cfg/visitors/lua.js';
import { LuaFieldExtractor } from '../field-extractors/lua.js';
import { defineLanguage, type CaptureMap, type LanguageProvider } from '../language-provider.js';
import { luaMethodExtractor } from '../method-extractors/lua.js';
import { LUA_QUERIES } from '../tree-sitter-queries.js';
import { luaTypeConfig } from '../type-extractors/lua.js';
import {
  DOC_BEARING_LABELS,
  extractLeadingDocComment,
  getDefinitionNodeFromCaptures,
  type LeadingDocCommentOptions,
  type SyntaxNode,
} from '../utils/ast-helpers.js';
import { luaVariableExtractor } from '../variable-extractors/lua.js';
import { assertCloneable } from '../workers/clone-safety.js';
import {
  climbLuaDocAnchor,
  extractLuaStaticDirectImport,
  extractLuaStaticPcallRequire,
  LUA_BUILT_IN_NAMES,
  LUA_STDLIB_MODULES,
  matchesPositionalLhsRhs,
  matchPositionalAssignmentRhs,
} from './lua/ast-utils.js';
import { emitLuaScopeCaptures } from './lua/captures.js';
import { luaExportChecker } from './lua/export-checker.js';
import { interpretLuaImport, interpretLuaTypeBinding } from './lua/interpret.js';
import {
  luaDefinitionProperties,
  luaResolveDetachedOwnerName,
  luaResolveMemberOwnerNode,
} from './lua/owner-hooks.js';
import { luaPostParse } from './lua/post-parse.js';
import { luaRenameProvider } from './lua/rename.js';
import { collectLuaCaptureSideChannel } from './lua/side-channel.js';
import {
  luaArityCompatibility,
  luaBindingScopeFor,
  luaImportOwningScope,
  luaReceiverBinding,
} from './lua/simple-hooks.js';
import {
  extractLuaSemanticGraph,
  isOwnedInlineTableMember,
  isSynthesizedClassTable,
} from './lua/table-owners.js';
import { readLuaResolutionConfigFiles } from './lua/workspace-config.js';

const LUA_DOC_OPTS: LeadingDocCommentOptions = {
  lineCommentPrefixes: ['---'],
  blockDocPrefixes: [],
  lineDirectivePrefixes: ['---@'],
};

const luaDescriptionExtractor: LanguageProvider['descriptionExtractor'] = (
  label,
  _name,
  captureMap,
) => {
  if (!DOC_BEARING_LABELS.has(label)) return undefined;
  const def = getDefinitionNodeFromCaptures(captureMap);
  return def ? extractLeadingDocComment(climbLuaDocAnchor(def), LUA_DOC_OPTS) : undefined;
};

function isFunctionRhs(lhsId: SyntaxNode): boolean {
  const match = matchPositionalAssignmentRhs(lhsId);
  return match?.rhs?.type === 'function_definition';
}

function isRequireModuleBinding(lhsId: SyntaxNode): boolean {
  const match = matchPositionalAssignmentRhs(lhsId);
  if (!match) return false;
  const { rhs, lhsIndex, assignNode } = match;
  // Direct: `local m = require("a")` or `local f = require("a").f`
  if (rhs) {
    if (rhs.type === 'function_call' && extractLuaStaticDirectImport(rhs)?.fnName === 'require') {
      return true;
    }
    if (rhs.type === 'dot_index_expression') {
      const tbl = rhs.childForFieldName('table');
      if (
        tbl?.type === 'function_call' &&
        extractLuaStaticDirectImport(tbl)?.fnName === 'require'
      ) {
        return true;
      }
    }
  }
  // Multi-return: `local ok, m = pcall(require, "a")` -> index 1 (`m`) is import binding, index 0 (`ok`) stays Variable!
  if (lhsIndex === 1) {
    const exprList = assignNode.namedChildren.find((c) => c.type === 'expression_list');
    const firstRhs = exprList?.namedChildren.find((c) => c.type !== 'comment');
    if (firstRhs?.type === 'function_call' && extractLuaStaticPcallRequire(firstRhs) !== null) {
      return true;
    }
  }
  return false;
}

export const luaShouldSkipDefinitionCapture = (
  captureMap: CaptureMap,
  label: NodeLabel,
): boolean => {
  const def =
    captureMap['definition.function'] ??
    captureMap['definition.method'] ??
    captureMap['definition.property'] ??
    captureMap['definition.variable'];
  const name = captureMap['name'];
  if (!def || !name) return true;
  if ((label === 'Function' || label === 'Method') && def.type === 'function_definition') {
    if (def.parent?.type === 'field') return !isOwnedInlineTableMember(def);
    return !matchesPositionalLhsRhs(name, def);
  }
  if (label === 'Property') {
    if (captureMap['val']?.type === 'function_definition') return true;
    return !isOwnedInlineTableMember(def);
  }
  if (label === 'Variable') {
    return isFunctionRhs(name) || isSynthesizedClassTable(name) || isRequireModuleBinding(name);
  }
  return false;
};

export const luaProvider: LanguageProvider = defineLanguage({
  id: SupportedLanguages.Lua,
  extensions: ['.lua'],
  treeSitterQueries: LUA_QUERIES,
  typeConfig: luaTypeConfig,
  exportChecker: luaExportChecker,
  entryPointPatterns: [/^main$/, /^init$/, /^setup$/],
  builtInNames: LUA_BUILT_IN_NAMES,
  isExternalModuleSpecifier: (spec) => LUA_STDLIB_MODULES.has(spec),
  externalReceiverNames: LUA_STDLIB_MODULES,
  callExtractor: createCallExtractor(luaCallConfig),
  fieldExtractor: new LuaFieldExtractor(),
  methodExtractor: luaMethodExtractor,
  variableExtractor: luaVariableExtractor,
  shouldSkipDefinitionCapture: luaShouldSkipDefinitionCapture,
  extractSemanticGraph: extractLuaSemanticGraph,
  resolveMemberOwnerNode: luaResolveMemberOwnerNode,
  resolveDetachedOwnerName: luaResolveDetachedOwnerName,
  definitionPropertiesExtractor: luaDefinitionProperties,
  descriptionExtractor: luaDescriptionExtractor,
  postParse: luaPostParse,
  isResolutionConfigFile: (p) => /(?:^|\/)(?:\.luarc\.json|[^/]+\.rockspec)$/.test(p),
  readResolutionConfigFiles: readLuaResolutionConfigFiles,
  emitScopeCaptures: emitLuaScopeCaptures,
  collectCaptureSideChannel: (filePath) => {
    const sc = collectLuaCaptureSideChannel(filePath);
    return sc !== undefined ? assertCloneable(sc) : undefined;
  },
  interpretImport: interpretLuaImport,
  interpretTypeBinding: interpretLuaTypeBinding,
  bindingScopeFor: luaBindingScopeFor,
  importOwningScope: luaImportOwningScope,
  receiverBinding: luaReceiverBinding,
  arityCompatibility: (def, callsite) => luaArityCompatibility(callsite, def),
  cfgVisitor: createLuaCfgVisitor(),
  rename: luaRenameProvider,
});
