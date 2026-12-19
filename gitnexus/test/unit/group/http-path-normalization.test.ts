import { describe, expect, it } from 'vitest';
import { normalizeHttpPath } from '../../../src/core/group/extractors/http-route-extractor.js';

describe('normalizeHttpPath', () => {
  it('preserves path normalization for roots, queries, parameters and trailing slashes', () => {
    expect(normalizeHttpPath(' /// ')).toBe('/');
    expect(normalizeHttpPath(' /API/:id/{name}/[slug]///?x=1 ')).toBe(
      '/api/{param}/{param}/{param}',
    );
    expect(normalizeHttpPath('/API//Users///')).toBe('/api//users');
    expect(normalizeHttpPath(`/API/${'/'.repeat(100_000)}?q=1`)).toBe('/api');
    expect(normalizeHttpPath('')).toBe('/');
  });

  it('preserves a long interior slash run while trimming the trailing run', () => {
    const expected = `/api/${'/'.repeat(200_000)}x`;
    const input = expected + '/'.repeat(100_000);
    const start = performance.now();
    expect(normalizeHttpPath(input)).toBe(expected);
    // The old end-anchored regex retried at every slash before the x.
    // Leave ample room for a loaded CI host.
    expect(performance.now() - start).toBeLessThan(3_000);
  }, 30_000);
});
