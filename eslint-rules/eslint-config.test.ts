import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('the repo flat config', () => {
  const eslint = new ESLint({ cwd: repoRoot });

  it('checks the active checkout and skips nested worktrees', async () => {
    const file = 'gitnexus/src/core/example.ts';
    assert.equal(await eslint.isPathIgnored(file), false);
    assert.equal(await eslint.isPathIgnored(`.worktrees/other/${file}`), true);
  });

  it('enables both import checks for every supported source extension', async () => {
    for (const ext of ['ts', 'tsx', 'mts', 'cts', 'd.ts', 'd.mts', 'd.cts']) {
      const file = `gitnexus/src/core/file.${ext}`;
      const config = await eslint.calculateConfigForFile(file);
      assert.equal(config?.rules['gitnexus/import-layer-boundary']?.[0], 2, file);
      assert.equal(config?.rules['gitnexus/no-static-import-cycle']?.[0], 2, file);
    }
    assert.equal(await eslint.isPathIgnored('gitnexus/src/coverage/example.ts'), true);
  });

  it('runs the import boundary rules on source declaration files', async () => {
    const [result] = await eslint.lintText(
      "export type { StartMessage } from '../server/analyze-worker-protocol.js';\n",
      { filePath: path.join(repoRoot, 'gitnexus/src/core/only.d.ts') },
    );
    assert.deepEqual(
      result.messages.map((m) => m.ruleId),
      ['gitnexus/import-layer-boundary'],
    );
  });
});
