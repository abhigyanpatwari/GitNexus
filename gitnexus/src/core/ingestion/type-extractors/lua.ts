/**
 * Minimal non-throwing `LanguageTypeConfig` for Lua.
 * Lua's rich LuaLS / OOP / factory type bindings flow through scope-resolution.
 */

import type { LanguageTypeConfig } from './types.js';

export const luaTypeConfig: LanguageTypeConfig = {
  declarationNodeTypes: new Set(['variable_declaration']),
  extractDeclaration: () => undefined,
  extractParameter: () => undefined,
};
