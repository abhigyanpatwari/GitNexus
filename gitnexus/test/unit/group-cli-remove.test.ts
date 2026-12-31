import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerGroupCommands } from '../../src/cli/group.js';
import { loadGroupConfig } from '../../src/core/group/config-parser.js';

const manifest = `version: 1
name: team
repos:
  web: frontend
  services/api: backend
  services/api-v2: next
  services/events: events
links:
  - from: web
    to: services/api
    type: http
    contract: GET /items
    role: consumer
socketio_servers:
  services/events/src/main.ts: https://example.org
`;

describe('group remove', () => {
  let home: string;
  let groupDir: string;
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-group-remove-'));
    vi.stubEnv('GITNEXUS_HOME', home);
    groupDir = path.join(home, 'groups', 'team');
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(path.join(groupDir, 'group.yaml'), manifest);
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function remove(member: string) {
    const program = new Command().exitOverride();
    registerGroupCommands(program);
    await program.parseAsync(['group', 'remove', 'team', member], { from: 'user' });
  }

  it('removes an unreferenced member and preserves links and server mappings', async () => {
    const before = await loadGroupConfig(groupDir);
    await remove('services/api-v2');

    expect(process.exitCode).toBeUndefined();
    expect(await loadGroupConfig(groupDir)).toEqual({
      ...before,
      repos: { web: 'frontend', 'services/api': 'backend', 'services/events': 'events' },
    });
  });
});
