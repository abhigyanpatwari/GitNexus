import { describe, expect, it, vi } from 'vitest';
import { finalizeScopeModel } from '../../../../src/core/ingestion/finalize-orchestrator.js';
import { collectGoLocalNameClaims } from '../../../../src/core/ingestion/languages/go/local-name-claims.js';
import { getGoParser } from '../../../../src/core/ingestion/languages/go/query.js';
import { populateGoRangeBindings } from '../../../../src/core/ingestion/languages/go/range-binding.js';
import { goScopeResolver } from '../../../../src/core/ingestion/languages/go/scope-resolver.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';

describe('Go local and range scope lookup work', () => {
  it.each([64, 128])(
    'collects %i local claims in declaration order with bounded comparisons',
    (n) => {
      const names = Array.from({ length: n }, (_, i) => `v${i}`);
      const assignments = names.map((name) => `${name} := 0; _ = ${name}`).join('\n');
      const source = `package p\nfunc f() {\n${assignments}\n}`;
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

  it.each([32, 64])('binds %i key-only map loops without walking every scope per header', (n) => {
    const functions = Array.from(
      { length: n },
      (_, i) => `func f${i}(xs map[int]int) { for k, _ := range xs { _ = k } }`,
    );
    const source = [`package p`, ...functions].join('\n');
    const tree = getGoParser().parse(source);
    const parsed = extractParsedFile(
      goScopeResolver.languageProvider,
      source,
      'main.go',
      undefined,
      tree,
    );
    if (!parsed) throw new Error('Go scope extraction failed');
    let visits = 0;
    const scopes = parsed.scopes.map((scope) => ({
      ...scope,
      get kind() {
        visits++;
        return scope.kind;
      },
    }));
    const file = { ...parsed, scopes };
    const indexes = finalizeScopeModel([file]);
    visits = 0;
    populateGoRangeBindings([file], indexes, {
      fileContents: new Map([['main.go', source]]),
      treeCache: { get: () => tree },
    });
    expect(visits).toBeLessThanOrEqual(n * 32);
    expect(scopes.filter((scope) => scope.typeBindings.get('k')?.rawName === 'int')).toHaveLength(
      n,
    );
  });
});
