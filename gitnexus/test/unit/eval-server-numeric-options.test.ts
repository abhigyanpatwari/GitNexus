import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evalServerCommand, parseEvalServerNumericOptions } from '../../src/cli/eval-server.js';

describe('parseEvalServerNumericOptions', () => {
  it('uses defaults when options are omitted', () => {
    expect(parseEvalServerNumericOptions()).toEqual({ port: 4848, idleTimeoutSec: 0 });
  });

  it.each([
    ['0', 0],
    ['4848', 4848],
    ['65535', 65535],
  ])('accepts port %s', (port, expected) => {
    expect(parseEvalServerNumericOptions({ port }).port).toBe(expected);
  });

  it.each([
    ['0', 0],
    ['30', 30],
    ['2147483', 2147483],
  ])('accepts idle timeout %s seconds', (idleTimeout, expected) => {
    expect(parseEvalServerNumericOptions({ idleTimeout }).idleTimeoutSec).toBe(expected);
  });

  it.each([
    ['abc', '--port must be an integer >= 0'],
    ['48a', '--port must be an integer >= 0'],
    ['70000', 'Invalid --port value: "70000". Must be an integer between 0 and 65535.'],
    ['-1', '--port must be an integer >= 0'],
  ])('rejects port %s', (port, message) => {
    expect(() => parseEvalServerNumericOptions({ port })).toThrow(message);
  });

  it.each([
    ['abc', '--idle-timeout must be an integer >= 0'],
    ['5m', '--idle-timeout must be an integer >= 0'],
    ['-1', '--idle-timeout must be an integer >= 0'],
    ['1.5', '--idle-timeout must be an integer >= 0'],
    // setTimeout clamps delays above 2^31-1 ms to 1 ms, shutting the server down at once.
    ['2147484', '--idle-timeout must be at most 2147483 seconds'],
  ])('rejects idle timeout %s', (idleTimeout, message) => {
    expect(() => parseEvalServerNumericOptions({ idleTimeout })).toThrow(message);
  });
});

describe('evalServerCommand numeric option errors', () => {
  class ExitCalled extends Error {}
  let stderr = '';

  beforeEach(() => {
    stderr = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr += String(chunk);
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null) => {
      throw new ExitCalled(String(code));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [{ port: 'abc' }, '--port must be an integer >= 0'],
    [{ idleTimeout: '5m' }, '--idle-timeout must be an integer >= 0'],
  ])('exits 1 before starting the server for %o', async (options, message) => {
    await expect(evalServerCommand(options)).rejects.toThrow(new ExitCalled('1'));
    expect(stderr).toContain(message);
  });
});
