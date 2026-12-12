import { describe, it, expect } from 'vitest';
import { SupportedLanguages } from 'gitnexus-shared';
import {
  LUA_LUALS_PRIMITIVE_TYPES,
  extractLuaLsTypeIdentifiers,
  parseLeadingLuaLsAnnotations,
  unwrapLuaArrayOrTableValue,
} from '../../src/core/ingestion/languages/lua/luals.js';
import { parseLuaTree } from '../../src/core/ingestion/languages/lua/query.js';
import { optionalGrammarGate } from '../helpers/optional-grammar.js';

const luaGate = optionalGrammarGate(SupportedLanguages.Lua);

describe.skipIf(luaGate.skip)('LuaLS annotation parser', () => {
  it('parses ---@class, ---@field, ---@param, ---@return, and ---@type with UTF-16 spans', () => {
    const src = [
      '---@class Child : Base, Mixin',
      '---@field private items Item[]?',
      'local Child = {}',
      '',
      '---@param u A|B',
      '---@param count number',
      '---@return table<integer, Item>',
      'function Child:run(u, count) end',
      '',
      '---@type Child, number',
      'local inst, n = nil, 0',
    ].join('\n');

    const tree = parseLuaTree(src)!;
    expect(tree).not.toBeNull();
    const stmts = tree.rootNode.namedChildren.filter((c) => c.type !== 'comment');

    const classBlock = parseLeadingLuaLsAnnotations(stmts[0]);
    expect(classBlock.classes).toHaveLength(1);
    expect(classBlock.classes[0].name).toBe('Child');
    expect(classBlock.classes[0].bases.map((b) => b.name)).toEqual(['Base', 'Mixin']);
    expect(classBlock.fields).toHaveLength(1);
    expect(classBlock.fields[0].name).toBe('items');
    expect(classBlock.fields[0].visibility).toBe('private');
    expect(classBlock.fields[0].rawType).toBe('Item[]?');
    expect(classBlock.fields[0].typeRefs.map((r) => r.name)).toEqual(['Item']);

    const fnBlock = parseLeadingLuaLsAnnotations(stmts[1]);
    expect(fnBlock.params).toHaveLength(2);
    expect(fnBlock.params[0].name).toBe('u');
    expect(fnBlock.params[0].rawType).toBe('A|B');
    expect(fnBlock.params[0].typeRefs.map((r) => r.name)).toEqual(['A', 'B']);
    expect(fnBlock.params[1].typeRefs).toEqual([]); // `number` is primitive
    expect(fnBlock.returns).toHaveLength(1);
    expect(fnBlock.returns[0].rawType).toBe('table<integer, Item>');
    expect(fnBlock.returns[0].typeRefs.map((r) => r.name)).toEqual(['Item']);

    const varBlock = parseLeadingLuaLsAnnotations(stmts[2]);
    expect(varBlock.types).toHaveLength(1);
    expect(varBlock.types[0].rawTypes).toEqual(['Child', 'number']);
    expect(varBlock.types[0].typeRefs.map((r) => r.name)).toEqual(['Child']);
  });

  it('excludes all 12 LuaLS primitive types and unwraps arrays / tables', () => {
    for (const prim of LUA_LUALS_PRIMITIVE_TYPES) {
      expect(extractLuaLsTypeIdentifiers(prim, 1, 0)).toEqual([]);
    }
    expect(unwrapLuaArrayOrTableValue('Item[]')).toBe('Item');
    expect(unwrapLuaArrayOrTableValue('table<integer, Item>')).toBe('Item');
    expect(unwrapLuaArrayOrTableValue('table<string, Entry>')).toBe('Entry');
    expect(unwrapLuaArrayOrTableValue('Item')).toBeUndefined();
  });

  it('preserves commas, brackets, #, and escaped quotes inside quoted string-literal ---@type annotations', () => {
    const src = [
      '---@type "a,b"',
      'local s1 = "a,b"',
      '',
      '---@type \'x,y\', "z#1"',
      'local s2, s3 = "x,y", "z#1"',
      '',
      '---@type "a\\",b", \'c[1,2]\' # trailing doc',
      'local s4, s5 = "a\\",b", "c[1,2]"',
    ].join('\n');

    const tree = parseLuaTree(src)!;
    const stmts = tree.rootNode.namedChildren.filter((c) => c.type !== 'comment');

    expect(parseLeadingLuaLsAnnotations(stmts[0]).types[0].rawTypes).toEqual(['"a,b"']);
    expect(parseLeadingLuaLsAnnotations(stmts[1]).types[0].rawTypes).toEqual(["'x,y'", '"z#1"']);
    expect(parseLeadingLuaLsAnnotations(stmts[2]).types[0].rawTypes).toEqual([
      '"a\\",b"',
      "'c[1,2]'",
    ]);
  });
});
