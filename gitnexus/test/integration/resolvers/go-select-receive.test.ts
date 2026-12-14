import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { compareCodeUnits } from '../../../tools/compiler-conformance/compare.mjs';
import { FIXTURES, getRelationships, type PipelineResult, runPipelineFromRepo } from './helpers.js';

describe('Go select receive declarations', () => {
  let result: PipelineResult;
  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'go-select-receive'), () => {}, {
      skipGraphPhases: true,
    });
  }, 60_000);

  function targets(caller: string, member: string, file = 'main.go'): string[] {
    const source = `Function:${file}:${caller}`;
    expect(result.graph.getNode(source)).toBeDefined();
    return getRelationships(result, 'CALLS')
      .filter((edge) => edge.rel.sourceId === source && edge.target === member)
      .map((edge) => edge.rel.targetId)
      .sort(compareCodeUnits);
  }

  it.each([
    ['single', 'Touch', ['Item']],
    ['single', 'Before', ['Outer']],
    ['single', 'Default', ['Outer']],
    ['single', 'After', ['Outer']],
    ['paired', 'Touch', ['Item']],
    ['paired', 'Check', ['Flag']],
    ['header', 'Inbox', ['Outer']],
    ['header', 'Touch', ['Item']],
    ['siblings', 'Touch', ['Alternate', 'Item']],
    ['named', 'Touch', ['Item']],
    ['assigned', 'Touch', ['Outer', 'Outer']],
  ] as const)('resolves %s to the visible receiver for %s', (caller, member, owners) => {
    expect(targets(caller, member)).toEqual(
      owners.map((owner) => `Method:main.go:${owner}.${member}#0`),
    );
  });

  it('resolves a received type whose declaration shadows a predeclared scalar', () => {
    const file = 'namesake/main.go';
    expect(targets('accept', 'Touch', file)).toEqual([
      `Method:${file}:Outer.Touch#0`,
      `Method:${file}:int.Touch#0`,
    ]);
  });

  it.each([
    ['badFlag', 'Check', 'Flag', 12],
    ['badChannel', 'Bad', 'Outer', 20],
    ['badElement', 'Bad', 'Outer', 28],
  ] as const)(
    'keeps the default target and refuses the invalid receive in %s',
    (caller, member, owner, line) => {
      const file = 'invalid/main.go';
      expect(targets(caller, member, file)).toEqual([`Method:${file}:${owner}.${member}#0`]);
      for (const kind of ['CALLS', 'ACCESSES'] as const) {
        expect(
          getRelationships(result, kind).some(
            (edge) =>
              edge.rel.sourceId === `Function:${file}:${caller}` &&
              edge.target === member &&
              edge.rel.id.split(':').at(-4) === String(line),
          ),
        ).toBe(false);
      }
      for (const siteKind of ['call', 'read']) {
        expect(result.resolutionOutcomes).toContainEqual(
          expect.objectContaining({
            filePath: file,
            name: member,
            siteKind,
            kind: 'suppressed',
            reason: 'receiver-type-unresolved',
            declineDetail: 'untyped-binder',
            candidateIds: [],
            range: expect.objectContaining({ startLine: line }),
          }),
        );
      }
    },
  );
});
