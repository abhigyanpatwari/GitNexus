/**
 * The `symbols-for-ranges` CLI command (#1901): it reads the request from
 * `--input` (a file or `-`), hands it to the backend unchanged, prints JSON,
 * and turns a request it cannot read into an `error` payload with exit 1.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';

const { callToolMock, writeSyncMock } = vi.hoisted(() => ({
  callToolMock: vi.fn(),
  writeSyncMock: vi.fn((_fd: number, bytes: Buffer, offset = 0) => bytes.length - offset),
}));

vi.mock('../../src/mcp/local/local-backend.js', () => ({
  LocalBackend: class {
    init = vi.fn().mockResolvedValue(true);
    callTool = callToolMock;
  },
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  writeSync: writeSyncMock,
}));

// Removed after the file finishes, so no ranges.json survives the run.
const tempDirs = createTempDirPool('gnx-s4r-cli-');

const printed = () => JSON.parse(String(writeSyncMock.mock.calls[0][1]));

describe('symbolsForRangesCommand', () => {
  beforeEach(() => {
    vi.resetModules();
    callToolMock.mockReset();
    writeSyncMock.mockClear();
    process.exitCode = undefined;
  });
  afterEach(() => {
    process.exitCode = undefined;
  });

  it('passes the parsed request and the side to the backend and prints its result', async () => {
    const dir = tempDirs.dir();
    const input = path.join(dir, 'ranges.json');
    const request = { ranges: [{ filePath: 'a.ts', startLine: 1, endLine: 2 }] };
    writeFileSync(input, JSON.stringify(request));
    callToolMock.mockResolvedValue({ schemaVersion: 1, symbols: [] });
    const { symbolsForRangesCommand } = await import('../../src/cli/tool.js');

    await symbolsForRangesCommand({ input, side: 'old', repo: 'r' });

    expect(callToolMock).toHaveBeenCalledWith('symbols_for_ranges', {
      ranges: request,
      side: 'old',
      repo: 'r',
      branch: undefined,
    });
    expect(printed()).toEqual({ schemaVersion: 1, symbols: [] });
    expect(process.exitCode).toBeUndefined();
  });

  it('fails with an error payload when the input is not JSON', async () => {
    const dir = tempDirs.dir();
    const input = path.join(dir, 'ranges.json');
    writeFileSync(input, '{ not json');
    const { symbolsForRangesCommand } = await import('../../src/cli/tool.js');

    await symbolsForRangesCommand({ input, side: 'new' });

    expect(callToolMock).not.toHaveBeenCalled();
    expect(printed().error).toMatch(/Could not read --input/);
    expect(process.exitCode).toBe(1);
  });

  it('fails when the input file does not exist', async () => {
    const { symbolsForRangesCommand } = await import('../../src/cli/tool.js');

    await symbolsForRangesCommand({ input: '/nonexistent/ranges.json', side: 'new' });

    expect(printed().error).toMatch(/Could not read --input/);
    expect(process.exitCode).toBe(1);
  });

  it('exits non-zero on a partial result', async () => {
    const dir = tempDirs.dir();
    const input = path.join(dir, 'ranges.json');
    writeFileSync(input, '{"ranges":[]}');
    callToolMock.mockResolvedValue({ schemaVersion: 1, symbols: [], partial: true });
    const { symbolsForRangesCommand } = await import('../../src/cli/tool.js');

    await symbolsForRangesCommand({ input, side: 'new' });

    expect(process.exitCode).toBe(1);
  });
});
