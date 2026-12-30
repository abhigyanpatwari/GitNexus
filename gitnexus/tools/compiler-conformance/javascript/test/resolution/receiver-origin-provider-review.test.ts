import { expect, getResolutionOutcomes, it, useFixture } from '../../../support/fixtures.js';

const result = useFixture('origin-provider-review', {
  'main.js':
    "import runtime from 'process';\nexport const CURRENT = runtime.env.RUNTIME_TEST_KEY;\n",
});

it('Node process import in JavaScript uses provider evidence without overriding program claims', () => {
  const drops = getResolutionOutcomes(result()).filter(
    (o) =>
      o.kind === 'suppressed' &&
      o.reason === 'receiver-unresolved' &&
      o.name === 'RUNTIME_TEST_KEY',
  );
  expect(drops.length).toBeGreaterThan(0);
  expect(drops.every((o) => o.kind === 'suppressed' && o.receiverOrigin === 'external')).toBe(true);
});
