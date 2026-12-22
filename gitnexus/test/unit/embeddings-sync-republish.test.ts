import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'vitest';
import { republishSharedGraph } from '../../src/cli/embeddings-sync.js';

describe('republishSharedGraph', () => {
  it('returns early when metaDir is not the checkout slot', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-repub-'));
    await expect(
      republishSharedGraph(dir, '/tmp/repo', '/tmp/store', 'a'.repeat(32)),
    ).resolves.toBeUndefined();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('skips publish when current meta does not match generation', async () => {
    const { sharedStoreLayout } = await import('../../src/storage/shared-store.js');
    const storeRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-store-'));
    const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-repo-'));
    const layout = sharedStoreLayout(path.basename(storeRoot), repoPath);
    await fs.mkdir(layout.checkoutSlot, { recursive: true });
    // No meta.json => loadMeta returns null => publish condition false
    await expect(
      republishSharedGraph(layout.checkoutSlot, repoPath, storeRoot, 'a'.repeat(32)),
    ).resolves.toBeUndefined();
    await fs.rm(storeRoot, { recursive: true, force: true });
    await fs.rm(repoPath, { recursive: true, force: true });
  });
});
