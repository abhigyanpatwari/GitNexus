import { describe, it, expect } from 'vitest';
import { SupportedLanguages } from 'gitnexus-shared';
import { requireVendoredGrammar } from '../../../src/core/tree-sitter/vendored-grammars.js';
import {
  createLuaCfgVisitor,
  UnsupportedLuaCfg,
} from '../../../src/core/ingestion/cfg/visitors/lua.js';
import { computeControlDependence } from '../../../src/core/ingestion/cfg/control-dependence.js';
import { computeReachingDefs } from '../../../src/core/ingestion/cfg/reaching-defs.js';
import { makeCfgHarness, allSites } from '../../helpers/cfg-harness.js';
import { optionalGrammarGate } from '../../helpers/optional-grammar.js';

const luaGate = optionalGrammarGate(SupportedLanguages.Lua);

describe.skipIf(luaGate.skip)('Lua CFG visitor & LuaHarvester (Workstream D)', () => {
  const grammar = requireVendoredGrammar('tree-sitter-lua') as Parameters<typeof makeCfgHarness>[0];
  const visitor = createLuaCfgVisitor();
  const harness = makeCfgHarness(grammar, visitor, 'test.lua');

  it('implements sequential scope-splitting for local x = x, repeat CDG T/F, for header outer scope, and goto/label', () => {
    const src = [
      'function f(x)',
      '  local x = x',
      '  repeat',
      '    local y = 1',
      '  until y > 0',
      '  local i = 0',
      '  for i = i, 10 do',
      '    local z = i',
      '  end',
      '  ::L::',
      '  if i > 0 then goto L end',
      'end',
    ].join('\n');

    const cfgs = harness.cfgsOf(src);
    expect(cfgs).toHaveLength(1);
    const cfg = cfgs[0];
    const bindings = cfg.bindings!;

    // Two distinct `x` bindings: param x (formalIndex 0) and shadowed local x.
    const xBindings = bindings.map((b, idx) => ({ b, idx })).filter(({ b }) => b.name === 'x');
    expect(xBindings).toHaveLength(2);
    const paramX = xBindings.find(({ b }) => b.kind === 'param')!;
    const localX = xBindings.find(({ b }) => b.kind === 'let')!;
    expect(paramX.b.formalIndex).toBe(0);
    expect(localX).toBeDefined();

    // `local x = x` must USE outer paramX and DEF localX!
    const declStmt = cfg.blocks.flatMap((b) => b.statements ?? []).find((s) => s.line === 2)!;
    expect(declStmt.uses).toContain(paramX.idx);
    expect(declStmt.defs).toContain(localX.idx);

    // `repeat local y = 1 until y > 0`: until condition reads body's local `y`, and cond-true exits while loop-back returns to body.
    const yBinding = bindings.findIndex((b) => b.name === 'y');
    expect(yBinding).toBeGreaterThanOrEqual(0);
    const untilStmt = cfg.blocks.flatMap((b) => b.statements ?? []).find((s) => s.line === 5)!;
    expect(untilStmt.uses).toContain(yBinding);
    const repeatCondBlock = cfg.blocks.findIndex((b) => b.text.includes('y > 0'));
    const condOutEdges = cfg.edges.filter((e) => e.from === repeatCondBlock);
    expect(condOutEdges.some((e) => e.kind === 'cond-true')).toBe(true);
    expect(condOutEdges.some((e) => e.kind === 'loop-back')).toBe(true);

    // CDG computes cleanly with 'F' loop-back control dependence for repeat.
    const cdg = computeControlDependence(cfg);
    expect(cdg.truncated).toBe(false);
    const repeatBodyBlock = cfg.blocks.findIndex((b) => b.text.includes('local y = 1'));
    expect(
      cdg.edges.some(
        (e) =>
          e.controllerBlock === repeatCondBlock &&
          e.dependentBlock === repeatBodyBlock &&
          e.label === 'F',
      ),
    ).toBe(true);

    // `for i = i, 10 do`: init reads outer `i`, NOT loop binder `i`.
    const iBindings = bindings.map((b, idx) => ({ b, idx })).filter(({ b }) => b.name === 'i');
    expect(iBindings).toHaveLength(2);
    const outerI = iBindings[0].idx;
    const loopI = iBindings[1].idx;
    const forInitStmt = cfg.blocks
      .flatMap((b) => b.statements ?? [])
      .find((s) => s.line === 7 && s.uses.length > 0)!;
    expect(forInitStmt.uses).toContain(outerI);
    expect(forInitStmt.uses).not.toContain(loopI);

    // Reaching defs solves cleanly.
    const rd = computeReachingDefs(cfg);
    expect(rd.status).toBe('computed');
  });

  it('declares colon self as kind: "let" while explicit params have kind: "param" with formalIndex 0..n-1', () => {
    const src = 'function M:m(a, b)\n  return self.x + a + b\nend\n';
    const [cfg] = harness.cfgsOf(src);
    const bindings = cfg.bindings!;
    const selfB = bindings.find((b) => b.name === 'self')!;
    const aB = bindings.find((b) => b.name === 'a')!;
    const bB = bindings.find((b) => b.name === 'b')!;

    expect(selfB.kind).toBe('let');
    expect(selfB.formalIndex).toBeUndefined();
    expect(aB.kind).toBe('param');
    expect(aB.formalIndex).toBe(0);
    expect(bB.kind).toBe('param');
    expect(bB.formalIndex).toBe(1);
  });

  it('throws UnsupportedLuaCfg on unresolved goto label', () => {
    const src = 'function bad()\n  goto nope\nend\n';
    expect(() => harness.cfgsOf(src)).toThrow(UnsupportedLuaCfg);
  });

  it('models unshadowed error() as throw -> EXIT and shadowed error() as normal call', () => {
    const src = [
      'function throwsErr(x)',
      '  if x then error("boom") end',
      '  return 1',
      'end',
      'function shadowedErr()',
      '  local error = function() end',
      '  error("ok")',
      '  return 2',
      'end',
    ].join('\n');

    const [cfg1, cfg2] = harness.cfgsOf(src);
    expect(cfg1.edges.some((e) => e.kind === 'throw')).toBe(true);
    expect(cfg2.edges.some((e) => e.kind === 'throw')).toBe(false);
  });

  it('omits site.at on static require/dofile/loadfile and preserves site.at on dynamic calls', () => {
    const src = [
      'function f(p)',
      '  local m = require("m")',
      '  dofile("a.lua")',
      '  dofile(p)',
      '  loadfile("b.lua")',
      '  loadfile(p)',
      '  pcall(g, 1)',
      '  m:run()',
      'end',
    ].join('\n');
    const [cfg] = harness.cfgsOf(src);
    const sites = allSites(cfg).filter((s) => s.kind === 'call');
    const staticReq = sites.find((s) => s.callee === 'require')!;
    const staticDofile = sites.find((s) => s.callee === 'dofile' && s.at === undefined);
    const dynDofile = sites.find((s) => s.callee === 'dofile' && s.at !== undefined);
    const staticLoadfile = sites.find((s) => s.callee === 'loadfile' && s.at === undefined);
    const dynLoadfile = sites.find((s) => s.callee === 'loadfile' && s.at !== undefined);
    expect(staticReq.at).toBeUndefined();
    expect(staticDofile).toBeDefined();
    expect(dynDofile?.at).toEqual([4, 2]);
    expect(staticLoadfile).toBeDefined();
    expect(dynLoadfile?.at).toEqual([6, 2]);
  });

  it('records variable uses for bracketed identifier keys {[key] = value} but not bare {key = value}', () => {
    const src = [
      'function f(dynKey, labelKey, val)',
      '  local a = { [dynKey] = val }',
      '  local b = { labelKey = val }',
      '  return a, b',
      'end',
    ].join('\n');

    const [cfg] = harness.cfgsOf(src);
    const bindings = cfg.bindings!;
    const dynKeyIdx = bindings.findIndex((b) => b.name === 'dynKey');
    const labelKeyIdx = bindings.findIndex((b) => b.name === 'labelKey');
    const valIdx = bindings.findIndex((b) => b.name === 'val');
    expect(dynKeyIdx).toBeGreaterThanOrEqual(0);
    expect(labelKeyIdx).toBeGreaterThanOrEqual(0);
    expect(valIdx).toBeGreaterThanOrEqual(0);

    const stmts = cfg.blocks.flatMap((b) => b.statements ?? []);
    const bracketStmt = stmts.find((s) => s.line === 2)!;
    const bareStmt = stmts.find((s) => s.line === 3)!;

    expect(bracketStmt.uses).toContain(dynKeyIdx);
    expect(bracketStmt.uses).toContain(valIdx);
    expect(bareStmt.uses).not.toContain(labelKeyIdx);
    expect(bareStmt.uses).toContain(valIdx);
  });

  it('scopes goto labels per lexical block (shadowed inner ::L:: never hijacks outer goto)', () => {
    const src = [
      'function scoped(cond)',
      '  ::L::',
      '  do',
      '    if cond then goto L end',
      '    ::L::',
      '    if not cond then goto outerOnly end',
      '  end',
      '  if cond then goto L end',
      '  ::outerOnly::',
      '  return 1',
      'end',
    ].join('\n');

    const [cfg] = harness.cfgsOf(src);
    const outerLabelIdx = cfg.blocks.findIndex((b) => b.startLine === 2 && b.text === '::L::');
    const innerLabelIdx = cfg.blocks.findIndex((b) => b.startLine === 5 && b.text === '::L::');
    const outerOnlyLabelIdx = cfg.blocks.findIndex(
      (b) => b.startLine === 9 && b.text === '::outerOnly::',
    );
    const innerGotoL = cfg.blocks.findIndex((b) => b.startLine === 4 && b.text === 'goto L');
    const innerGotoOuter = cfg.blocks.findIndex(
      (b) => b.startLine === 6 && b.text === 'goto outerOnly',
    );
    const outerGotoL = cfg.blocks.findIndex((b) => b.startLine === 8 && b.text === 'goto L');

    expect(outerLabelIdx).toBeGreaterThanOrEqual(0);
    expect(innerLabelIdx).toBeGreaterThanOrEqual(0);
    expect(outerOnlyLabelIdx).toBeGreaterThanOrEqual(0);

    // Inner forward `goto L` resolves to the inner `::L::`.
    expect(cfg.edges.some((e) => e.from === innerGotoL && e.to === innerLabelIdx)).toBe(true);
    expect(cfg.edges.some((e) => e.from === innerGotoL && e.to === outerLabelIdx)).toBe(false);

    // Inner forward `goto outerOnly` falls back to the enclosing outer `::outerOnly::`.
    expect(cfg.edges.some((e) => e.from === innerGotoOuter && e.to === outerOnlyLabelIdx)).toBe(
      true,
    );

    // Outer backward `goto L` after `do ... end` resolves to the outer `::L::`, never the inner one.
    expect(cfg.edges.some((e) => e.from === outerGotoL && e.to === outerLabelIdx)).toBe(true);
    expect(cfg.edges.some((e) => e.from === outerGotoL && e.to === innerLabelIdx)).toBe(false);

    // Jumping from an outer block into an exited inner block's label fails closed.
    const illegal = ['function badJump()', '  do ::inner:: end', '  goto inner', 'end'].join('\n');
    expect(() => harness.cfgsOf(illegal)).toThrow(UnsupportedLuaCfg);
  });
});
