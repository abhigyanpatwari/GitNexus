import {
  createCallableFixtures,
  callableCallSiteLines,
} from '../../../../../test/helpers/callable-value-flow.js';
import { registerCallableCases } from '../../../support/callable-value-flow.js';
import { afterAll } from '../../../support/fixtures.js';
import {
  describe,
  expect,
  it,
  mock,
  getRelationships,
  runPipelineFromRepo,
} from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
import * as definitionIds from '../../../../../dist/core/ingestion/scope-resolution/utils/definition-id.js';
const PROVIDER_FLOW_CASES = [
  {
    language: SupportedLanguages.Go,
    extension: 'go',
    caller: 'invoke',
    target: 'target',
    source: `
package main
func target() {}
func invoke(callback func()) { callback() }
func main() {
  first := target
  second := first
  invoke(second)
}
`,
  },
] as const;
const positions = mock.fn(definitionIds.definitionIdPosition);
const ids = mock.module(
  new URL(
    '../../../../../dist/core/ingestion/scope-resolution/utils/definition-id.js',
    import.meta.url,
  ),
  {
    namedExports: { ...definitionIds, definitionIdPosition: positions },
  },
);
afterAll(() => ids.restore());

const { runSource } = createCallableFixtures(runPipelineFromRepo);

describe('callable value flow', () => {
  registerCallableCases(PROVIDER_FLOW_CASES);
  it('indexes Go method formals by position when receivers share a method name', async () => {
    const applyDeclarations = Array.from(
      { length: 64 },
      (_, index) => `func (Receiver${index}) Apply(callback func()) { callback() }`,
    );
    const sourceLines = [
      'package main',
      ...applyDeclarations.flatMap((declaration, index) => [
        `type Receiver${index} struct{}`,
        declaration,
        `func target${index}() {}`,
        `func run${index}() { var receiver Receiver${index}; receiver.Apply(target${index}) }`,
      ]),
    ];
    positions.mock.resetCalls();
    const result = await runSource('go', sourceLines.join('\n'));
    const edges = getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === 'Apply' && edge.rel.reason === 'callable-value-flow')
      .map((edge) => {
        // Go method nodes store zero-based source rows.
        const startRow = result.graph.getNode(edge.rel.sourceId)?.properties.startLine;
        const declaration = startRow === undefined ? undefined : sourceLines[startRow];
        return `${declaration} -> ${edge.target}`;
      })
      .sort();
    expect(edges).toEqual(
      applyDeclarations.map((declaration, index) => `${declaration} -> target${index}`).sort(),
    );

    expect(positions.mock.callCount()).toBeGreaterThan(0);
    const ownerPositionLookups = positions.mock.calls.filter(({ arguments: [id] }) =>
      id?.endsWith(':Apply'),
    );
    // The lookup is shared by several resolver stages. Allow a constant number of
    // lookups per method while catching a full scan of the name bucket per formal.
    expect(ownerPositionLookups.length).toBeLessThanOrEqual(applyDeclarations.length * 16);
  });

  it('pairs Go multi-value := positionally instead of cross-wiring (#2522 review)', async () => {
    const result = await runSource(
      'go',
      `package main

func targetFunc() {}
func otherFunc() {}

func entry() {
	a, b := targetFunc, otherFunc
	a()
	b()
}
`,
    );

    expect(callableCallSiteLines(result, 'entry', 'targetFunc')).toEqual([8]);
    expect(callableCallSiteLines(result, 'entry', 'otherFunc')).toEqual([9]);
  }, 60_000);
});
