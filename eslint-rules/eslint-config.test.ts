import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('the repo flat config', () => {
  it('runs the import boundary rules on source declaration files', async () => {
    const [result] = await new ESLint({ cwd: repoRoot }).lintText(
      "export type { StartMessage } from '../server/analyze-worker-protocol.js';\n",
      { filePath: path.join(repoRoot, 'gitnexus/src/core/only.d.ts') },
    );
    assert.deepEqual(
      result.messages.map((m) => m.ruleId),
      ['gitnexus/import-layer-boundary'],
    );
  });
});
