import { createCallableFixtures } from '../../../../../test/helpers/callable-value-flow.js';
import { registerCallableCases } from '../../../support/callable-value-flow.js';
import {
  describe,
  expect,
  it,
  getRelationships,
  runPipelineFromRepo,
} from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
const PROVIDER_FLOW_CASES = [
  {
    language: SupportedLanguages.Rust,
    extension: 'rs',
    caller: 'invoke',
    target: 'target',
    source: `
fn target() {}
fn invoke(callback: fn()) { callback(); }
fn main() {
  let first = target;
  let second = first;
  invoke(second);
}
`,
  },
] as const;

const { runSource } = createCallableFixtures(runPipelineFromRepo);

describe('callable value flow', () => {
  registerCallableCases(PROVIDER_FLOW_CASES);
  it('does not resolve a Rust unit enum variant seeded as a callable value (#2522 review)', async () => {
    const result = await runSource(
      'rs',
      `
enum Shape {
    Square,
}

fn dispatch(cb: fn()) {
    cb();
}

fn entry() {
    let x = Shape::Square;
    let _ = x;
}

fn main() {
    entry();
    dispatch(main);
}
`,
    );

    // Shape::Square is a value, not a callable — the qualified-name guard
    // must keep the over-captured seed edge-free.
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) => edge.rel.reason === 'callable-value-flow' && edge.target === 'Square',
      ),
    ).toEqual([]);
  }, 60_000);
});
