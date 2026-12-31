import {
  it,
  expect,
  writeFixtureRepo,
  runPipelineFromRepo,
  getResolutionOutcomes,
} from '../../../support/fixtures.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const cases = [
  [
    'Node process import in TypeScript',
    'main.ts',
    "import process from 'node:process';\nexport const CURRENT = process.env.RUNTIME_TEST_KEY;\n",
    'RUNTIME_TEST_KEY',
    true,
  ],
  [
    'unknown import named process',
    'main.ts',
    "import process from 'not-node-runtime';\nexport const CURRENT = process.env.RUNTIME_TEST_KEY;\n",
    'RUNTIME_TEST_KEY',
    false,
  ],
] as const;
it.each(cases)(
  '%s uses provider evidence without overriding program claims',
  async (_label, file, source, member, external) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-provider-review-'));
    try {
      writeFixtureRepo(root, { [file]: source });
      const result = await runPipelineFromRepo(root, () => {});
      const drops = getResolutionOutcomes(result).filter(
        (o) => o.kind === 'suppressed' && o.reason === 'receiver-unresolved' && o.name === member,
      );
      expect(drops.length).toBeGreaterThan(0);
      if (external)
        expect(drops.every((o) => o.kind === 'suppressed' && o.receiverOrigin === 'external')).toBe(
          true,
        );
      else
        expect(drops.some((o) => o.kind === 'suppressed' && o.receiverOrigin === 'external')).toBe(
          false,
        );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  180000,
);
