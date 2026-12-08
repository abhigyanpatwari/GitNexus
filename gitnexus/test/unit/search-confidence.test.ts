/**
 * Unit tests for #551: Confidence/Calibration Signaling on Search Results.
 */
import { describe, it, expect } from 'vitest';
import {
  classifySearchConfidence,
  formatHybridResults,
  mergeWithRRF,
  prepareSearchQuery,
} from '../../src/core/search/hybrid-search.js';
import type { BM25SearchResult } from '../../src/core/search/bm25-index.js';
import type { SemanticSearchResult } from '../../src/core/embeddings/types.js';

describe('Search confidence calibration (#551)', () => {
  it('tags exact symbol matches as high-confidence exact_symbol and weak BM25 hits as low-confidence bm25_keyword', () => {
    const bm25: BM25SearchResult[] = [{ filePath: 'src/fuzzy.ts', score: 2.5, rank: 1 }];
    const semantic: SemanticSearchResult[] = [
      {
        nodeId: 'Function:src/auth.ts:validateUser',
        name: 'validateUser',
        label: 'Function',
        filePath: 'src/auth.ts',
        distance: 0.35,
        startLine: 10,
        endLine: 25,
      },
    ];

    const results = mergeWithRRF(bm25, semantic, 10, 'validateUser');
    const exactHit = results.find((r) => r.filePath === 'src/auth.ts');
    const weakBm25 = results.find((r) => r.filePath === 'src/fuzzy.ts');

    expect(exactHit?.matchType).toBe('exact_symbol');
    expect(exactHit?.confidence).toBe('high');
    expect(weakBm25?.matchType).toBe('bm25_keyword');
    expect(weakBm25?.confidence).toBe('low');
  });

  it('calibrates semantic-only results by similarity (1 - distance) thresholds (>0.7 high, >0.5 medium, else low)', () => {
    const semantic: SemanticSearchResult[] = [
      {
        nodeId: 'Function:src/high.ts:a',
        name: 'a',
        label: 'Function',
        filePath: 'src/high.ts',
        distance: 0.2,
      },
      {
        nodeId: 'Function:src/med.ts:b',
        name: 'b',
        label: 'Function',
        filePath: 'src/med.ts',
        distance: 0.4,
      },
      {
        nodeId: 'Function:src/low.ts:c',
        name: 'c',
        label: 'Function',
        filePath: 'src/low.ts',
        distance: 0.55,
      },
    ];

    const results = mergeWithRRF([], semantic);

    expect(results[0]).toMatchObject({ matchType: 'semantic_vector', confidence: 'high' });
    expect(results[1]).toMatchObject({ matchType: 'semantic_vector', confidence: 'medium' });
    expect(results[2]).toMatchObject({ matchType: 'semantic_vector', confidence: 'low' });
  });

  it('surfaces [HIGH], [MED], and [LOW] confidence tags in formatHybridResults', () => {
    const out = formatHybridResults([
      {
        filePath: 'src/auth.ts',
        score: 0.032,
        rank: 1,
        sources: ['bm25', 'semantic'],
        nodeId: 'Function:src/auth.ts:validateUser',
        name: 'validateUser',
        label: 'Function',
        matchType: 'exact_symbol',
        confidence: 'high',
      },
      {
        filePath: 'src/session.ts',
        score: 0.016,
        rank: 2,
        sources: ['bm25'],
        matchType: 'bm25_keyword',
        confidence: 'medium',
      },
      {
        filePath: 'src/legacy.ts',
        score: 0.014,
        rank: 3,
        sources: ['semantic'],
        matchType: 'semantic_vector',
        confidence: 'low',
      },
    ]);

    expect(out).toContain('[HIGH]');
    expect(out).toContain('exact_symbol');
    expect(out).toContain('[MED]');
    expect(out).toContain('bm25_keyword');
    expect(out).toContain('[LOW]');
    expect(out).toContain('semantic_vector');
  });

  it('matches identifier-shaped tokens in NL queries without promoting common lowercase words', () => {
    expect(
      classifySearchConfidence({
        query: 'how does validateUser work',
        filePath: 'src/auth.ts',
        sources: ['semantic'],
        name: 'validateUser',
        label: 'Function',
        semanticScore: 0.4,
      }),
    ).toEqual({ matchType: 'exact_symbol', confidence: 'high' });

    expect(
      classifySearchConfidence({
        query: 'how does snake_handler work',
        filePath: 'src/handler.py',
        sources: ['bm25'],
        name: 'snake_handler',
        label: 'Function',
        bm25Score: 4,
      }),
    ).toEqual({ matchType: 'exact_symbol', confidence: 'high' });

    // Plain lowercase word "work" inside a multi-word NL query must NOT become exact_symbol
    expect(
      classifySearchConfidence({
        query: 'how does auth work',
        filePath: 'src/worker.ts',
        sources: ['bm25'],
        name: 'work',
        label: 'Function',
        bm25Score: 4,
      }),
    ).toEqual({ matchType: 'bm25_keyword', confidence: 'low' });
  });

  it('detects file_name matches and hybrid_consensus without misclassifying File nodes as exact_symbol', () => {
    expect(
      classifySearchConfidence({
        query: 'hybrid-search.ts',
        filePath: 'gitnexus/src/core/search/hybrid-search.ts',
        sources: ['bm25'],
        name: 'hybrid-search.ts',
        label: 'File',
        bm25Score: 5,
      }),
    ).toEqual({ matchType: 'file_name', confidence: 'medium' });

    expect(
      classifySearchConfidence({
        query: 'hybrid-search.ts',
        filePath: 'gitnexus/src/core/search/hybrid-search.ts',
        sources: ['bm25', 'semantic'],
        name: 'hybrid-search.ts',
        label: 'File',
        bm25Score: 5,
        semanticScore: 0.45,
      }),
    ).toEqual({ matchType: 'file_name', confidence: 'high' });

    // Symbol inside src/auth.ts must stay semantic_vector when querying "auth" (not hijacked by file stem)
    expect(
      classifySearchConfidence({
        query: 'auth',
        filePath: 'src/auth.ts',
        sources: ['semantic'],
        name: 'validateToken',
        label: 'Function',
        semanticScore: 0.85,
      }),
    ).toEqual({ matchType: 'semantic_vector', confidence: 'high' });

    expect(
      classifySearchConfidence({
        query: 'token validation pipeline',
        filePath: 'src/auth.ts',
        sources: ['bm25', 'semantic'],
        name: 'checkToken',
        label: 'Function',
        bm25Score: 12,
        semanticScore: 0.45,
      }),
    ).toEqual({ matchType: 'hybrid_consensus', confidence: 'high' });

    expect(
      classifySearchConfidence({
        query: 'token validation pipeline',
        filePath: 'src/auth.ts',
        sources: ['bm25', 'semantic'],
        name: 'checkToken',
        label: 'Function',
        bm25Score: 4,
        semanticScore: 0.4,
      }),
    ).toEqual({ matchType: 'hybrid_consensus', confidence: 'medium' });
  });

  it('calibrates BM25-only hits using > 10 threshold', () => {
    const results = mergeWithRRF(
      [
        { filePath: 'src/strong.ts', score: 10.1, rank: 1 },
        { filePath: 'src/boundary.ts', score: 10, rank: 2 },
      ],
      [],
    );

    expect(results[0]).toMatchObject({ matchType: 'bm25_keyword', confidence: 'medium' });
    expect(results[1]).toMatchObject({ matchType: 'bm25_keyword', confidence: 'low' });
  });

  it('classifies a 100,000-character ;-run query in linear time without backtracking', () => {
    const query = ';'.repeat(100_000) + 'x';
    const start = performance.now();
    const out = classifySearchConfidence({
      query,
      filePath: 'src/a.ts',
      sources: ['bm25'],
      name: 'helper',
      label: 'Function',
      bm25Score: 1,
    });
    const elapsedMs = performance.now() - start;

    expect(out).toEqual({ matchType: 'bm25_keyword', confidence: 'low' });
    expect(elapsedMs).toBeLessThan(250);
  });

  it('handles undefined scores, punctuation-only queries, and path-qualified file_name queries', () => {
    expect(
      classifySearchConfidence({
        query: '   ;;;   ',
        filePath: 'src/a.ts',
        sources: ['semantic'],
        name: 'fn',
        label: 'Function',
      }),
    ).toEqual({ matchType: 'semantic_vector', confidence: 'low' });

    expect(
      classifySearchConfidence({
        query: 'core/search/hybrid-search.ts',
        filePath: 'gitnexus/src/core/search/hybrid-search.ts',
        sources: ['bm25'],
        name: 'mergeWithRRF',
        label: 'Function',
        bm25Score: 3,
      }),
    ).toEqual({ matchType: 'file_name', confidence: 'medium' });

    expect(
      classifySearchConfidence({
        query: 'validateUser()',
        filePath: 'src/auth.ts',
        sources: ['semantic'],
        name: 'validateUser',
        label: 'Function',
        semanticScore: 0.4,
      }),
    ).toEqual({ matchType: 'exact_symbol', confidence: 'high' });

    expect(
      classifySearchConfidence({
        query: 'where is validateUser() called?',
        filePath: 'src/auth.ts',
        sources: ['bm25'],
        name: 'validateUser',
        label: 'Function',
        bm25Score: 3,
      }),
    ).toEqual({ matchType: 'exact_symbol', confidence: 'high' });
  });

  it(
    'pre-tokenises multi-megabyte queries once across 100 mergeWithRRF result rows (#4501)',
    () => {
      const bm25Rows: BM25SearchResult[] = Array.from({ length: 100 }, (_, i) => ({
        filePath: `src/module_${i}.ts`,
        score: 10 - i * 0.05,
        rank: i + 1,
      }));

      const queries = [';'.repeat(1_000_000), 'a);; '.repeat(2_000_000)];
      for (const query of queries) {
        const start = performance.now();
        const results = mergeWithRRF(bm25Rows, [], 100, query);
        const elapsedMs = performance.now() - start;

        expect(results).toHaveLength(100);
        expect(results[0]?.matchType).toBe('bm25_keyword');
        expect(elapsedMs).toBeLessThan(500);
      }
    },
  );

  it(
    'keeps prepareSearchQuery parity with raw query strings and skips multi-MB tokens',
    () => {
      const sampleQueries = [
        'validateUser',
        'where is validateUser() called?',
        'a validateUser',
        'a helper',
        'auth',
        '   ;;;   ',
        `validateUser ${'x'.repeat(20_000)}`,
      ];

      for (const query of sampleQueries) {
        const preparedQuery = prepareSearchQuery(query);
        const inputs = [
          {
            filePath: 'src/auth.ts',
            sources: ['bm25'] as const,
            name: 'validateUser',
            label: 'Function',
            bm25Score: 3,
          },
          {
            filePath: 'src/helper.ts',
            sources: ['bm25'] as const,
            name: 'helper',
            label: 'Function',
            bm25Score: 3,
          },
          { filePath: 'src/auth.ts', sources: ['bm25'] as const, label: 'File', bm25Score: 3 },
        ];

        for (const row of inputs) {
          expect(classifySearchConfidence({ preparedQuery, ...row })).toEqual(
            classifySearchConfidence({ query, ...row }),
          );
        }
      }

      // Single-char prefix token keeps symbolTokenCount === 2 so lowercase 'helper' is NOT promoted
      expect(
        classifySearchConfidence({
          preparedQuery: prepareSearchQuery('a helper'),
          filePath: 'src/helper.ts',
          sources: ['bm25'],
          name: 'helper',
          label: 'Function',
          bm25Score: 3,
        }),
      ).toEqual({ matchType: 'bm25_keyword', confidence: 'low' });
    },
  );
});
