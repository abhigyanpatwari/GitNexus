import {
  describe,
  expect,
  it,
  findDanglingEdges,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';
const CASES = [
  {
    language: 'C#',
    file: 'C.cs',
    caller: 'M',
    member: 'Foo',
    expectedOwner: 'App.B.Inner',
    resolves: true,
    content:
      'namespace App;\n' +
      'public class A { public class Inner { public int Foo() { return 1; } } }\n' +
      'public class B { public class Inner { public int Foo() { return 2; } } }\n' +
      'public class Use { public int M() { return new B.Inner().Foo(); } }\n',
  },
] as const;

for (const testCase of CASES) {
  const describeCase = describe;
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
