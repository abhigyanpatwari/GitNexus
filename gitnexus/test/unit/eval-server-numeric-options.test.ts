import { describe, expect, it } from 'vitest';
import { parseEvalServerNumericOptions } from '../../src/cli/eval-server.js';

describe('parseEvalServerNumericOptions', () => {
  it('uses defaults when options are omitted', () => {
    expect(parseEvalServerNumericOptions()).toEqual({ port: 4848, idleTimeoutSec: 0 });
  });

  it.each([
    ['4848', 4848],
    ['65535', 65535],
  ])('accepts port %s', (port, expected) => {
    expect(parseEvalServerNumericOptions({ port }).port).toBe(expected);
  });

  it.each([
    ['0', 0],
    ['30', 30],
  ])('accepts idle timeout %s seconds', (idleTimeout, expected) => {
    expect(parseEvalServerNumericOptions({ idleTimeout }).idleTimeoutSec).toBe(expected);
  });

  it.each([
    ['abc', '--port must be a positive integer'],
    ['48a', '--port must be a positive integer'],
    ['0', '--port must be a positive integer'],
    ['70000', 'Invalid --port value: "70000". Must be an integer between 1 and 65535.'],
    ['-1', '--port must be a positive integer'],
  ])('rejects port %s', (port, message) => {
    expect(() => parseEvalServerNumericOptions({ port })).toThrow(message);
  });

  it.each([
    ['abc', '--idle-timeout must be an integer >= 0'],
    ['5m', '--idle-timeout must be an integer >= 0'],
    ['-1', '--idle-timeout must be an integer >= 0'],
    ['1.5', '--idle-timeout must be an integer >= 0'],
  ])('rejects idle timeout %s', (idleTimeout, message) => {
    expect(() => parseEvalServerNumericOptions({ idleTimeout })).toThrow(message);
  });
});
