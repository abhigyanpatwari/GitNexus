import { afterEach, describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { runPipelineFromRepo } from '../../../src/core/ingestion/pipeline.js';
import { optionalGrammarGate } from '../../helpers/optional-grammar.js';

const luaGate = optionalGrammarGate(SupportedLanguages.Lua);

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })));
});

async function runLuaRepo(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lua-resolve-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
  }
  const res = await runPipelineFromRepo(root, () => undefined, {
    workerPoolSize: 1,
    skipGraphPhases: true,
  });
  const graph = res.graph;
  const calls = [...graph.iterRelationshipsByType('CALLS')].map((r) => ({
    from: r.sourceId,
    to: r.targetId,
    reason: r.reason,
  }));
  const imports = [...graph.iterRelationshipsByType('IMPORTS')].map((r) => ({
    from: r.sourceId,
    to: r.targetId,
  }));
  const extendsEdges = [...graph.iterRelationshipsByType('EXTENDS')].map((r) => ({
    from: r.sourceId,
    to: r.targetId,
  }));
  return { graph, calls, imports, extendsEdges };
}

describe.skipIf(luaGate.skip)('Lua scope-resolution integration (Workstream C)', () => {
  it('isolates private locals, resolves factory M$New$self via return-type & chained call, and flows callback args', async () => {
    const { calls, imports } = await runLuaRepo({
      'mod.lua':
        [
          'local function sec() end',
          'local M = {}',
          'function M.New(cb)',
          '  local self = {}',
          '  function self:Tick() cb() end',
          '  return self',
          'end',
          'return M',
        ].join('\n') + '\n',
      'other.lua':
        [
          'local M = {}',
          'function M.New()',
          '  local self = {}',
          '  function self:Tick() end',
          '  return self',
          'end',
          'return M',
        ].join('\n') + '\n',
      'main.lua':
        [
          'local mod = require("mod")',
          'local function h() end',
          'local function run()',
          '  sec()',
          '  local j = mod.New(h)',
          '  j:Tick()',
          '  mod.New(h):Tick()',
          'end',
        ].join('\n') + '\n',
    });

    expect(imports.some((e) => e.from === 'File:main.lua' && e.to === 'File:mod.lua')).toBe(true);
    // Private `sec` in mod.lua must NOT be reachable from main.lua
    expect(calls.some((c) => c.from.includes('main.lua') && c.to.includes('mod.lua:sec'))).toBe(
      false,
    );
    // Both `j:Tick()` and `mod.New(h):Tick()` must resolve strictly to `mod.lua`'s Tick (never `other.lua`)
    const mainToModTick = calls.filter(
      (c) => c.from === 'Function:main.lua:run' && c.to.startsWith('Method:mod.lua:M.New.Tick@'),
    );
    const mainToOtherTick = calls.filter(
      (c) => c.from === 'Function:main.lua:run' && c.to.includes('other.lua'),
    );
    expect(mainToModTick.length).toBeGreaterThanOrEqual(1);
    expect(mainToOtherTick).toHaveLength(0);
    // Callback flow: `cb()` inside `mod.lua`'s `self:Tick` -> `Function:main.lua:h`
    expect(
      calls.some(
        (c) => c.from.startsWith('Method:mod.lua:M.New.Tick@') && c.to === 'Function:main.lua:h',
      ),
    ).toBe(true);
  });

  it('resolves return-literal, return-callable, pcall(require), member require, global require, and blocks Class-bound free-call fallback', async () => {
    const { graph, calls, imports } = await runLuaRepo({
      'lit.lua':
        [
          'local function New()',
          '  local self = {}',
          '  function self:Tick() end',
          '  return self',
          'end',
          'return { New = New }',
        ].join('\n') + '\n',
      'single.lua': ['local function singleFn() end', 'return singleFn'].join('\n') + '\n',
      'mod.lua': ['local M = {}', 'function M.f() end', 'return M'].join('\n') + '\n',
      'other_global.lua': ['function m() end'].join('\n') + '\n',
      'main.lua':
        [
          'local lit = require("lit")',
          'local sf = require("single")',
          'local ok, mod = pcall(require, "mod")',
          'local g = require("mod").f',
          'function init()',
          '  gm = require("mod")',
          'end',
          'local function useAll()',
          '  lit.New():Tick()',
          '  sf()',
          '  mod.f()',
          '  g()',
          '  gm.f()',
          'end',
          'local function guardClass()',
          '  local m = require("mod")',
          '  m()',
          'end',
        ].join('\n') + '\n',
    });

    expect(imports.some((e) => e.to === 'File:lit.lua')).toBe(true);
    expect(imports.some((e) => e.to === 'File:single.lua')).toBe(true);
    expect(imports.some((e) => e.to === 'File:mod.lua')).toBe(true);

    // `ok` retained as Variable
    const okNode = [...graph.iterNodes()].find(
      (n) =>
        n.label === 'Variable' &&
        n.properties.filePath === 'main.lua' &&
        n.properties.name === 'ok',
    );
    expect(okNode).toBeDefined();

    // `lit.New():Tick()`, `sf()`, `mod.f()`, `g()`, `gm.f()` all resolve!
    expect(
      calls.some(
        (c) => c.from === 'Function:main.lua:useAll' && c.to.startsWith('Method:lit.lua:New.Tick@'),
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) => c.from === 'Function:main.lua:useAll' && c.to === 'Function:single.lua:singleFn',
      ),
    ).toBe(true);
    expect(
      calls.some((c) => c.from === 'Function:main.lua:useAll' && c.to === 'Method:mod.lua:M.f'),
    ).toBe(true);
    // `m()` where `m` is bound to Class table `mod` must NEVER jump to unrelated global `other_global.lua:m`
    expect(
      calls.some(
        (c) => c.from === 'Function:main.lua:guardClass' && c.to === 'Function:other_global.lua:m',
      ),
    ).toBe(false);
  });

  it('resolves LuaLS array/index elementTypeOf (Item[]?), union receivers (A|B), and OOP MRO inheritance', async () => {
    const { calls, extendsEdges } = await runLuaRepo({
      'types.lua':
        [
          'local Base = {}',
          'function Base:baseMethod() end',
          'local Child = {}',
          'setmetatable(Child, { __index = Base })',
          'function Child:childMethod() end',
          'local Item = {}',
          'function Item:save() end',
          'local Shared = {}',
          'function Shared:shared() end',
          'local A = {}',
          'setmetatable(A, { __index = Shared })',
          'local B = {}',
          'setmetatable(B, { __index = Shared })',
          'local M = {}',
          '---@return Item[]?',
          'function M.GetAll() end',
          '---@return A|B',
          'function M.GetUnion() end',
          '---@param u A|B',
          'local function takeUnion(u)',
          '  u:shared()',
          'end',
          'local function main()',
          '  local c = Child',
          '  c:baseMethod()',
          '  M.GetAll()[1]:save()',
          '  local x = M.GetUnion()',
          '  x:shared()',
          'end',
        ].join('\n') + '\n',
    });

    expect(
      extendsEdges.some(
        (e) => e.from === 'Class:types.lua:Child' && e.to === 'Class:types.lua:Base',
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) => c.from === 'Function:types.lua:main' && c.to === 'Method:types.lua:Base.baseMethod',
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) => c.from === 'Function:types.lua:main' && c.to === 'Method:types.lua:Item.save',
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.from === 'Function:types.lua:takeUnion' && c.to === 'Method:types.lua:Shared.shared',
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) => c.from === 'Function:types.lua:main' && c.to === 'Method:types.lua:Shared.shared',
      ),
    ).toBe(true);
  });

  it('resolves pcall/xpcall indirect callbacks and isolates sibling if/else callbacks', async () => {
    const { calls } = await runLuaRepo({
      'cb.lua':
        [
          'local M = {}',
          'function M.f(x) end',
          'local function onErr(e) end',
          'local function nested() end',
          'local function run(cb)',
          '  return function()',
          '    pcall(cb, nested)',
          '  end',
          'end',
          'local function caller(arg)',
          '  arg()',
          'end',
          'local function a() end',
          'local function b() end',
          'local function main(cond)',
          '  local fn = run(caller)',
          '  fn()',
          '  xpcall(M.f, onErr, 1)',
          '  if cond then',
          '    local cb = a',
          '    cb()',
          '  else',
          '    local cb = b',
          '    cb()',
          '  end',
          'end',
        ].join('\n') + '\n',
    });

    // `pcall(cb, nested)` invokes `caller`, and `nested` flows to `caller`'s param 0 (`arg`) -> `arg()` calls `nested`
    expect(
      calls.some((c) => c.from === 'Function:cb.lua:caller' && c.to === 'Function:cb.lua:nested'),
    ).toBe(true);
    // `xpcall(M.f, onErr, 1)` calls both `M.f` and `onErr`
    expect(
      calls.some((c) => c.from === 'Function:cb.lua:main' && c.to === 'Method:cb.lua:M.f'),
    ).toBe(true);
    expect(
      calls.some((c) => c.from === 'Function:cb.lua:main' && c.to === 'Function:cb.lua:onErr'),
    ).toBe(true);
    // Sibling if/else callbacks resolve to `a` and `b`
    expect(
      calls.some((c) => c.from === 'Function:cb.lua:main' && c.to === 'Function:cb.lua:a'),
    ).toBe(true);
    expect(
      calls.some((c) => c.from === 'Function:cb.lua:main' && c.to === 'Function:cb.lua:b'),
    ).toBe(true);
  });
});
