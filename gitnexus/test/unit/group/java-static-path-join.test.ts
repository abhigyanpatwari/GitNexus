import { describe, expect, it } from 'vitest';
import { joinWebClientBaseAndPath } from '../../../src/core/group/extractors/http-patterns/java-static-path.js';

describe('joinWebClientBaseAndPath', () => {
  it.each([
    [null, '/x', '/x'],
    ['https://h/v1', '/x', 'https://h/v1/x'],
    ['https://h/v1', '3/api', 'https://h/v13/api'],
    ['https://h/v1/', '3/api', 'https://h/v1/3/api'],
    ['https://h', '3/api', 'https://h/3/api'],
    ['https://h/v1///', '///x', 'https://h/v1/x'],
    ['https://h/v1/', '', 'https://h/v1/'],
    ['https://h/v1', 'https://other/abs', 'https://other/abs'],
    ['///', 'x', '/x'],
  ])('joins %j and %j as %j', (base, sub, expected) => {
    expect(joinWebClientBaseAndPath(base, sub)).toBe(expected);
  });

  it('trims a long run of slashes followed by a character in linear time', () => {
    // A source file controls the base URL literal. The old `/\/+$/` took about
    // 6 s for this input; the bound is far above the linear cost.
    const base = `https://h${'/'.repeat(100_000)}x`;
    const started = performance.now();
    joinWebClientBaseAndPath(base, '/p');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
