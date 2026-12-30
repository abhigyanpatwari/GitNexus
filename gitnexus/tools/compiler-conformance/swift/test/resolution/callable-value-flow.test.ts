import {
  createCallableFixtures,
  callsFrom,
} from '../../../../../test/helpers/callable-value-flow.js';
import { registerCallableCases } from '../../../support/callable-value-flow.js';
import { describe, expect, it, runPipelineFromRepo } from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
const PROVIDER_FLOW_CASES = [
  {
    language: SupportedLanguages.Swift,
    extension: 'swift',
    caller: 'invoke',
    target: 'target',
    source: `
func target() {}
func invoke(_ callback: () -> Void) { callback() }
func main() {
  let first = target
  let second = first
  invoke(second)
}
`,
  },
] as const;

const { runSource } = createCallableFixtures(runPipelineFromRepo);

describe('callable value flow', () => {
  registerCallableCases(PROVIDER_FLOW_CASES);
  it.each([
    {
      language: 'Swift',
      extension: 'swift',
      caller: 'invoke',
      source: `
func target() {}
func other() {}
func invoke(_ callback: () -> Void) { callback() }
func entry(enabled: Bool) {
    var chosen = other
    if enabled {
        chosen = target
    }
    invoke(chosen)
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
