import { describe, expect, it } from 'vitest';
import { findDanglingEdges, getRelationships, useFixture } from './helpers.js';

const CASES = [
  {
    language: 'Python',
    file: 'forms.py',
    caller: 'use',
    member: 'clean',
    expectedOwner: 'PostForm.Meta',
    resolves: false,
    content:
      'class UserForm:\n    class Meta:\n        def clean(self):\n            return 1\n\n' +
      'class PostForm:\n    class Meta:\n        def clean(self):\n            return 2\n\n' +
      'def use():\n    return PostForm.Meta().clean()\n',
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
