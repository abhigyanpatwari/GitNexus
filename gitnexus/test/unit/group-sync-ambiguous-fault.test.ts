import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { createFaultScope } from '../../src/core/fault-class.js';
import { GroupService, type GroupToolPort } from '../../src/core/group/service.js';
import { syncGroup } from '../../src/core/group/sync.js';
import {
  RegistryAmbiguousTargetError,
  type RegistryEntry,
} from '../../src/storage/repo-manager.js';

vi.mock('../../src/core/group/sync.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/group/sync.js')>()),
  syncGroup: vi.fn(),
}));

const FIXTURE_GROUP_YAML = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/group/group.yaml',
);

afterEach(() => vi.unstubAllEnvs());

// Two registry entries named like a group member make the sync ambiguous. The caller
// fixes that (`gitnexus analyze --name`), as it fixes the same ambiguity on `context`.
it('group_sync with two registry entries of one name is a client fault', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-group-ambiguous-'));
  try {
    const groupDir = path.join(home, 'groups', 'test-group');
    await fs.mkdir(groupDir, { recursive: true });
    await fs.copyFile(FIXTURE_GROUP_YAML, path.join(groupDir, 'group.yaml'));
    vi.stubEnv('GITNEXUS_HOME', home);
    const entry = (repoPath: string) => ({ name: 'test-backend', path: repoPath }) as RegistryEntry;
    vi.mocked(syncGroup).mockRejectedValueOnce(
      new RegistryAmbiguousTargetError('test-backend', [entry('/a/backend'), entry('/b/backend')]),
    );
    const svc = new GroupService({} as GroupToolPort);
    const scope = createFaultScope();
    const result = await scope.run(() => svc.groupSync({ name: 'test-group' }));
    expect(result).toMatchObject({ error: expect.stringMatching(/Multiple registered repos/) });
    expect(scope.fault()).toBe('client');
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
