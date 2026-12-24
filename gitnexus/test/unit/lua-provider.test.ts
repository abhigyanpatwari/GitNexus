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
import { luaProvider } from '../../src/core/ingestion/languages/lua.js';
import { emitLuaScopeCaptures } from '../../src/core/ingestion/languages/lua/captures.js';
import { luaExportChecker } from '../../src/core/ingestion/languages/lua/export-checker.js';
import { luaIsGlobalNameFallbackPlausible } from '../../src/core/ingestion/languages/lua/name-fallback-visibility.js';
import { luaResolveDetachedOwnerName } from '../../src/core/ingestion/languages/lua/owner-hooks.js';
import { parseLuaTree } from '../../src/core/ingestion/languages/lua/query.js';
import { luaScopeResolver } from '../../src/core/ingestion/languages/lua/scope-resolver.js';
import { analyzeLuaFileOwners } from '../../src/core/ingestion/languages/lua/table-owners.js';
import { extract as extractScope } from '../../src/core/ingestion/scope-extractor.js';
import { findEnclosingClassInfo } from '../../src/core/ingestion/utils/ast-helpers.js';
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

  it('keeps second local as a normal Variable when pcall(require, ...) is not the sole RHS expression', async () => {
    const src = [
      'local ok1, mod1 = pcall(require, "some.mod")',
      'local ok2, val2 = pcall(require, "some.mod"), makeValue()',
      'gOk1, gMod = pcall(require, "some.mod")',
      'gOk2, gVal = pcall(require, "some.mod"), makeValue()',
    ].join('\n');

    const { graph } = await parseLuaFiles({ 'multi_rhs.lua': src });
    const varNames = [...graph.iterNodes()]
      .filter((n) => n.label === 'Variable')
      .map((v) => v.properties.name);
    expect(varNames).toContain('ok1');
    expect(varNames).not.toContain('mod1');
    expect(varNames).toContain('ok2');
    expect(varNames).toContain('val2');

    // Verify scope captures emit @import.name only for sole-RHS pcall(require, ...), and keep a local NameClaim for `val2`.
    const tree = parseLuaTree(src)!;
    const captures = emitLuaScopeCaptures(src, 'multi_rhs.lua', tree);
    const parsed = extractScope(captures, 'multi_rhs.lua', luaProvider);
    luaProvider.collectCaptureSideChannel?.('multi_rhs.lua');

    const importNames = captures
      .filter((m) => m['@import.name'] !== undefined)
      .map((m) => m['@import.name']!.text);
    expect(importNames).toEqual(['mod1', 'gMod']);

    const moduleClaims = parsed.scopes.find((s) => s.kind === 'Module')?.nameClaims ?? [];
    expect(moduleClaims.some((c) => c.name === 'val2')).toBe(true);
    expect(moduleClaims.some((c) => c.name === 'mod1')).toBe(false);

    // Verify rename treats sole-RHS `gMod` as an import target (no referenceSite) while `gVal` keeps a referenceSite.
    const renameSrc = await luaProvider.rename!.parseSource({
      filePath: 'multi_rhs.lua',
      content: src,
      languageProvider: luaProvider,
      scopeResolver: luaScopeResolver,
      tree,
    });
    const gModOcc = renameSrc.occurrences.find((o) => o.name === 'gMod');
    const gValOcc = renameSrc.occurrences.find((o) => o.name === 'gVal');
    expect(gModOcc?.referenceSite).toBeUndefined();
    expect(gValOcc?.referenceSite).toBeDefined();
  });

  it('builds a valid scope tree when if/elseif/else/while bodies contain a single scoped statement', () => {
    const src =
      [
        'local function check(list, flag)',
        '  if flag == 1 then',
        '    for _, item in ipairs(list) do',
        '      if item.ok then',
        '        do',
        '          local inner = item',
        '        end',
        '      end',
        '    end',
        '  elseif flag == 2 then',
        '    repeat',
        '      local step = 1',
        '    until step > 0',
        '  else',
        '    for i = 1, 3 do',
        '      print(i)',
        '    end',
        '  end',
        '  while flag > 0 do',
        '    for j = 1, 2 do',
        '      flag = flag - j',
        '    end',
        '  end',
        '  if flag == 0 then',
        '    function singleFn()',
        '      return 1',
        '    end',
        '  end',
        '  if flag == -1 then',
        '    local SingleClass = { run = function() end }',
        '  end',
        'end',
      ].join('\n') + '\n';

    const tree = parseLuaTree(src);
    expect(tree).not.toBeNull();
    const captures = emitLuaScopeCaptures(src, 'nested_blocks.lua', tree!);
    const parsed = extractScope(captures, 'nested_blocks.lua', luaProvider);
    luaProvider.collectCaptureSideChannel?.('nested_blocks.lua');

    // Every single-statement control-flow body must nest strictly inside its enclosing branch/loop scope.
    expect(parsed.scopes.filter((s) => s.kind === 'Block').length).toBeGreaterThanOrEqual(11);
    expect(parsed.scopes.some((s) => s.kind === 'Class')).toBe(true);
    expect(parsed.scopes.filter((s) => s.kind === 'Function').length).toBeGreaterThanOrEqual(3);
  });

  it('keeps owned inline table fields/methods for plain and setmetatable tables while skipping unowned nested data tables', async () => {
    const dataEntries = Array.from(
      { length: 200 },
      (_, idx) => `  [${idx + 1}] = { name = "Skill${idx}", cost = { Mana = ${idx} }, crit = 5 },`,
    ).join('\n');
    const src =
      [
        'local Base = { baseVal = 1, baseFn = function() end }',
        'local Child = setmetatable({ childVal = 2, childFn = function() end }, { __index = Base })',
        'local data = {',
        dataEntries,
        '}',
        'return Child',
      ].join('\n') + '\n';

    const tree = parseLuaTree(src)!;
    const analysis1 = analyzeLuaFileOwners(tree.rootNode);
    const analysis2 = analyzeLuaFileOwners(tree.rootNode);
    expect(analysis1).toBe(analysis2);

    const { graph } = await parseLuaFiles({ 'mixed_data.lua': src });
    const nodes = [...graph.iterNodes()];
    const propNames = nodes.filter((n) => n.label === 'Property').map((n) => n.properties.name);
    const methodNames = nodes.filter((n) => n.label === 'Method').map((n) => n.properties.name);

    expect(propNames).toContain('baseVal');
    expect(propNames).toContain('childVal');
    expect(propNames).not.toContain('Mana');
    expect(propNames).not.toContain('crit');
    expect(methodNames).toContain('baseFn');
    expect(methodNames).toContain('childFn');
  });

  it('tolerates undefined scopes.imports.edgesAt() in luaIsGlobalNameFallbackPlausible', () => {
    const scopeId = 'scope:app.lua#1:0-10:0:Module';
    const plausible = luaIsGlobalNameFallbackPlausible({
      candidate: {
        nodeId: 'Function:global.lua:helper',
        name: 'helper',
        type: 'Function',
        filePath: 'global.lua',
        isExported: true,
      } as never,
      callerParsed: { filePath: 'app.lua' } as never,
      site: { name: 'helper', inScope: scopeId } as never,
      scopes: {
        scopeTree: {
          getScope: (id: string) =>
            id === scopeId ? { id: scopeId, parent: null, nameClaims: undefined } : undefined,
        },
        bindings: new Map(),
        imports: { edgesAt: () => undefined },
        defs: new Map(),
      } as never,
    } as never);
    expect(plausible).toBe(true);
  });

  it('resolves detached owner names for function M.f(), function M:f(), and nested function A.B:f()', () => {
    const src = [
      'function M.f() end',
      'function M:g() end',
      'function A.B:h() end',
      'function plain() end',
    ].join('\n');
    const tree = parseLuaTree(src)!;
    const decls = tree.rootNode.namedChildren.filter((c) => c.type === 'function_declaration');
    expect(decls).toHaveLength(4);

    // Direct lookup with `function_declaration` node (used by `member-owner.ts`).
    expect(luaResolveDetachedOwnerName(decls[0])).toBe('M');
    expect(luaResolveDetachedOwnerName(decls[1])).toBe('M');
    expect(luaResolveDetachedOwnerName(decls[2])).toBe('A.B');
    expect(luaResolveDetachedOwnerName(decls[3])).toBeUndefined();

    // Enclosing-owner walk starting at the method's name node (`ast-helpers.ts`).
    const walkOpts = { resolveDetachedOwnerName: luaResolveDetachedOwnerName };
    const walk = (n: (typeof decls)[number]) =>
      findEnclosingClassInfo(
        n.childForFieldName('name')!,
        'a.lua',
        undefined,
        undefined,
        undefined,
        undefined,
        walkOpts,
      );
    expect(walk(decls[0])).toEqual({ className: 'M' });
    expect(walk(decls[1])).toEqual({ className: 'M' });
    expect(walk(decls[2])).toEqual({ className: 'A.B' });
    expect(walk(decls[3])).toBeNull();
  });

  it('aligns luaExportChecker field/method visibility across local private, global, and returned module tables', async () => {
    const findFirstFieldName = (src: string) => {
      const tree = parseLuaTree(src)!;
      const stack = [tree.rootNode];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (cur.type === 'field') return cur.childForFieldName('name')!;
        for (let i = cur.namedChildCount - 1; i >= 0; i--) {
          stack.push(cur.namedChild(i)!);
        }
      }
      throw new Error('no field found');
    };

    expect(luaExportChecker(findFirstFieldName('local T = { value = 1 }\n'), 'value')).toBe(false);
    expect(luaExportChecker(findFirstFieldName('G = { value = 1 }\n'), 'value')).toBe(true);
    expect(luaExportChecker(findFirstFieldName('return { value = 1 }\n'), 'value')).toBe(true);
    expect(
      luaExportChecker(findFirstFieldName('local M = { value = 1 }\nreturn M\n'), 'value'),
    ).toBe(true);

    const src = [
      'local Private = { privVal = 1, privFn = function() end }',
      'Global = { globVal = 2, globFn = function() end }',
      'local Exported = { retVal = 3, retFn = function() end }',
      'return Exported',
    ].join('\n');
    const { graph } = await parseLuaFiles({ 'vis.lua': src });
    const nodes = [...graph.iterNodes()];
    const exportedOf = (label: string, name: string) =>
      nodes.find((n) => n.label === label && n.properties.name === name)?.properties.isExported;

    expect(exportedOf('Property', 'privVal')).toBe(false);
    expect(exportedOf('Method', 'privFn')).toBe(false);
    expect(exportedOf('Property', 'globVal')).toBe(true);
    expect(exportedOf('Method', 'globFn')).toBe(true);
    expect(exportedOf('Property', 'retVal')).toBe(true);
    expect(exportedOf('Method', 'retFn')).toBe(true);
  });

  it('tracks declaration identity for returned factory locals without emitting spurious $2 owners', async () => {
    const src = [
      'local M = {}',
      'function M.SameBlock()',
      '  local self = { stale = 1 }',
      '  local self = { live = 2 }',
      '  return self',
      'end',
      'function M.InnerShadow(cond)',
      '  local self = { outerProp = 1 }',
      '  if cond then',
      '    local self = { innerProp = 2 }',
      '  end',
      '  return self',
      'end',
      'function M.NonTableShadow()',
      '  local self = { deadProp = 1 }',
      '  local self = 42',
      '  return self',
      'end',
      'function M.InnerReturn(cond)',
      '  local self = { skippedOuter = 1 }',
      '  if cond then',
      '    local self = { returnedInner = 2 }',
      '    return self',
      '  end',
      '  return nil',
      'end',
      'return M',
    ].join('\n');

    const tree = parseLuaTree(src)!;
    const analysis = analyzeLuaFileOwners(tree.rootNode);
    const factoryOwners = analysis.owners.filter((o) => o.isSyntheticFactory);
    expect(factoryOwners.map((o) => o.qualifiedName)).toEqual([
      'M$SameBlock$self',
      'M$InnerShadow$self',
      'M$InnerReturn$self',
    ]);

    const { graph } = await parseLuaFiles({ 'factory_shadow.lua': src });
    const nodes = [...graph.iterNodes()];
    const classQns = nodes
      .filter((n) => n.label === 'Class')
      .map((n) => n.properties.qualifiedName);
    expect(classQns).toContain('M$SameBlock$self');
    expect(classQns).toContain('M$InnerShadow$self');
    expect(classQns).toContain('M$InnerReturn$self');
    expect(classQns.some((q) => typeof q === 'string' && q.includes('$2'))).toBe(false);
    expect(classQns).not.toContain('M$NonTableShadow$self');

    const propNames = nodes.filter((n) => n.label === 'Property').map((n) => n.properties.name);
    expect(propNames).toContain('live');
    expect(propNames).not.toContain('stale');
    expect(propNames).toContain('outerProp');
    expect(propNames).not.toContain('innerProp');
    expect(propNames).not.toContain('deadProp');
    expect(propNames).toContain('returnedInner');
    expect(propNames).not.toContain('skippedOuter');
  });
});
