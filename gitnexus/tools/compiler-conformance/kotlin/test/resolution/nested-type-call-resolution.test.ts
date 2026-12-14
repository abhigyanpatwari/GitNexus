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
    language: 'Kotlin',
    file: 'K.kt',
    caller: 'use',
    member: 'foo',
    expectedOwner: 'app.B.Inner',
    content:
      'package app\n' +
      'class A { class Inner { fun foo(): Int = 1 } }\n' +
      'class B { class Inner { fun foo(): Int = 2 } }\n' +
      'fun use(): Int = B.Inner().foo()\n' +
      'class Result { fun foo(): Int = 3 }\n' +
      'class Provider { fun Inner(): Result = Result() }\n' +
      'fun shadow(B: Provider) = B.Inner().foo()\n',
  },
] as const;

for (const testCase of CASES) {
  describe(`${testCase.language}: calls into same-tail nested types (#4188)`, () => {
    const run = useFixture(`nested-call-${testCase.language.replace('#', 'sharp').toLowerCase()}`, {
      [testCase.file]: testCase.content,
    });

    it('emits no edge to a missing node', () => {
      expect(findDanglingEdges(run())).toEqual([]);
    });

    it('respects a parameter shadowing the outer class', () => {
      const targets = getRelationships(run(), 'CALLS')
        .filter((call) => call.source === 'shadow' && call.target === testCase.member)
        .map((call) => call.rel.targetId);
      expect(targets).toEqual(['Method:K.kt:Result.foo#0']);
    });

    it(`never resolves ${testCase.caller}() to the other nested type's ${testCase.member}`, () => {
      const targets = getRelationships(run(), 'CALLS')
        .filter((call) => call.source === testCase.caller && call.target === testCase.member)
        .map((call) => call.rel.targetId);
      expect(targets).toHaveLength(1);
      for (const target of targets) {
        expect(target).toContain(`:${testCase.expectedOwner}.${testCase.member}`);
      }
    });
  });
}
