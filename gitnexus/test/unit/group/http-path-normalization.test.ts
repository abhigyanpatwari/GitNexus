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

  it('handles long interior slash runs within a generous time budget', () => {
    const input = `/api/${'/'.repeat(200_000)}x`;
    const start = performance.now();
    expect(normalizeHttpPath(input)).toBe(input);
    // A quadratic trailing-slash scan takes seconds for this input; linear
    // normalization takes milliseconds. Leave ample room for a loaded CI host.
    expect(performance.now() - start).toBeLessThan(3_000);
  }, 30_000);
});
