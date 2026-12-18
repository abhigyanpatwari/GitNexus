import {
  createCallableFixtures,
  callsFrom,
} from '../../../../../test/helpers/callable-value-flow.js';
import { registerCallableCases } from '../../../support/callable-value-flow.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { describe, expect, it, runPipelineFromRepo } from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
const PROVIDER_FLOW_CASES = [
  {
    language: SupportedLanguages.Kotlin,
    extension: 'kt',
    caller: 'invoke',
    target: 'target',
    source: `
fun target() {}
fun invoke(callback: () -> Unit) { callback() }
fun main() {
  val first = ::target
  val second = first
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
      language: 'Kotlin',
      extension: 'kt',
      caller: 'invoke',
      source: `
fun target() {}
fun other() {}
fun invoke(callback: () -> Unit) { callback() }
fun entry(enabled: Boolean) {
    var chosen = ::other
    if (enabled) {
        chosen = ::target
    }
    invoke(chosen)
}
`,
    },
  ])(
    'keeps function-scoped callable assignments visible outside nested $language blocks',
    async ({ extension, source, caller }) => {
      const result = await runSource(extension, source);
      expect(callsFrom(result, caller)).toContainEqual({
        target: 'target',
        reason: 'callable-value-flow',
      });
    },
    60_000,
  );

  it('keeps same-name Kotlin and Dart closures separate on warm replay (#2693)', async () => {
    await assertCachedCalls(
      {
        'app.dart': 'var handler = (int x) => x;\n\nint caller() {\n  return handler(1);\n}\n',
        'App.kt':
          'val handler = { x: Int -> x }\n\nfun caller(): Int {\n    return handler(1)\n}\n',
      },
      [
        'Function:App.kt:caller#0 -> Function:App.kt:handler',
        'Function:app.dart:caller -> Function:app.dart:handler',
      ],
    );
  }, 120_000);
});
