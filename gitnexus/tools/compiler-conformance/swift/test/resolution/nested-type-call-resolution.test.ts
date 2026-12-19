import {
  describe,
  expect,
  it,
  findDanglingEdges,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';

const CASES = [
  {
    language: 'Swift',
    skip: !isLanguageAvailable(SupportedLanguages.Swift),
    file: 'S.swift',
    caller: 'use',
    member: 'foo',
    expectedOwner: 'B.Inner',
    resolves: false,
    content:
      'struct A {\n  struct Inner {\n    func foo() -> Int { return 1 }\n  }\n}\n' +
      'struct B {\n  struct Inner {\n    func foo() -> Int { return 2 }\n  }\n}\n' +
      'func use() -> Int {\n  return B.Inner().foo()\n}\n',
  },
] as const;

for (const testCase of CASES) {
  const describeCase = describe.skipIf(testCase.skip);
  describeCase(`${testCase.language}: calls into same-tail nested types (#4188)`, () => {
    const run = useFixture(`nested-call-${testCase.language.replace('#', 'sharp').toLowerCase()}`, {
      [testCase.file]: testCase.content,
    });

    it('emits no edge to a missing node', () => {
      expect(findDanglingEdges(run())).toEqual([]);
    });

    it(`never resolves ${testCase.caller}() to the other nested type's ${testCase.member}`, () => {
      const targets = getRelationships(run(), 'CALLS')
        .filter((call) => call.source === testCase.caller && call.target === testCase.member)
        .map((call) => call.rel.targetId);
      expect(targets).toHaveLength(testCase.resolves ? 1 : 0);
      for (const target of targets) {
        expect(target).toContain(`:${testCase.expectedOwner}.${testCase.member}`);
      }
    });
  });
}
