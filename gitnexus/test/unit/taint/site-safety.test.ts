import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import {
  createTypeScriptCfgVisitor,
  TS_FUNCTION_TYPES,
} from '../../../src/core/ingestion/cfg/visitors/typescript.js';
import { hasTaintSafeSites } from '../../../src/core/ingestion/taint/site-safety.js';
import { isEmitSafeCfg, hasEmitSafeFacts } from '../../../src/core/ingestion/cfg/emit.js';
import type {
  FunctionCfg,
  SiteRecord,
  StatementFacts,
} from '../../../src/core/ingestion/cfg/types.js';
import type { SyntaxNode } from '../../../src/core/ingestion/utils/ast-helpers.js';

// #2083 M3 U1 — `hasTaintSafeSites` mirrors `hasEmitSafeFacts`'s contract:
// out-of-range indices from a corrupted durable store must degrade to
// "skip taint for this function", never crash or fabricate matches. These
// tests build a REAL harvested CFG, then surgically corrupt the `sites`
// payload field-by-field — and pin that corrupt sites do NOT trip the
// CFG/REACHING_DEF guards (the degradation is taint-local).

const visitor = createTypeScriptCfgVisitor();

function cfgOf(code: string): FunctionCfg {
  const parser = new Parser();
  parser.setLanguage(TypeScript.typescript);
  const root = parser.parse(code).rootNode as SyntaxNode;
  const stack = [root];
  while (stack.length) {
    const n = stack.pop() as SyntaxNode;
    if (TS_FUNCTION_TYPES.has(n.type)) {
      const cfg = visitor.buildFunctionCfg(n, 'fixture.ts');
      if (cfg) return cfg;
    }
    for (let i = n.namedChildCount - 1; i >= 0; i--) {
      const c = n.namedChild(i);
      if (c) stack.push(c);
    }
  }
  throw new Error('no function found');
}

const BASE = cfgOf(`function f(req, x) { const b = req.body; exec(escape(x), b); }`);

/** Deep-copy and rewrite the FIRST site of the FIRST site-bearing statement. */
function mutateFirstSite(patch: (site: Record<string, unknown>) => void): FunctionCfg {
  const copy = JSON.parse(JSON.stringify(BASE)) as FunctionCfg;
  for (const block of copy.blocks) {
    for (const s of block.statements ?? []) {
      if (s.sites && s.sites.length > 0) {
        patch(s.sites[0] as unknown as Record<string, unknown>);
        return copy;
      }
    }
  }
  throw new Error('no site-bearing statement in fixture');
}

describe('hasTaintSafeSites — valid shapes pass', () => {
  it('a real harvested CFG passes', () => {
    expect(hasTaintSafeSites(BASE)).toBe(true);
  });

  it('a CFG with facts but no sites passes (absence is the well-formed empty case)', () => {
    const cfg = cfgOf(`function f() { let a = 1; a = 2; }`);
    expect(hasTaintSafeSites(cfg)).toBe(true);
  });

  it('a pre-M2 CFG with no statements at all passes', () => {
    const copy = JSON.parse(JSON.stringify(BASE)) as FunctionCfg;
    const stripped = {
      ...copy,
      bindings: undefined,
      blocks: copy.blocks.map((b) => ({ ...b, statements: undefined })),
    } as FunctionCfg;
    expect(hasTaintSafeSites(stripped)).toBe(true);
  });

  it('the full M3 surface validates on a JSON round-trip (durable-store shape)', () => {
    const cfg = cfgOf(
      'function f(req, dir, t) { const cp = require("child_process"); ' +
        'cp.exec(`ls ${dir}`); sql`q ${t}`; new Function(t); exec(...dir); }',
    );
    expect(hasTaintSafeSites(JSON.parse(JSON.stringify(cfg)) as FunctionCfg)).toBe(true);
  });
});

