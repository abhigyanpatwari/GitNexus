/**
 * Hybrid Search with Reciprocal Rank Fusion (RRF)
 *
 * Combines BM25 (keyword) and semantic (embedding) search results.
 * Uses RRF to merge rankings without needing score normalization.
 *
 * This is the same approach used by Elasticsearch, Pinecone, and other
 * production search systems.
 */

import { searchFTSFromLbug, type BM25SearchResult, type FTSSearchResponse } from './bm25-index.js';
import type { SemanticSearchResult } from '../embeddings/types.js';
import type { FtsDisabledReason } from './fts-policy.js';
import { redactPaths } from './fts-indexes.js';
import { classifySemanticSearchError } from './search-errors.js';
import { rethrowSymbolIdentityError } from '../lbug/query-result-integrity.js';

/**
 * RRF constant - standard value used in the literature
 * Higher values give more weight to lower-ranked results
 */
const RRF_K = 60;

export interface HybridSearchResult {
  filePath: string;
  score: number; // RRF score
  rank: number; // Final rank
  sources: ('bm25' | 'semantic')[]; // Which methods found this

  // Metadata from semantic search (if available)
  nodeId?: string;
  name?: string;
  label?: string;
  startLine?: number;
  endLine?: number;

  /** Best keyword matches in the file, highest score first. */
  nodeIds?: string[];

  // Original scores for debugging
  bm25Score?: number;
  semanticScore?: number;
}

/**
 * Perform hybrid search combining BM25 and semantic results
 *
 * @param bm25Results - Results from BM25 keyword search
 * @param semanticResults - Results from semantic/embedding search
 * @param limit - Maximum results to return
 * @returns Merged and re-ranked results
 */
