import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { FIXTURES, getRelationships, runPipelineFromRepo, type PipelineResult } from './helpers.js';

describe('Go ranges over declared collection types', () => {
  let result: PipelineResult;
  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'go-named-range'), () => {}, {
      skipGraphPhases: true,
    });
  }, 60_000);

  it.each([
    ['badSlice', 13],
    ['badArray', 18],
    ['badString', 23],
    ['badRune', 28],
  ])('refuses the compiler-rejected Count selector in %s', (caller, line) => {
    const id = `Function:invalid/main.go:${caller}`;
    expect(result.graph.getNode(id)).toBeDefined();
    for (const kind of ['CALLS', 'ACCESSES']) {
      expect(
        getRelationships(result, kind).filter(
          (edge) => edge.rel.sourceId === id && edge.target === 'Count',
        ),
      ).toEqual([]);
    }
    for (const siteKind of ['call', 'read']) {
      expect(result.resolutionOutcomes).toContainEqual(
        expect.objectContaining({
          kind: 'suppressed',
          siteKind,
          reason: 'receiver-type-unresolved',
          declineDetail: 'untyped-binder',
          filePath: 'invalid/main.go',
          name: 'Count',
          range: expect.objectContaining({ startLine: line }),
        }),
      );
    }
  });

  it.each([
    ['namedBag', ['Bag.Count', 'Item.Visit']],
    ['namedArray', ['Item.Visit']],
    ['namedChan', ['Item.Visit']],
    ['namedMap', ['Item.Visit', 'Key.Visit']],
    ['aliasChain', ['Item.Visit']],
    ['localShape', ['Key.Visit']],
    ['integerShape', ['Counter.Tick']],
    ['aliasInteger', ['Counter.Tick']],
    ['definedInteger', ['OtherCounter.Tick']],
  ] as const)('uses the declared key and element methods in %s', (caller, selected) => {
    const targets = getRelationships(result, 'CALLS').filter((edge) => edge.source === caller);
    expect(new Set(targets.map((edge) => edge.rel.targetId))).toEqual(
      new Set(selected.map((name) => `Method:valid/main.go:${name}#0`)),
    );
  });

  it('keeps the built-in integer separate from a named integer method receiver', () => {
    for (const kind of ['CALLS', 'ACCESSES']) {
      expect(
        getRelationships(result, kind).filter(
          (edge) => edge.source === 'badInteger' && edge.target === 'Tick',
        ),
      ).toEqual([]);
    }
  });
});
