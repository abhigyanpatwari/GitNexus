import {
  describe,
  expect,
  it,
  getResolutionOutcomes,
  useFixture,
} from '../../../support/fixtures.js';
import type { PipelineResult } from '../../../support/fixtures.js';

const ambiguousCandidates = (result: PipelineResult, line: number) =>
  getResolutionOutcomes(result)
    .filter(
      (outcome) =>
        outcome.kind === 'suppressed' &&
        outcome.phase === 'receiver-bound-calls' &&
        outcome.name === 'm' &&
        outcome.range.startLine === line &&
        outcome.reason.startsWith('overload-ambiguous'),
    )
    .flatMap((outcome) => (outcome.kind === 'suppressed' ? outcome.candidateIds : []));

// Candidate ids name the declaration line: `def:c.ts#<line>:<col>:Method:m`.
const declarationLines = (ids: readonly string[]) =>
  ids.map((id) => Number(/#(\d+):/.exec(id)?.[1])).sort((a, b) => a - b);

describe('TS: an overload-ambiguity record lists only the side the receiver reaches', () => {
  const run = useFixture('ts-overload-record-receiver-side', {
    'c.ts':
      'export class C {\n' +
      '  m(a: string): void {}\n' +
      '  m(a: number, b?: number): void {}\n' +
      '  static m(a: boolean): void {}\n' +
      '  run(x) { this.m(x); }\n' +
      '}\n' +
      'export class S {\n' +
      '  static m(a: string): void {}\n' +
      '  static m(a: number, b?: number): void {}\n' +
      '  m(a: boolean): void {}\n' +
      '}\n' +
      'export function go(x) { S.m(x); }\n',
  });

  it('an instance call does not list static overloads', () => {
    expect(declarationLines(ambiguousCandidates(run(), 5))).toEqual([2, 3]);
  });

  it('a class-receiver call does not list instance overloads', () => {
    expect(declarationLines(ambiguousCandidates(run(), 12))).toEqual([8, 9]);
  });
});
