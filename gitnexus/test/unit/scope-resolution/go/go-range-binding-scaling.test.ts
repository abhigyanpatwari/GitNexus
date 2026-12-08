import { describe, expect, it, vi } from 'vitest';
import { collectGoLocalNameClaims } from '../../../../src/core/ingestion/languages/go/local-name-claims.js';
import { getGoParser } from '../../../../src/core/ingestion/languages/go/query.js';

describe('Go local and range scope lookup work', () => {
  it.each([64, 128])(
    'collects %i local claims in declaration order with bounded comparisons',
    (n) => {
      const names = Array.from({ length: n }, (_, i) => `v${i}`);
      const source = `package p\nfunc f() {\n${names.map((name) => `${name} := 0; _ = ${name}`).join('\n')}\n}`;
      const root = getGoParser().parse(source).rootNode;
      let comparisons = 0;
      const original = Array.prototype.some;
      const spy = vi.spyOn(Array.prototype, 'some').mockImplementation(function (test, that) {
        return original.call(this, (value, index, list) => {
          if (value?.kind === 'binding' && value.purpose === 'value') comparisons++;
          return test.call(that, value, index, list);
        });
      });
      let claims;
      try {
        claims = [...collectGoLocalNameClaims(root).values()].flat();
      } finally {
        spy.mockRestore();
      }
      expect(claims.map((claim) => claim.name)).toEqual(names);
      expect(comparisons).toBeLessThanOrEqual(n * 4);
    },
  );
});
