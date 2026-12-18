import { describe, it, expect } from 'vitest';
import { SupportedLanguages } from 'gitnexus-shared';
import { createLuaCfgVisitor } from '../../../src/core/ingestion/cfg/visitors/lua.js';
import { isExitReachableFromAllBlocks } from '../../../src/core/ingestion/cfg/post-dominators.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { requireVendoredGrammar } from '../../../src/core/tree-sitter/vendored-grammars.js';
import { block, edgeKinds, makeCfgHarness, reachable, reaches } from '../../helpers/cfg-harness.js';

// Lua is an optional vendored grammar: hosts without its prebuild skip these rows.
const Lua = isLanguageAvailable(SupportedLanguages.Lua)
  ? requireVendoredGrammar('tree-sitter-lua')
  : undefined;

describe.skipIf(!Lua)('Lua CFG visitor (control flow only)', () => {
  const harness = () =>
    makeCfgHarness(Lua as Parameters<typeof makeCfgHarness>[0], createLuaCfgVisitor(), 'a.lua');

  it('builds one CFG per function form, including anonymous closures', () => {
    const cfgs = harness().cfgsOf(
      [
        'function g() end',
        'local function l() return 1 end',
        'local f = function(x) return x end',
        'M.run = function() end',
      ].join('\n'),
    );
    expect(cfgs).toHaveLength(4);
    for (const cfg of cfgs) expect(cfg.bindings).toBeUndefined(); // no def/use harvest
  });

  it('wires if / elseif / else with cond-true and cond-false', () => {
    const cfg = harness().cfgOf(
      [
        'function f(x)',
        '  if x == 1 then',
        '    a()',
        '  elseif x == 2 then',
        '    b()',
        '  else',
        '    c()',
        '  end',
        '  d()',
        'end',
      ].join('\n'),
    );
    const kinds = edgeKinds(cfg);
    expect(kinds.has('cond-true')).toBe(true);
    expect(kinds.has('cond-false')).toBe(true);
    const first = block(cfg, 'x == 1');
    const second = block(cfg, 'x == 2');
    expect(cfg.edges).toContainEqual({ from: first, to: second, kind: 'cond-false' });
    for (const arm of ['a()', 'b()', 'c()'])
      expect(reaches(cfg, block(cfg, arm), block(cfg, 'd()'))).toBe(true);
    expect(isExitReachableFromAllBlocks(cfg)).toBe(true);
  });

  it('routes return to EXIT and break to the loop exit', () => {
    const cfg = harness().cfgOf(
      [
        'function f(t)',
        '  for i = 1, #t do',
        '    if t[i] then break end',
        '    work(i)',
        '  end',
        '  while true do',
        '    if done() then return 1 end',
        '  end',
        'end',
      ].join('\n'),
    );
    const kinds = edgeKinds(cfg);
    for (const kind of ['loop-back', 'break', 'return', 'cond-false'])
      expect(kinds.has(kind)).toBe(true);
    expect(cfg.edges).toContainEqual({
      from: block(cfg, 'return 1'),
      to: cfg.exitIndex,
      kind: 'return',
    });
    expect(isExitReachableFromAllBlocks(cfg)).toBe(true);
  });

  it('runs a repeat body before its until test', () => {
    const cfg = harness().cfgOf(
      ['function f()', '  repeat', '    step()', '  until ready()', '  after()', 'end'].join('\n'),
    );
    const body = block(cfg, 'step()');
    const test = block(cfg, 'ready()');
    expect(cfg.edges).toContainEqual({ from: body, to: test, kind: 'seq' });
    expect(cfg.edges).toContainEqual({ from: test, to: body, kind: 'loop-back' });
    expect(cfg.edges.some((e) => e.from === test && e.kind === 'cond-true')).toBe(true);
    expect(reaches(cfg, test, block(cfg, 'after()'))).toBe(true);
    expect(reachable(cfg, block(cfg, 'after()'))).toBe(true);
  });

  it('handles generic for, stepped numeric for, do blocks, empty loops/arms, and stray break', () => {
    const cfg = harness().cfgOf(
      [
        'function f(do_it)',
        '  for k, v in pairs(do_it) do work(k, v) end',
        '  for i = 1, 10, 2 do end',
        '  while false do end',
        '  repeat until done()',
        '  do end',
        '  do local a = 1; use(a) end',
        '  if flag then end',
        '  if other then break end',
        'end',
      ].join('\n'),
    );
    expect(cfg.blocks.some((b) => b.text.includes('pairs(do_it)'))).toBe(true);
    expect(cfg.blocks.some((b) => b.text.includes('for i = 1, 10, 2'))).toBe(true);
    expect(cfg.blocks.some((b) => b.text.includes('use(a)'))).toBe(true);
    expect(isExitReachableFromAllBlocks(cfg)).toBe(true);
    const nonFn = harness().parse('local x = 1').firstNamedChild;
    expect(nonFn).not.toBeNull();
    if (nonFn) {
      expect(createLuaCfgVisitor().buildFunctionCfg(nonFn, 'a.lua')).toBeUndefined();
    }
  });

  it('keeps nested functions opaque and handles empty bodies', () => {
    const outer = harness().cfgOf(
      ['function outer()', '  local cb = function() if x then y() end end', '  cb()', 'end'].join(
        '\n',
      ),
    );
    expect(edgeKinds(outer).has('cond-true')).toBe(false); // nested `if` belongs to the closure CFG
    const empty = harness().cfgOf('function nothing() end');
    expect(empty.edges).toContainEqual({
      from: empty.entryIndex,
      to: empty.exitIndex,
      kind: 'seq',
    });
  });
});
