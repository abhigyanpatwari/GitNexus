import {
  createCallableFixtures,
  callsFrom,
} from '../../../../../test/helpers/callable-value-flow.js';
import { registerCallableCases } from '../../../support/callable-value-flow.js';
import { describe, expect, it, runPipelineFromRepo } from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
const PROVIDER_FLOW_CASES = [
  {
    language: SupportedLanguages.CSharp,
    extension: 'cs',
    caller: 'Invoke',
    target: 'Target',
    source: `
using System;
class Demo {
  static void Target() {}
  static void Invoke(Action callback) { callback(); }
  static void Main() {
    Action first = Target;
    Action second = first;
    Invoke(second);
  }
}
`,
  },
] as const;

const { runSource } = createCallableFixtures(runPipelineFromRepo);

describe('callable value flow', () => {
  registerCallableCases(PROVIDER_FLOW_CASES);
  it.each([
    {
      language: 'C#',
      extension: 'cs',
      caller: 'entry',
      source: `
class Demo {
    static void target() {}
    static void entry(bool enabled) {
        System.Action callback = () => {};
        if (enabled) {
            callback = target;
        }
        callback();
    }
}
`,
    },
  ])(
    'keeps function-scoped callable assignments visible outside nested $language blocks',
    async ({ extension, source, caller = 'entry' }) => {
      const result = await runSource(extension, source);
      expect(callsFrom(result, caller)).toContainEqual({
        target: 'target',
        reason: 'callable-value-flow',
      });
    },
    60_000,
  );
});
