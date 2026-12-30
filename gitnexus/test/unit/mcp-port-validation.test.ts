import { describe, expect, it } from 'vitest';
import { parseMcpHttpPort } from '../../src/cli/mcp.js';

describe('parseMcpHttpPort', () => {
  it.each(['abc', '', '   ', '0', '-1', '1.5', '80.0', '80a', '0x1F90', '1e3', '65536'])(
    'rejects %j',
    (raw) => {
      expect(parseMcpHttpPort(raw)).toBeUndefined();
    },
  );

  it.each([
    ['1', 1],
    ['8080', 8080],
    [' 8080 ', 8080],
    ['65535', 65535],
  ])('accepts %j as %i', (raw, expected) => {
    expect(parseMcpHttpPort(raw)).toBe(expected);
  });

  it('defaults to 3000', () => {
    expect(parseMcpHttpPort(undefined)).toBe(3000);
  });
});
