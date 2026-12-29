import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import { SupportedLanguages } from 'gitnexus-shared';
import { isLanguageAvailable } from '../../src/core/tree-sitter/parser-loader.js';
import { requireVendoredGrammar } from '../../src/core/tree-sitter/vendored-grammars.js';
import { luaExportChecker } from '../../src/core/ingestion/export-detection.js';
import { luaProvider } from '../../src/core/ingestion/languages/lua.js';
import { luaRenameProvider } from '../../src/core/ingestion/languages/lua/rename.js';
import { luaScopeResolver } from '../../src/core/ingestion/languages/lua/scope-resolver.js';
import { emitLuaScopeCaptures } from '../../src/core/ingestion/languages/lua/captures.js';
import { collectLuaCaptureSideChannel } from '../../src/core/ingestion/languages/lua/capture-side-channel.js';
import {
  interpretLuaImport,
  stripLuaString,
} from '../../src/core/ingestion/languages/lua/interpret.js';
import type { SyntaxNode } from '../../src/core/ingestion/utils/ast-helpers.js';

const Lua = isLanguageAvailable(SupportedLanguages.Lua)
  ? requireVendoredGrammar('tree-sitter-lua')
  : undefined;

function parseLua(code: string): Parser.Tree {
  const parser = new Parser();
  parser.setLanguage(Lua as Parameters<Parser['setLanguage']>[0]);
  return parser.parse(code);
}

function findIdentifier(root: Parser.SyntaxNode, text: string): SyntaxNode {
  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type === 'identifier' && node.text === text) return node as unknown as SyntaxNode;
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
    }
  }
  throw new Error(`identifier ${text} not found`);
}

describe('interpretLuaImport and stripLuaString', () => {
  it('decodes simple escapes, escaped newlines, byte escapes, unicode escapes, and fallbacks', () => {
    expect(stripLuaString('"a\\a\\b\\f\\n\\r\\t\\v\\\\\\"\\\'"')).toBe('a\x07\b\f\n\r\t\v\\"\'');
    expect(stripLuaString('"line1\\\nline2"')).toBe('line1\nline2');
    expect(stripLuaString('"line1\\\r\nline2"')).toBe('line1\nline2');
    expect(stripLuaString('"line1\\\n\rline2"')).toBe('line1\nline2');
    expect(stripLuaString('"line1\\\rline2"')).toBe('line1\nline2');
    expect(stripLuaString('"a\\q\\999\\u{110000}"')).toBe('aq999u{110000}');
    expect(stripLuaString('plain')).toBe('plain');
    expect(interpretLuaImport({} as never)).toBeNull();
    expect(interpretLuaImport({ '@import.source': { text: '""' } } as never)).toBeNull();
    expect(
      interpretLuaImport({
        '@import.source': { text: '"lib.util"' },
        '@import.localName': { text: 'u' },
      } as never),
    ).toEqual({ kind: 'namespace', localName: 'u', importedName: 'util', targetRaw: 'lib.util' });
    expect(
      interpretLuaImport({
        '@import.source': { text: '"..."' },
        '@import.localName': { text: 'u' },
      } as never),
    ).toEqual({ kind: 'namespace', localName: 'u', importedName: 'u', targetRaw: '...' });
  });
});