describe('hasTaintSafeSites — malformed indices reject', () => {
  it.each([
    { aliases: [[0, 999]] },
    { aliases: 'invalid' },
    { aliases: [[0, 0, { path: [42] }]] },
    { aliases: [[0, 0, { path: [], copiedExcept: 'host' }]] },
    { aliases: [[0, 0, { path: [], targetProperty: 42 }]] },
    { aliases: [[0, 0, { path: [], reaches: false }]] },
    { aliases: [[0, 0, { path: [], reaches: 1 }]] },
    { aliases: [[0, 0, { path: [], store: false }]] },
    { aliases: [[0, 0, { path: [], within: 1 }]] },
    { aliases: [[0, 0, { path: [], targetProperty: null, copiedExcept: [] }]] },
    { writes: [{ binding: 0, end: -1 }] },
    { writes: [{ binding: 0, end: 1, property: 42 }] },
    { writes: [{ binding: 0, end: 1, property: 'body', tail: [false] }] },
    { simpleCondition: 'true' },
    { calls: [[0, -1]] },
    { keys: 'invalid' },
    { keys: [['"oth\\x65r"']] },
    { keys: [['"oth\\x65r"', 42]] },
  ])('rejects malformed barrier facts on a statement without sites (%#)', (barrier) => {
    const cfg = cfgOf('function f(req) { const other = req; }');
    const stmt = cfg.blocks.flatMap((block) => block.statements ?? []).find((s) => !s.sites);
    if (!stmt) throw new Error('missing statement');
    Object.assign(stmt, { refinement: { barrier } });
    expect(hasTaintSafeSites(cfg)).toBe(false);
  });

  it.each([
    { path: [], targetProperty: null },
    { path: ['body'], targetProperty: null, reaches: true },
    { path: [], targetProperty: 'host', reaches: true },
    { path: [null], reaches: true },
    { path: ['body'], targetProperty: 'host', reaches: true, within: true, store: true },
  ])('accepts the alias access %j', (access) => {
    const cfg = cfgOf('function f(req) { const other = req; }');
    const stmt = cfg.blocks.flatMap((block) => block.statements ?? []).find((s) => !s.sites);
    if (!stmt) throw new Error('missing statement');
    Object.assign(stmt, { refinement: { barrier: { aliases: [[0, 0, access]] } } });
    expect(hasTaintSafeSites(cfg)).toBe(true);
  });

  // `Array.prototype.every` skips holes, so a sparse list would pass while its
  // consumers (`for...of` plus destructuring) read `undefined` out of it.
  const sparse = (...present: unknown[]): unknown[] => {
    const list: unknown[] = new Array(present.length + 1);
    present.forEach((item, i) => (list[i + 1] = item));
    return list;
  };

  it.each([
    ['keys', { keys: new Array(1) }],
    ['keys after a valid pair', { keys: sparse(['"oth\\x65r"', 'other']) }],
    ['aliases', { aliases: new Array(1) }],
    ['alias path', { aliases: [[0, 0, { path: new Array(1) }]] }],
    ['alias copiedExcept', { aliases: [[0, 0, { path: [], copiedExcept: new Array(1) }]] }],
    ['writes', { span: [0, 10], writes: new Array(1) }],
    [
      'write tail',
      { span: [0, 10], writes: [{ binding: 0, end: 1, property: 'body', tail: new Array(1) }] },
    ],
    ['calls', { span: [0, 10], calls: new Array(1) }],
  ])('rejects a sparse list of %s', (_label, barrier) => {
    const cfg = cfgOf('function f(req) { const other = req; }');
    const stmt = cfg.blocks.flatMap((block) => block.statements ?? []).find((s) => !s.sites);
    if (!stmt) throw new Error('missing statement');
    Object.assign(stmt, { refinement: { barrier } });
    expect(hasTaintSafeSites(cfg)).toBe(false);
  });

  it('rejects a call end offset of zero, which no call expression can have', () => {
    const cfg = cfgOf('function f(req) { if (!isValidText(req.body)) return; exec(req.body); }');
    expect(hasTaintSafeSites(cfg)).toBe(true);
    const calls = cfg.blocks
      .flatMap((block) => block.statements ?? [])
      .flatMap((statement) => statement.refinement?.barrier?.calls ?? []);
    expect(calls.length).toBeGreaterThan(0);
    // Every harvested end is the absolute offset one past the call's last character.
    expect(calls.every(([, end]) => end > 0)).toBe(true);
    for (const statement of cfg.blocks.flatMap((block) => block.statements ?? [])) {
      const barrier = statement.refinement?.barrier;
      if (barrier?.calls)
        Object.assign(barrier, { calls: barrier.calls.map(([site]) => [site, 0]) });
    }
    expect(hasTaintSafeSites(cfg)).toBe(false);
  });

  it.each([
    [true, true],
    [1, false],
    ['yes', false],
  ])('accepts only `true` as the inside flag of a harvested write (%j)', (flag, expected) => {
    const cfg = cfgOf(
      'function f(req) { if (!isValidText(req.body)) return; mutate({ ...req }); }',
    );
    const writes = cfg.blocks
      .flatMap((block) => block.statements ?? [])
      .flatMap((statement) => statement.refinement?.barrier?.writes ?? []);
    const inside = writes.filter((write) => write.inside);
    expect(inside.length).toBeGreaterThan(0);
    for (const write of inside) Object.assign(write, { inside: flag });
    expect(hasTaintSafeSites(cfg)).toBe(expected);
  });

  describe('barrier offsets outside the owning statement', () => {
    const statementText = 'mutate(req.body);';
    const source = `function f(req) { if (!isValidText(req.body)) return; ${statementText} exec(req.body); }`;
    const start = source.indexOf(statementText);
    const end = start + statementText.length;
    type Barrier = { span?: unknown; writes?: unknown[]; calls?: unknown[] };
    const harvest = (): { cfg: FunctionCfg; barrier: Barrier } => {
      const cfg = cfgOf(source);
      const barrier = cfg.blocks
        .flatMap((block) => block.statements ?? [])
        .flatMap((statement) => statement.refinement?.barrier ?? [])
        .find((effects) => effects.span?.[0] === start);
      if (!barrier) throw new Error('missing barrier facts');
      return { cfg, barrier: barrier as Barrier };
    };

    it('records the span of the statement the offsets belong to, and accepts the harvested facts', () => {
      const { cfg, barrier } = harvest();
      expect(barrier.span).toEqual([start, end]);
      expect(hasTaintSafeSites(cfg)).toBe(true);
    });

    it.each([
      ['a write that ends after the statement', end + 1],
      ['a write that ends at the statement start', start],
      ['a write that ends far beyond any source', Number.MAX_SAFE_INTEGER],
    ])('rejects %s', (_label, offset) => {
      const { cfg, barrier } = harvest();
      barrier.writes = barrier.writes?.map((write) => ({ ...(write as object), end: offset }));
      expect(hasTaintSafeSites(cfg)).toBe(false);
    });

    it('rejects a call that ends after the statement', () => {
      const { cfg, barrier } = harvest();
      barrier.calls = [[0, end + 1]];
      expect(hasTaintSafeSites(cfg)).toBe(false);
    });

    it.each([[[3, 2]], [[-1, 5]], [[0.5, 5]], ['0,5'], [[1, 2, 3]], [undefined]])(
      'rejects the malformed span %j next to writes',
      (span) => {
        const { cfg, barrier } = harvest();
        barrier.span = span;
        expect(hasTaintSafeSites(cfg)).toBe(false);
      },
    );
  });

  it('out-of-range receiver', () => {
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.receiver = 999)))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.receiver = -1)))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.receiver = 1.5)))).toBe(false);
  });

  it('out-of-range member-read object / missing property', () => {
    const cfg = cfgOf(`function f(req) { const b = req.body; }`);
    const corrupt = JSON.parse(JSON.stringify(cfg)) as FunctionCfg;
    const site = corrupt.blocks.flatMap((b) => [...(b.statements ?? [])]).find((s) => s.sites)!
      .sites![0] as unknown as Record<string, unknown>;
    site.object = 999;
    expect(hasTaintSafeSites(corrupt)).toBe(false);
    site.object = 0;
    delete site.property;
    expect(hasTaintSafeSites(corrupt)).toBe(false);
  });

  it('out-of-range arg binding entry and via-site tag', () => {
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.args = [[999]])))).toBe(false);
    // via-tag site index must be in range of the SAME statement's sites array
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.args = [[[0, 999]]])))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.args = [[[0, -1]]])))).toBe(false);
    // tuple arity is exact
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.args = [[[0, 1, 2]]])))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.args = [['x']])))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.args = [0])))).toBe(false);
    expect(
      hasTaintSafeSites(mutateFirstSite((s) => (s.argBare = [42] as unknown as number[][]))),
    ).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.argBare = [[999]])))).toBe(false);
    expect(
      hasTaintSafeSites(mutateFirstSite((s) => (s.argBare = [['x'] as unknown as number[]]))),
    ).toBe(false);
    expect(
      hasTaintSafeSites(mutateFirstSite((s) => (s.argDynamic = [42] as unknown as number[][]))),
    ).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.argDynamic = [[999]])))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.argDynamic = [[0]])))).toBe(true);
  });

  it('out-of-range resultDefs / parent / spread / kind / callee', () => {
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.resultDefs = [999])))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.resultDefs = new Array(1))))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.parent = [999, 0])))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.parent = [0, -1])))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.parent = [0])))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.spread = -1)))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.kind = 'evil')))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.callee = 42)))).toBe(false);
    expect(hasTaintSafeSites(mutateFirstSite((s) => (s.requireArg = 42)))).toBe(false);
  });

  it('sites without a binding table reject (nothing to range-check against)', () => {
    const copy = JSON.parse(JSON.stringify(BASE)) as { bindings?: unknown };
    delete copy.bindings;
    expect(hasTaintSafeSites(copy as FunctionCfg)).toBe(false);
  });

  it('non-array sites and null site entries reject', () => {
    const corrupt = JSON.parse(JSON.stringify(BASE)) as FunctionCfg;
    const stmt = corrupt.blocks.flatMap((b) => [...(b.statements ?? [])]).find((s) => s.sites) as {
      sites: unknown;
    };
    stmt.sites = { not: 'an array' };
    expect(hasTaintSafeSites(corrupt)).toBe(false);
    stmt.sites = [null];
    expect(hasTaintSafeSites(corrupt)).toBe(false);
  });
});

