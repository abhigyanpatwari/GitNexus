import { describe, it, expect } from 'vitest';
import { collectFunctionCfgs } from '../../../src/core/ingestion/cfg/collect.js';
import { rustProvider } from '../../../src/core/ingestion/languages/rust.js';
import { parseMacroSource } from '../../../src/core/ingestion/languages/rust/macro-argument-calls.js';
import type { BlockWithCallRanges, FunctionCfg } from '../../../src/core/ingestion/cfg/types.js';

// A CFG built from an embedded script's tree is shifted into the file's coordinates by
// `lineOffset`. Every coordinate the CFG carries has to move with it, the ranges of the calls
// inside macro arguments and the anchors of the call sites included: they are looked up by
// source position.
const SOURCE = 'fn f() {\n    plain(0);\n    println!("{}", helper(1));\n}\n';
const OFFSET = 7;

function cfgsAt(offset: number): readonly FunctionCfg[] {
  const visitor = rustProvider.cfgVisitor;
  if (!visitor) throw new Error('the Rust provider has no CFG visitor');
  return collectFunctionCfgs(parseMacroSource(SOURCE), visitor, 'fixture.rs', 0, offset).cfgs;
}

const rangesOf = (cfg: FunctionCfg) =>
  cfg.blocks.flatMap((block: BlockWithCallRanges) => block.resolvedCallRanges ?? []);
const anchorsOf = (cfg: FunctionCfg) =>
  cfg.blocks.flatMap((block) =>
    (block.statements ?? []).flatMap((statement) =>
      (statement.sites ?? []).flatMap((site) => (site.at ? [site.at[0]] : [])),
    ),
  );

describe('collectFunctionCfgs with a line offset', () => {
  it('carries a macro argument range that the unshifted CFG has', () => {
    const [plain] = cfgsAt(0);
    expect(rangesOf(plain)).toHaveLength(1);
    expect(anchorsOf(plain).length).toBeGreaterThan(0);
  });

  it('shifts the lines of the blocks, the macro argument ranges and the call anchors together', () => {
    const [plain] = cfgsAt(0);
    const [shifted] = cfgsAt(OFFSET);
    expect(shifted.functionStartLine).toBe(plain.functionStartLine + OFFSET);
    expect(rangesOf(shifted)).toEqual(
      rangesOf(plain).map(([startLine, startCol, endLine, endCol]) => [
        startLine + OFFSET,
        startCol,
        endLine + OFFSET,
        endCol,
      ]),
    );
    expect(anchorsOf(shifted)).toEqual(anchorsOf(plain).map((line) => line + OFFSET));
  });

  // A field that holds a line and is added to the CFG later must move too: every property whose
  // name says it is a line is compared, wherever it sits in the CFG.
  it('shifts every property named for a line, at any depth', () => {
    const lines: [string, number][] = [];
    const walk = (value: unknown, path: string, out: [string, number][]): void => {
      if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${path}[${i}]`, out));
      else if (value && typeof value === 'object')
        for (const [key, child] of Object.entries(value))
          if (typeof child === 'number' && /line/iu.test(key)) out.push([`${path}.${key}`, child]);
          else walk(child, `${path}.${key}`, out);
    };
    const shifted: [string, number][] = [];
    walk(cfgsAt(0)[0], 'cfg', lines);
    walk(cfgsAt(OFFSET)[0], 'cfg', shifted);
    expect(lines.length).toBeGreaterThan(4);
    expect(shifted.map(([path]) => path)).toEqual(lines.map(([path]) => path));
    for (const [i, [path, line]] of lines.entries())
      expect(shifted[i][1]).toBe(path.endsWith('.declLine') && line === 0 ? 0 : line + OFFSET);
  });
});
