import { afterEach, describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SupportedLanguages,
  getSyntaxLanguageFromFilename,
  LanguageClassifications,
} from 'gitnexus-shared';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { getProvider } from '../../src/core/ingestion/languages/index.js';
import { luaExportChecker } from '../../src/core/ingestion/languages/lua/export-checker.js';
import { parseLuaTree } from '../../src/core/ingestion/languages/lua/query.js';
import { optionalGrammarGate, describeGrammarPresence } from '../helpers/optional-grammar.js';

const luaGate = optionalGrammarGate(SupportedLanguages.Lua);
describeGrammarPresence(luaGate);

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function parseLuaFiles(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lua-provider-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
  }
  const result = await runPipelineFromRepo(root, () => undefined, {
    workerPoolSize: 1,
    skipGraphPhases: true,
  });
  return { graph: result.graph };
}

describe.skipIf(luaGate.skip)('Lua LanguageProvider (Workstream B)', () => {
  it('registers Lua as experimental with Prism syntax id "lua" and .lua extension', () => {
    expect(LanguageClassifications[SupportedLanguages.Lua]).toBe('experimental');
    expect(getSyntaxLanguageFromFilename('init.lua')).toBe('lua');
    expect(getProvider(SupportedLanguages.Lua).extensions).toEqual(['.lua']);
  });

  it('extracts all 6 callable forms, owned tables, nested A.B, factory M$New$self, and drops unowned inline callbacks', async () => {
    const src =
      [
        'local a, b = 1, function() return 42 end',
        'local A = {}',
        'A.B = {}',
        'function A.B.f() end',
        'local M = { f = function() end }',
        'function M.New()',
        '  local self = { x = 1 }',
        '  function self:Tick() end',
        '  return self',
        'end',
        'function run()',
        '  dispatch({ cb = function() target() end })',
        'end',
        'return M',
      ].join('\n') + '\n';

    const { graph } = await parseLuaFiles({ 'app.lua': src });
    const nodes = [...graph.iterNodes()];
    const byLabelAndName = (label: string, name: string) =>
      nodes.filter((n) => n.label === label && n.properties.name === name);

    // Multi-LHS positional matching: `a` = Variable, `b` = Function (NOT Variable)
    expect(byLabelAndName('Variable', 'a')).toHaveLength(1);
    expect(byLabelAndName('Variable', 'b')).toHaveLength(0);
    expect(byLabelAndName('Function', 'b')).toHaveLength(1);

    // Nested A.B class & detached method A.B.f attached via lookupClassByQualifiedName
    const abClass = nodes.find((n) => n.label === 'Class' && n.properties.qualifiedName === 'A.B');
    const abMethod = nodes.find((n) => n.label === 'Method' && n.id === 'Method:app.lua:A.B.f');
    expect(abClass).toBeDefined();
    expect(abMethod).toBeDefined();
    expect(abMethod?.properties.ownerId).toBe(abClass?.id);
    expect(
      [...graph.iterRelationshipsByType('HAS_METHOD')].some(
        (r) => r.sourceId === abClass?.id && r.targetId === abMethod?.id,
      ),
    ).toBe(true);

    // Inline table method M.f owned by Class M
    const mClass = nodes.find((n) => n.label === 'Class' && n.properties.qualifiedName === 'M');
    const mMethod = nodes.find((n) => n.label === 'Method' && n.id === 'Method:app.lua:M.f');
    expect(mClass).toBeDefined();
    expect(mMethod).toBeDefined();
    expect(mMethod?.properties.ownerId).toBe(mClass?.id);
    expect(
      [...graph.iterRelationshipsByType('HAS_METHOD')].some(
        (r) => r.sourceId === mClass?.id && r.targetId === mMethod?.id,
      ),
    ).toBe(true);

    // Unowned inline table callback `{ cb = function() target() end }` must NOT emit a Method node
    expect(byLabelAndName('Method', 'cb')).toHaveLength(0);
    expect(byLabelAndName('Property', 'cb')).toHaveLength(0);

    // Synthetic factory class M$New$self owns Tick and x
    const factoryClass = nodes.find(
      (n) => n.label === 'Class' && n.properties.qualifiedName === 'M$New$self',
    );
    const tickMethod = nodes.find((n) => n.label === 'Method' && n.properties.name === 'Tick');
    const xProp = nodes.find((n) => n.label === 'Property' && n.properties.name === 'x');
    expect(factoryClass).toBeDefined();
    expect(tickMethod).toBeDefined();
    expect(tickMethod?.id).toMatch(/^Method:app\.lua:M\.New\.Tick@\d+:\d+$/);
    expect(tickMethod?.properties.ownerId).toBe(factoryClass?.id);
    expect(xProp).toBeDefined();
    expect(xProp?.id).toMatch(/^Property:app\.lua:M\.New\.x@\d+:\d+$/);
    expect(xProp?.properties.ownerId).toBe(factoryClass?.id);
    expect(
      [...graph.iterRelationshipsByType('HAS_METHOD')].some(
        (r) => r.sourceId === factoryClass?.id && r.targetId === tickMethod?.id,
      ),
    ).toBe(true);
    expect(
      [...graph.iterRelationshipsByType('HAS_PROPERTY')].some(
        (r) => r.sourceId === factoryClass?.id && r.targetId === xProp?.id,
      ),
    ).toBe(true);
  });

  it('handles exportChecker, <const> attributes, doc comments, and detached properties', async () => {
    const src =
      [
        'local M = { f = function() end }',
        'M.X = 10',
        'local function outer()',
        '  function g() end',
        'end',
        'local c <const>, v = 1, 2',
        '---',
        '--- Doc',
        '---@param x number',
        'local f = function(x) return x end',
        'return M',
      ].join('\n') + '\n';

    const { graph } = await parseLuaFiles({ 'exports.lua': src });
    const nodes = [...graph.iterNodes()];

    const mf = nodes.find((n) => n.label === 'Method' && n.properties.name === 'f');
    const g = nodes.find((n) => n.label === 'Function' && n.properties.name === 'g');
    const outer = nodes.find((n) => n.label === 'Function' && n.properties.name === 'outer');
    expect(mf?.properties.isExported).toBe(true);
    expect(g?.properties.isExported).toBe(true);
    expect(outer?.properties.isExported).toBe(false);

    const cVar = nodes.find((n) => n.label === 'Variable' && n.properties.name === 'c');
    const vVar = nodes.find((n) => n.label === 'Variable' && n.properties.name === 'v');
    expect(cVar?.properties.isConst).toBe(true);
    expect(cVar?.properties.isMutable).toBe(false);
    expect(vVar?.properties.isConst).toBe(false);
    expect(vVar?.properties.isMutable).toBe(true);

    const docFn = nodes.find((n) => n.label === 'Function' && n.properties.name === 'f');
    expect(docFn?.properties.description).toBe('Doc');

    const mxProp = nodes.find((n) => n.label === 'Property' && n.properties.name === 'X');
    expect(mxProp?.id).toBe('Property:exports.lua:M.X');

    const tree = parseLuaTree('local function priv() end\nfunction pub() end\n');
    expect(tree).not.toBeNull();
    const fns = tree!.rootNode.namedChildren.filter((c) => c.type === 'function_declaration');
    expect(luaExportChecker(fns[0], 'priv')).toBe(false);
    expect(luaExportChecker(fns[1], 'pub')).toBe(true);
  });

  it('keeps ok as a local Variable while skipping index-1 module binding in pcall(require, ...)', async () => {
    const src = 'local ok, mod = pcall(require, "some.mod")\nlocal m2 = require("other")\n';
    const { graph } = await parseLuaFiles({ 'req.lua': src });
    const vars = [...graph.iterNodes()].filter((n) => n.label === 'Variable');
    expect(vars.map((v) => v.properties.name)).toEqual(['ok']);
  });
});
