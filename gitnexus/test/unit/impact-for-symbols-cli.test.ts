/**
 * The `impact-for-symbols` CLI command (#1901). Covers reading the request from
 * a file and from stdin (`--input -`), handing only the known fields to the
 * backend (a request cannot override `--repo`), printing JSON, and exit code 1
 * for a missing, unreadable or invalid-JSON input (without echoing the parse
 * message), a partial result, and a backend input error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';

const { callToolMock, writeSyncMock, stdin } = vi.hoisted(() => ({
  stdin: { text: '' },
  callToolMock: vi.fn(),
  writeSyncMock: vi.fn((_fd: number, bytes: Buffer, offset = 0) => bytes.length - offset),
}));

vi.mock('../../src/mcp/local/local-backend.js', () => ({
  LocalBackend: class {
    init = vi.fn().mockResolvedValue(true);
    callTool = callToolMock;
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    // Fd 0 is stdin: serve it from the test instead of the real terminal.
    readFileSync: ((file: unknown, ...rest: unknown[]) =>
      file === 0
        ? stdin.text
        : (actual.readFileSync as (...args: unknown[]) => unknown)(
            file,
            ...rest,
          )) as typeof actual.readFileSync,
    writeSync: writeSyncMock,
  };
});

// Removed after the file finishes, so no request.json survives the run.
const tempDirs = createTempDirPool('gnx-ifs-cli-');

const printed = () => JSON.parse(String(writeSyncMock.mock.calls[0][1]));

describe('impactForSymbolsCommand', () => {
  beforeEach(() => {
    vi.resetModules();
    callToolMock.mockReset();
    writeSyncMock.mockClear();
    process.exitCode = undefined;
  });
  afterEach(() => {
    process.exitCode = undefined;
  });

  it('passes the request fields to the backend and prints its result', async () => {
    const input = path.join(tempDirs.dir(), 'request.json');
    writeFileSync(input, JSON.stringify({ symbolIds: ['a'], expectedCommit: 'abc1234' }));
    callToolMock.mockResolvedValue({ schemaVersion: 1, processes: [] });
    const { impactForSymbolsCommand } = await import('../../src/cli/tool.js');

    await impactForSymbolsCommand({ input, repo: 'r' });

    expect(callToolMock).toHaveBeenCalledWith('impact_for_symbols', {
      symbolIds: ['a'],
      mode: undefined,
      expectedCommit: 'abc1234',
      repo: 'r',
      branch: undefined,
    });
    expect(printed()).toEqual({ schemaVersion: 1, processes: [] });
    expect(process.exitCode).toBeUndefined();
  });

  it('reads the request from stdin when --input is -', async () => {
    stdin.text = JSON.stringify({ symbolIds: ['from-stdin'] });
    callToolMock.mockResolvedValue({ schemaVersion: 1, processes: [] });
    const { impactForSymbolsCommand } = await import('../../src/cli/tool.js');

    await impactForSymbolsCommand({ input: '-' });

    expect(callToolMock.mock.calls[0][1].symbolIds).toEqual(['from-stdin']);
  });

  it('does not echo the JSON parse message, which can quote the input', async () => {
    const input = path.join(tempDirs.dir(), 'request.json');
    writeFileSync(input, '{"secret": nope');
    const { impactForSymbolsCommand } = await import('../../src/cli/tool.js');

    await impactForSymbolsCommand({ input });

    expect(printed().error).toBe('Could not read --input: it is not valid JSON.');
    expect(JSON.stringify(printed())).not.toContain('secret');
  });

  it('does not let the request override --repo', async () => {
    const input = path.join(tempDirs.dir(), 'request.json');
    writeFileSync(input, JSON.stringify({ symbolIds: ['a'], repo: 'evil' }));
    callToolMock.mockResolvedValue({ schemaVersion: 1, processes: [] });
    const { impactForSymbolsCommand } = await import('../../src/cli/tool.js');

    await impactForSymbolsCommand({ input, repo: 'mine' });

    expect(callToolMock.mock.calls[0][1].repo).toBe('mine');
  });

  it('fails with an error payload when the input is not JSON', async () => {
    const input = path.join(tempDirs.dir(), 'request.json');
    writeFileSync(input, '{ not json');
    const { impactForSymbolsCommand } = await import('../../src/cli/tool.js');

    await impactForSymbolsCommand({ input });

    expect(callToolMock).not.toHaveBeenCalled();
    expect(printed().error).toMatch(/Could not read --input/);
    expect(process.exitCode).toBe(1);
  });

  it('fails when the input is missing or the file does not exist', async () => {
    const { impactForSymbolsCommand } = await import('../../src/cli/tool.js');

    await impactForSymbolsCommand({});
    expect(printed().error).toMatch(/--input/);
    writeSyncMock.mockClear();
    await impactForSymbolsCommand({ input: '/nonexistent/request.json' });
    expect(printed().error).toMatch(/Could not read --input/);
    expect(process.exitCode).toBe(1);
  });

  it('exits non-zero on a partial result and on a backend input error', async () => {
    const input = path.join(tempDirs.dir(), 'request.json');
    writeFileSync(input, '{"symbolIds":["a"]}');
    const { impactForSymbolsCommand } = await import('../../src/cli/tool.js');

    callToolMock.mockResolvedValue({ schemaVersion: 1, processes: [], partial: true });
    await impactForSymbolsCommand({ input });
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    callToolMock.mockResolvedValue({ error: { code: 'unsupported-mode', message: 'x' } });
    await impactForSymbolsCommand({ input });
    expect(process.exitCode).toBe(1);
  });
});