export const mergeWithRRF = (
  bm25Results: BM25SearchResult[],
  semanticResults: SemanticSearchResult[],
  limit: number = 10,
): HybridSearchResult[] => {
  const merged = new Map<string, HybridSearchResult>();

  // Guard against undefined/null inputs (#1489) — when FTS is unavailable
  // in the MCP process, bm25Results can arrive as undefined and the
  // for-loop would throw "bm25Results is not iterable".
  const safeBm25 = bm25Results ?? [];
  const safeSemantic = semanticResults ?? [];

  // Process BM25 results
  for (let i = 0; i < safeBm25.length; i++) {
    const r = safeBm25[i];
    const rrfScore = 1 / (RRF_K + i + 1); // i+1 because rank starts at 1

    merged.set(r.filePath, {
      filePath: r.filePath,
      score: rrfScore,
      rank: 0, // Will be set after sorting
      sources: ['bm25'],
      bm25Score: r.score,
      ...(r.nodeIds && { nodeIds: r.nodeIds }),
    });
  }

  // Process semantic results and merge
  for (let i = 0; i < safeSemantic.length; i++) {
    const r = safeSemantic[i];
    const rrfScore = 1 / (RRF_K + i + 1);

    const existing = merged.get(r.filePath);
    if (existing) {
      // Found by both methods (or multiple semantic chunks in the same file) - add scores
      existing.score += rrfScore;
      if (!existing.sources.includes('semantic')) {
        existing.sources.push('semantic');
      }

      // Preserve metadata from the highest-ranked semantic hit for this file
      if (existing.semanticScore === undefined) {
        existing.semanticScore = 1 - r.distance;
        existing.nodeId = r.nodeId;
        existing.name = r.name;
        existing.label = r.label;
        existing.startLine = r.startLine;
        existing.endLine = r.endLine;
      }
    } else {
      // Only found by semantic
      merged.set(r.filePath, {
        filePath: r.filePath,
        score: rrfScore,
        rank: 0,
        sources: ['semantic'],
        semanticScore: 1 - r.distance,
        nodeId: r.nodeId,
        name: r.name,
        label: r.label,
        startLine: r.startLine,
        endLine: r.endLine,
      });
    }
  }

  // Sort by RRF score descending
  const sorted = Array.from(merged.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  // Assign final ranks
  sorted.forEach((r, i) => {
    r.rank = i + 1;
  });

  return sorted;
};

/**
 * Check if hybrid search is available.
 * FTS indexes may be missing on read-only MCP connections (see #1403);
 * callers should inspect `ftsAvailable` from searchFTSFromLbug for
 * per-query availability. This helper is a coarse gate only.
 */
export const isHybridSearchReady = (): boolean => {
  return true; // FTS is attempted on every query; ftsAvailable signals actual availability
};

/**
 * Format hybrid results for LLM consumption
 */
export const formatHybridResults = (results: HybridSearchResult[]): string => {
  if (results.length === 0) {
    return 'No results found.';
  }

  const formatted = results.map((r, i) => {
    const sources = r.sources.join(' + ');
    const location =
      r.startLine !== undefined ? ` (lines ${r.startLine}-${r.endLine ?? r.startLine})` : '';
    const label = r.label ? `${r.label}: ` : 'File: ';
    const name = r.name || r.filePath.split(/[/\\]/).pop() || r.filePath;

    return `[${i + 1}] ${label}${name}
    File: ${r.filePath}${location}
    Found by: ${sources}
    Relevance: ${r.score.toFixed(4)}`;
  });

  return `Found ${results.length} results:\n\n${formatted.join('\n\n')}`;
};

/**
 * Execute BM25 + semantic search and merge with RRF.
 * Uses LadybugDB FTS for fresh BM25 results (no cached data).
 * The semanticSearch function is injected to keep this module environment-agnostic.
 *
 * When FTS is unavailable (e.g. read-only MCP connection, missing indexes) or
 * explicitly disabled for this index (`disabledReason`, #3091), falls back to
 * semantic-only results instead of crashing (#1489). In the disabled case no
 * BM25 query is issued at all.
 * Returns merged results and diagnostics for both search lanes.
 */
export const hybridSearch = async (
  query: string,
  limit: number,
  executeQuery: (cypher: string) => Promise<any[]>,
  semanticSearch: (
    executeQuery: (cypher: string) => Promise<any[]>,
    query: string,
    k?: number,
  ) => Promise<SemanticSearchResult[]>,
  disabledReason?: FtsDisabledReason,
): Promise<{
  results: HybridSearchResult[];
  ftsAvailable: boolean;
  ftsQueryErrors: readonly string[];
  ftsMissingIndexes: readonly string[];
  semanticErrorCategory?: string;
}> => {
  // Use LadybugDB FTS for fresh BM25 results — skipped entirely when this
  // index recorded an explicit FTS opt-out (`disabledReason`, #3091).
  // If FTS fails (e.g. extension not loaded in MCP process), fall back to
  // semantic-only search instead of crashing with "bm25Results is not iterable".
  // Both lanes share the caller's database session. Drain the sibling before
  // propagating corruption so it cannot query after that session is released.
  const [keyword, semantic] = await Promise.allSettled([
    (async (): Promise<FTSSearchResponse> => {
      try {
        return await searchFTSFromLbug(query, limit, undefined, disabledReason);
      } catch (error) {
        rethrowSymbolIdentityError(error);
        return {
          results: [],
          ftsAvailable: false,
          // Only the server log consumes these diagnostics. Do not keep a
          // stack, nested cause, or arbitrary non-Error rejection value.
          nonBenignErrors: [
            (error instanceof Error ? redactPaths(error.message).slice(0, 300) : '') ||
              'FTS search raised an unexpected error',
          ],
        };
      }
    })(),
    semanticSearch(executeQuery, query, limit),
  ]);
  if (keyword.status === 'rejected') throw keyword.reason;
  if (semantic.status === 'rejected') rethrowSymbolIdentityError(semantic.reason);
  const fts = keyword.value;
  return {
    results: mergeWithRRF(
      fts.results,
      semantic.status === 'fulfilled' ? semantic.value : [],
      limit,
    ),
    ...(semantic.status === 'rejected' && {
      semanticErrorCategory: classifySemanticSearchError(semantic.reason),
    }),
    ftsAvailable: fts.ftsAvailable,
    ftsQueryErrors: fts.nonBenignErrors ?? [],
    ftsMissingIndexes: fts.missingIndexes ?? [],
  };
};
