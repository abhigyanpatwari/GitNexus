import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerGroupCommands } from '../../src/cli/group.js';
import { loadGroupConfig } from '../../src/core/group/config-parser.js';

const manifest = 'version: 1\nname: team\nrepos:\n  web: frontend # keep this comment\n';

describe('group add', () => {
  let home: string;
  let dir: string;
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-group-add-'));
    vi.stubEnv('GITNEXUS_HOME', home);
    dir = path.join(home, 'groups', 'team');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'group.yaml'), manifest);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function add(member: string, registryName: string) {
    const program = new Command().exitOverride();
    registerGroupCommands(program);
    await program.parseAsync(['group', 'add', 'team', member, registryName], { from: 'user' });
  }

  it('persists a nonblank name without requiring a local registry entry', async () => {
    await add('services/api', 'backend');
    expect(process.exitCode).toBeUndefined();
    expect((await loadGroupConfig(dir)).repos).toEqual({
      web: 'frontend',
      'services/api': 'backend',
    });
  });
});
