/**
 * Lua language provider.
 *
 * Phase A (legacy DAG): emits Function/Method DEFINITION nodes from
 * LUA_QUERIES — `function foo()`, `local function foo()`, `function Obj:m()`
 * / `function Obj.m()`.
 *
 * Phase B1 (scope resolution): `emitScopeCaptures` (lua/captures.ts) runs the
 * scope query (lua/query.ts) and the central ScopeExtractor builds the scope
 * tree + declarations + imports + reference sites. `interpretImport` turns
 * require()'s `@import.source` into a `namespace` ParsedImport when a local
 * binding is captured (`local X = require(...)`) so `X.foo()` resolves across
 * files, or `wildcard` for bare side-effect requires; `luaScopeResolver.resolveImportTarget`
 * (lua/scope-resolver.ts) resolves `targetRaw` to workspace `.lua` / `/init.lua`
 * files via a cached `SuffixIndex`. This unlocks CALLS edges (from
 * `@reference.call.*`) and IMPORTS edges.
 *
 * `collectCaptureSideChannel` snapshots middleclass heritage pairs
 * (`class("Name", Parent)` + `function Obj:m()`) collected in the worker onto
 * `ParsedFile.captureSideChannel`, so `emitLuaHeritageEdges` emits EXTENDS +
 * HAS_METHOD on the main thread without re-reading or re-parsing (#1983).
 *
 * `Class.__base.method()` calls are resolved through `luaScopeResolver`'s
 * qualified-receiver hook and generic MRO dispatch; constructor/type/framework/
 * entry-point inference remain outside this provider's current scope.
 */
import { SupportedLanguages } from 'gitnexus-shared';
import { defineLanguage } from '../language-provider.js';
import { LUA_QUERIES } from '../tree-sitter-queries.js';
import { typeConfig as luaTypeConfig } from '../type-extractors/lua.js';
import { luaExportChecker } from '../export-detection.js';
import { createCallExtractor } from '../call-extractors/generic.js';
import { luaCallConfig } from '../call-extractors/configs/lua.js';
import { createLuaCfgVisitor } from '../cfg/visitors/lua.js';
import { luaRenameProvider } from './lua/rename.js';
import { assertCloneable } from '../workers/clone-safety.js';
import { collectLuaCaptureSideChannel } from './lua/capture-side-channel.js';
import { emitLuaScopeCaptures, interpretLuaImport } from './lua/index.js';

const isSameSyntaxNode = (
  a:
    | { readonly startIndex: number; readonly endIndex: number; readonly type: string }
    | null
    | undefined,
  b:
    | { readonly startIndex: number; readonly endIndex: number; readonly type: string }
    | null
    | undefined,
): boolean =>
  a != null &&
  b != null &&
  a.startIndex === b.startIndex &&
  a.endIndex === b.endIndex &&
  a.type === b.type;

export const luaProvider = defineLanguage({
  id: SupportedLanguages.Lua,
  extensions: ['.lua'],
  treeSitterQueries: LUA_QUERIES,
  typeConfig: luaTypeConfig,
  exportChecker: luaExportChecker,
  // LUA_QUERIES matches `local_variable_declaration` for `class(...)` and
  // `middleclass(...)` without positional indexing. Pair `@name` with its
  // same-index RHS expression here so `local ordinary, Foo = 1, class("Foo")`
  // emits only `Foo` and never cross-pairs `ordinary`.
  shouldSkipDefinitionCapture: (captureMap, defaultLabel) => {
    if (defaultLabel !== 'Class') return false;
    const decl = captureMap['definition.class'];
    const nameNode = captureMap['name'];
    const ctorNode = captureMap['_class'] ?? captureMap['_middleclass'];
    if (!decl || decl.type !== 'local_variable_declaration' || !nameNode || !ctorNode) {
      return false;
    }
    const variables =
      decl.namedChildren?.find((child) => child.type === 'variable_list')?.namedChildren ?? [];
    const expressions =
      decl.namedChildren?.find((child) => child.type === 'expression_list')?.namedChildren ?? [];
    const varIndex = variables.findIndex((variable) =>
      isSameSyntaxNode(variable.childForFieldName('name'), nameNode),
    );
    if (varIndex < 0) return true;
    const expr = expressions[varIndex];
    if (expr?.type !== 'call') return true;
    const fn = expr.childForFieldName('function');
    const fnName = fn?.type === 'variable' ? fn.childForFieldName('name') : null;
    return !isSameSyntaxNode(fnName, ctorNode);
  },
  callExtractor: createCallExtractor(luaCallConfig),
  // Control-flow-only CFG (no def/use harvest) for `--pdg`; see cfg/visitors/lua.ts.
  cfgVisitor: createLuaCfgVisitor(),
  rename: luaRenameProvider,
  emitScopeCaptures: emitLuaScopeCaptures,
  collectCaptureSideChannel: (filePath) => assertCloneable(collectLuaCaptureSideChannel(filePath)),
  interpretImport: interpretLuaImport,
});
