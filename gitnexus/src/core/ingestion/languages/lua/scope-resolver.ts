/**
 * Lua `ScopeResolver` registered in `SCOPE_RESOLVERS`.
 */

import { SupportedLanguages } from 'gitnexus-shared';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { buildMro, defaultLinearize } from '../../scope-resolution/passes/mro.js';
import { luaProvider } from '../lua.js';
import { resolveLuaImportTarget } from './import-target.js';
import { unwrapLuaArrayOrTableValue } from './luals.js';
import { luaModuleExports } from './module-exports.js';
import { luaIsGlobalNameFallbackPlausible } from './name-fallback-visibility.js';
import { applyLuaCaptureSideChannel, clearLuaSideChannelState } from './side-channel.js';
import {
  luaArityCompatibility,
  luaReceiverCallSite,
  luaResolveReceiverMember,
  luaScopeMergeBindings,
  luaUnionMembersOf,
  populateLuaOwners,
} from './simple-hooks.js';
import {
  loadLuaWorkspaceConfig,
  loadLuaWorkspaceConfigUncached,
  type LuaWorkspaceConfig,
} from './workspace-config.js';

export const luaScopeResolver: ScopeResolver = {
  language: SupportedLanguages.Lua,
  languageProvider: luaProvider,
  importEdgeReason: 'lua-scope: import',
  resolveImportTarget: (targetRaw, fromFile, allFilePaths, resolutionConfig) =>
    resolveLuaImportTarget(
      targetRaw,
      fromFile,
      allFilePaths,
      resolutionConfig as LuaWorkspaceConfig | null,
    ),
  mergeBindings: (existing, incoming, scopeId) =>
    luaScopeMergeBindings(existing, incoming, scopeId),
  arityCompatibility: luaArityCompatibility,
  buildMro: (graph, parsedFiles, nodeLookup) =>
    buildMro(graph, parsedFiles, nodeLookup, defaultLinearize),
  populateOwners: populateLuaOwners,
  isSuperReceiver: () => false,
  ownedMembersBindAtModuleScope: false,
  importsBindAtLexicalScope: true,
  moduleExports: luaModuleExports,
  namespaceExportsFromModuleExports: true,
  resolveNamespaceChains: true,
  receiverCallSite: luaReceiverCallSite,
  resolveReceiverMember: luaResolveReceiverMember,
  hoistTypeBindingsToModule: true,
  hoistedTypeBindingsRequireOwner: true,
  propagatesReturnTypesAcrossImports: true,
  applyCaptureSideChannel: applyLuaCaptureSideChannel,
  captureResolutionConfig: (repoPath) => {
    clearLuaSideChannelState();
    return loadLuaWorkspaceConfig(repoPath);
  },
  loadResolutionConfig: (repoPath) => {
    clearLuaSideChannelState();
    return loadLuaWorkspaceConfig(repoPath);
  },
  refreshResolutionConfig: (repoPath) => {
    clearLuaSideChannelState();
    return loadLuaWorkspaceConfigUncached(repoPath);
  },
  elementTypeOf: (spelling, via) =>
    via.kind === 'index'
      ? unwrapLuaArrayOrTableValue(spelling.replace(/\?+$/, '').trim())
      : undefined,
  unionMembersOf: luaUnionMembersOf,
  stripTypePreservingDecoration: (t) => {
    const trimmed = t.trim();
    return trimmed.endsWith('?') ? trimmed.slice(0, -1).trim() : undefined;
  },
  fieldFallbackOnMethodLookup: true,
  allowGlobalFreeCallFallback: true,
  isGlobalNameFallbackPlausible: luaIsGlobalNameFallbackPlausible,
};
