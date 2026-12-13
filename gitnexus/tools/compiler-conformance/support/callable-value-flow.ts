import { it, expect } from './fixtures.js';
import { createCallableFixtures, callsFrom } from '../../../test/helpers/callable-value-flow.js';
import { runPipelineFromRepo } from './fixtures.js';

const { runSource } = createCallableFixtures(runPipelineFromRepo);

export function registerCallableCases(
  PROVIDER_FLOW_CASES: readonly {
    language: string;
    extension: string;
    source: string;
    caller: string;
    target: string;
  }[],
) {
  it.each(PROVIDER_FLOW_CASES)(
    'resolves assign → copy → argument → invoke for $language',
    async ({ extension, source, caller, target }) => {
      const result = await runSource(extension, source);
      expect(callsFrom(result, caller)).toContainEqual({
        target,
        reason: 'callable-value-flow',
      });
    },
    90_000,
  );
}