describe.skipIf(!Lua)('Lua direct in-process provider coverage', () => {
  it('evaluates luaExportChecker across global, local, returned, parenthesized, and local-table methods', () => {
    const tree1 = parseLua(`
function global_fn() end
local function exported_direct() end
local function hidden_local() end
local function nested_outer()
  local function nested_inner() end
end
local PublicTable = {}
function PublicTable.pub_method() end
local PrivateTable = {}
function PrivateTable.priv_method() end
function GlobalTable.g_method() end
global_assign = function() end
return (exported_direct)
`);
    expect(luaExportChecker(findIdentifier(tree1.rootNode, 'global_fn'), 'global_fn')).toBe(true);
    expect(
      luaExportChecker(findIdentifier(tree1.rootNode, 'exported_direct'), 'exported_direct'),
    ).toBe(true);
    expect(luaExportChecker(findIdentifier(tree1.rootNode, 'hidden_local'), 'hidden_local')).toBe(
      false,
    );
    expect(luaExportChecker(findIdentifier(tree1.rootNode, 'nested_inner'), 'nested_inner')).toBe(
      false,
    );
    expect(luaExportChecker(findIdentifier(tree1.rootNode, 'pub_method'), 'pub_method')).toBe(
      false,
    );
    expect(luaExportChecker(findIdentifier(tree1.rootNode, 'priv_method'), 'priv_method')).toBe(
      false,
    );
    expect(luaExportChecker(findIdentifier(tree1.rootNode, 'g_method'), 'g_method')).toBe(true);
    expect(luaExportChecker(findIdentifier(tree1.rootNode, 'global_assign'), 'global_assign')).toBe(
      true,
    );
    expect(luaExportChecker(tree1.rootNode as unknown as SyntaxNode, 'chunk')).toBe(true);

    const tree2 = parseLua(`
local function in_table() end
local M = {}
function M.member() end
return ({ in_table = (in_table), M = M })
`);
    expect(luaExportChecker(findIdentifier(tree2.rootNode, 'in_table'), 'in_table')).toBe(true);
    expect(luaExportChecker(findIdentifier(tree2.rootNode, 'member'), 'member')).toBe(true);

    const tree3 = parseLua(`
local function guarded_export() end
local function inner_only()
  local function hidden() end
  return hidden
end
if enabled then
  return guarded_export
end
`);
    expect(
      luaExportChecker(findIdentifier(tree3.rootNode, 'guarded_export'), 'guarded_export'),
    ).toBe(true);
    expect(luaExportChecker(findIdentifier(tree3.rootNode, 'hidden'), 'hidden')).toBe(false);
    expect(luaExportChecker(findIdentifier(tree3.rootNode, 'inner_only'), 'inner_only')).toBe(
      false,
    );
  });

  it('exercises luaProvider.shouldSkipDefinitionCapture on aligned and cross-paired class declarations', () => {
    const skip = luaProvider.shouldSkipDefinitionCapture;
    expect(skip).toBeDefined();
    if (!skip) return;
    const tree = parseLua(`
local ordinary, Foo = 1, class("Foo")
local plain, Bar = 2, middleclass("Bar")
local A, B = class("A"), class("B")
`);
    const query = new Parser.Query(
      Lua as Parameters<Parser['setLanguage']>[0],
      luaProvider.treeSitterQueries,
    );
    const kept: string[] = [];
    const skipped: string[] = [];
    for (const match of query.matches(tree.rootNode)) {
      const map: Record<string, SyntaxNode> = {};
      for (const c of match.captures) map[c.name] = c.node as unknown as SyntaxNode;
      if (!map['definition.class']) continue;
      const name = map.name?.text ?? '';
      if (skip(map, 'Class')) skipped.push(name);
      else kept.push(name);
    }
    expect(kept.sort()).toEqual(['A', 'B', 'Bar', 'Foo']);
    expect(skipped).toEqual(expect.arrayContaining(['ordinary', 'plain']));
    expect(skip({}, 'Function')).toBe(false);
    expect(skip({}, 'Class')).toBe(false);
  });

  it('exercises emitLuaScopeCaptures on returned tables, assignment methods, arity, and callable aliases', () => {
    const src = `
local util = (require("lib.util"))
local ordinary, Bar = 1, middleclass("Bar")
local Esc = class("Esc\\x41")
function preceding_global() end
local preceding_global = util.answer
local kept = util.answer
local dup = util.answer
local dup = util.other
local mutated = util.answer
local local_shadowed = util.answer
local function mutator(x, ...)
  mutated = nil
  local local_shadowed = nil
  local a, b = x, 1
  local empty_local
  a = b
  Bar.nested = function() end
end
Bar.vararg_method = function(self, ...) return self end
Bar["str\\x42"] = function(self) return self end
return { ["pub\\x43"] = Bar, bare = kept }
`;
    const tree = parseLua(src);
    const captures = emitLuaScopeCaptures(src, 'direct.lua', tree);
    const sideChannel = collectLuaCaptureSideChannel('direct.lua');

    expect(
      captures.some(
        (m) => m['@declaration.class'] !== undefined && m['@declaration.name']?.text === 'EscA',
      ),
    ).toBe(true);
    expect(
      captures.some(
        (m) => m['@declaration.class'] !== undefined && m['@declaration.name']?.text === 'Bar',
      ),
    ).toBe(true);
    expect(
      captures.some(
        (m) => m['@declaration.method'] !== undefined && m['@declaration.name']?.text === 'strB',
      ),
    ).toBe(true);
    expect(sideChannel?.returnedFields).toEqual(
      expect.arrayContaining([
        { exportName: 'pubC', localName: 'Bar' },
        { exportName: 'bare', localName: 'kept' },
      ]),
    );
    expect(sideChannel?.methodOwners.map((m) => m.method)).toEqual(
      expect.arrayContaining(['vararg_method', 'strB']),
    );
    expect(sideChannel?.methodOwners.some((m) => m.method === 'nested')).toBe(false);
    expect(sideChannel?.callableAliases.map((a) => a.destination)).toEqual(
      expect.arrayContaining(['preceding_global', 'kept', 'local_shadowed']),
    );
    expect(sideChannel?.callableAliases.some((a) => a.destination === 'mutated')).toBe(false);
    expect(sideChannel?.callableAliases.some((a) => a.destination === 'dup')).toBe(false);
  });

  it('exercises luaRenameProvider validateName and parseSource directly in-process', async () => {
    expect(luaRenameProvider.validateName('valid_name1')).toBeUndefined();
    expect(luaRenameProvider.validateName('function')).toMatchObject({ code: 'invalid_name' });
    expect(luaRenameProvider.validateName('1invalid')).toMatchObject({ code: 'invalid_name' });

    const content = `local function helper(param)
  for idx = 1, 2 do
    if idx == 2 then goto done end
  end
  ::done::
  local t = { key = param, [param] = 1 }
  -- comment mentioning helper
  local s = "helper"
  return t.key, t[param], obj:method()
end
local function run()
  return helper(1)
end
`;
    const parsed = await luaRenameProvider.parseSource({
      filePath: 'sample.lua',
      content,
      languageProvider: luaProvider,
      scopeResolver: luaScopeResolver,
    });
    const byName = (name: string) => parsed.occurrences.filter((o) => o.name === name);
    expect(byName('done').every((o) => o.role === 'unrelated')).toBe(true);
    expect(byName('key').some((o) => o.role === 'unrelated')).toBe(true);
    expect(byName('param').some((o) => o.role === 'binding')).toBe(true);
    expect(byName('param').filter((o) => o.role === 'name')).toHaveLength(3); // value, [param], t[param]
    expect(byName('idx').some((o) => o.role === 'binding')).toBe(true);
    expect(byName('helper')).toHaveLength(2); // decl + call, NOT comment or string
    expect(byName('key').every((o) => o.referenceSite === undefined)).toBe(true);
  });
});