describe('hasTaintSafeSites — degradation is taint-local (KTD2)', () => {
  it('corrupt sites do NOT trip the CFG or REACHING_DEF guards', () => {
    const corrupt = mutateFirstSite((s) => (s.receiver = 999));
    expect(hasTaintSafeSites(corrupt)).toBe(false);
    // The CFG layer and the facts layer keep their own guards green — the
    // function degrades to "no taint", never to "no CFG"/"no REACHING_DEF".
    expect(isEmitSafeCfg(corrupt)).toBe(true);
    expect(hasEmitSafeFacts(corrupt)).toBe(true);
  });

  it('and the inverse: corrupt FACTS are not a sites problem (separate guards)', () => {
    const corrupt = JSON.parse(JSON.stringify(BASE)) as FunctionCfg;
    const stmt = corrupt.blocks.flatMap((b) => [...(b.statements ?? [])])[1] as StatementFacts & {
      defs: number[];
    };
    stmt.defs.push(999);
    expect(hasEmitSafeFacts(corrupt)).toBe(false);
    const sites: readonly SiteRecord[] | undefined = corrupt.blocks
      .flatMap((b) => [...(b.statements ?? [])])
      .find((s) => s.sites)?.sites;
    expect(sites).toBeDefined();
    expect(hasTaintSafeSites(corrupt)).toBe(true);
  });
});
