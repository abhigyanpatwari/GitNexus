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
    ['badSlice', 13, 'Count'],
    ['badArray', 18, 'Count'],
    ['badString', 23, 'Count'],
    ['badRune', 28, 'Count'],
    ['badInteger', 38, 'Tick'],
  ] as const)('refuses the compiler-rejected selector in %s', (caller, line, member) => {
    const id = `Function:invalid/main.go:${caller}`;
    expect(result.graph.getNode(id)).toBeDefined();
    for (const kind of ['CALLS', 'ACCESSES']) {
      expect(
        getRelationships(result, kind).filter(
          (edge) => edge.rel.sourceId === id && edge.target === member,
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
          name: member,
          candidateIds: [],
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

  it.each(['namesake', 'aliasOfNamesake'])(
    'retains a user-defined integer and its Tick method in %s',
    (caller) => {
      const targets = getRelationships(result, 'CALLS').filter((edge) => edge.source === caller);
      expect(targets.map((edge) => edge.rel.targetId)).toEqual([
        'Method:namesake/main.go:int.Tick#0',
      ]);
    },
  );
});
