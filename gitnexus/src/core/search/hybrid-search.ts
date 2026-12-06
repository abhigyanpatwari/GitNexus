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
import { rethrowSymbolIdentityError } from '../lbug/query-result-integrity.js';

/**
 * RRF constant - standard value used in the literature
 * Higher values give more weight to lower-ranked results
 */
const RRF_K = 60;

export type MatchType =
  | 'exact_symbol'
  | 'file_name'
  | 'hybrid_consensus'
  | 'bm25_keyword'
  | 'semantic_vector';

export type SearchConfidence = 'high' | 'medium' | 'low';

export interface HybridSearchResult {
  filePath: string;
  score: number; // RRF score
  rank: number; // Final rank
  sources: ('bm25' | 'semantic')[]; // Which methods found this
  matchType?: MatchType;
  confidence?: SearchConfidence;

  // Metadata from semantic search (if available)
  nodeId?: string;
  name?: string;
  label?: string;
  startLine?: number;
  endLine?: number;

  // Original scores for debugging
  bm25Score?: number;
  semanticScore?: number;
}

const BM25_MEDIUM_SCORE_THRESHOLD = 10;
const SEMANTIC_HIGH_SCORE_THRESHOLD = 0.7;
const SEMANTIC_MEDIUM_SCORE_THRESHOLD = 0.5;
const IDENTIFIER_SHAPE_RE = /(?:[a-z][A-Z]|_|\.|::)/;
const MAX_MATCHABLE_TOKEN_LENGTH = 4096;
const MAX_SCANNED_QUERY_TOKENS = 4096;

const LEADING_EDGE_CHARS = new Set(['"', "'", '`', '(', '[', '{']);
const TRAILING_EDGE_CHARS = new Set([
  '"',
  "'",
  '`',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  ',',
  ';',
  ':',
  '!',
  '?',
]);

const isWhitespaceChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  if (code <= 127) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return ch.trim().length === 0;
};

const trimEdgeBounds = (text: string, start: number, end: number): [number, number] => {
  let s = start;
  let e = end;
  while (s < e && (LEADING_EDGE_CHARS.has(text[s]) || isWhitespaceChar(text[s]))) {
    s++;
  }
  while (e > s && (TRAILING_EDGE_CHARS.has(text[e - 1]) || isWhitespaceChar(text[e - 1]))) {
    e--;
  }
  return [s, e];
};

const findNextWhitespace = (text: string, start: number, limit: number): number => {
  let pos = start;
  while (pos < limit && !isWhitespaceChar(text[pos])) {
    pos++;
  }
  return pos;
};

const skipWhitespace = (text: string, start: number, limit: number): number => {
  let pos = start;
  while (pos < limit && isWhitespaceChar(text[pos])) {
    pos++;
  }
  return pos;
};

const recordMatchableToken = (
  raw: string,
  tokens: Set<string>,
  identifierTokens: Set<string>,
): void => {
  const lower = raw.toLowerCase();
  tokens.add(lower);
  if (IDENTIFIER_SHAPE_RE.test(raw)) {
    identifierTokens.add(lower);
  }
};

/**
 * Pre-tokenized query representation reused across all result rows in a request
 * so multi-megabyte queries are scanned once rather than re-split per row.
 */
export interface PreparedSearchQuery {
  /** Number of non-empty edge-trimmed whitespace tokens (exact-symbol rule). */
  readonly symbolTokenCount: number;
  /** Number of edge-trimmed tokens with length >= 2 (file-name rule). */
  readonly fileTokenCount: number;
  /** Distinct lowercased tokens with length in [2, MAX_MATCHABLE_TOKEN_LENGTH]. */
  readonly tokens: ReadonlySet<string>;
  /** Subset of `tokens` whose original-case token matched `IDENTIFIER_SHAPE_RE`. */
  readonly identifierTokens: ReadonlySet<string>;
  /** Lowercased edge-trimmed full query when length <= MAX_MATCHABLE_TOKEN_LENGTH. */
  readonly trimmedLower?: string;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_PREPARED_SEARCH_QUERY: PreparedSearchQuery = {
  symbolTokenCount: 0,
  fileTokenCount: 0,
  tokens: EMPTY_STRING_SET,
  identifierTokens: EMPTY_STRING_SET,
};

/** Trim leading/trailing quote, bracket, punctuation, and whitespace chars in O(n). */
export const stripQueryTokenEdges = (token: string): string => {
  const [start, end] = trimEdgeBounds(token, 0, token.length);
  return token.slice(start, end);
};

/**
 * Scan and normalize a search query once per request for confidence classification.
 */
export const prepareSearchQuery = (query?: string): PreparedSearchQuery => {
  if (!query) return EMPTY_PREPARED_SEARCH_QUERY;
  const [trimmedStart, trimmedEnd] = trimEdgeBounds(query, 0, query.length);
  if (trimmedStart >= trimmedEnd) return EMPTY_PREPARED_SEARCH_QUERY;

  const tokens = new Set<string>();
  const identifierTokens = new Set<string>();
  let symbolTokenCount = 0;
  let fileTokenCount = 0;
  let scannedChunks = 0;
  let cursor = trimmedStart;

  while (cursor < trimmedEnd && scannedChunks < MAX_SCANNED_QUERY_TOKENS) {
    const rawEnd = findNextWhitespace(query, cursor, trimmedEnd);
    const [tokStart, tokEnd] = trimEdgeBounds(query, cursor, rawEnd);
    cursor = skipWhitespace(query, rawEnd, trimmedEnd);
    scannedChunks++;
    const tokLen = tokEnd - tokStart;
    if (tokLen === 0) continue;

    symbolTokenCount++;
    if (tokLen < 2) continue;

    fileTokenCount++;
    if (tokLen <= MAX_MATCHABLE_TOKEN_LENGTH) {
      recordMatchableToken(query.slice(tokStart, tokEnd), tokens, identifierTokens);
    }
  }

  const trimmedLength = trimmedEnd - trimmedStart;
  const trimmedLower =
    trimmedLength <= MAX_MATCHABLE_TOKEN_LENGTH
      ? query.slice(trimmedStart, trimmedEnd).toLowerCase()
      : undefined;

  return { symbolTokenCount, fileTokenCount, tokens, identifierTokens, trimmedLower };
};

const matchesSymbolName = (symbolNameLower: string, candidateLower: string): boolean => {
  if (candidateLower.length < 2) return false;
  return (
    symbolNameLower === candidateLower ||
    symbolNameLower.endsWith(`.${candidateLower}`) ||
    symbolNameLower.endsWith(`::${candidateLower}`)
  );
};

const matchesPreparedSymbolTokens = (
  tokens: ReadonlySet<string>,
  symbolName: string,
): boolean => {
  const sym = symbolName.toLowerCase();
  for (const tok of tokens) {
    if (matchesSymbolName(sym, tok)) {
      return true;
    }
  }
  return false;
};

const isExactSymbolQueryMatch = (
  prepared: PreparedSearchQuery,
  name?: string,
  label?: string,
): boolean => {
  if (!name || label === 'File' || prepared.symbolTokenCount === 0) return false;
  if (prepared.symbolTokenCount === 1) {
    return matchesPreparedSymbolTokens(prepared.tokens, name);
  }
  return matchesPreparedSymbolTokens(prepared.identifierTokens, name);
};

const matchesFilePathToken = (
  lowerToken: string,
  basename: string,
  stem: string,
  normalizedPath: string,
  isFileResult: boolean,
): boolean =>
  lowerToken === basename ||
  (lowerToken.includes('/') && normalizedPath.endsWith(`/${lowerToken}`)) ||
  (isFileResult && lowerToken.includes('.') && lowerToken === stem);

const isFileNameQueryMatch = (
  prepared: PreparedSearchQuery,
  filePath?: string,
  label?: string,
): boolean => {
  if (!filePath || prepared.fileTokenCount === 0) return false;
  const normalizedPath = filePath.replaceAll('\\', '/').toLowerCase();
  const basename = normalizedPath.split('/').pop() ?? normalizedPath;
  const stem = basename.replace(/\.[^.]+$/, '');
  const isFileResult = !label || label === 'File';

  const { trimmedLower, fileTokenCount, tokens } = prepared;
  if (trimmedLower && trimmedLower.length >= 2) {
    if (isFileResult && fileTokenCount === 1 && stem.length >= 2 && trimmedLower === stem) {
      return true;
    }
    if (matchesFilePathToken(trimmedLower, basename, stem, normalizedPath, isFileResult)) {
      return true;
    }
  }

  for (const tok of tokens) {
    if (matchesFilePathToken(tok, basename, stem, normalizedPath, isFileResult)) {
      return true;
    }
  }
  return false;
};

const classifyHybridConsensusConfidence = (
  bm25Score?: number,
  semanticScore?: number,
): SearchConfidence => {
  const strongSemantic =
    semanticScore !== undefined && semanticScore >= SEMANTIC_MEDIUM_SCORE_THRESHOLD;
  const strongBm25 = bm25Score !== undefined && bm25Score > BM25_MEDIUM_SCORE_THRESHOLD;
  return strongSemantic || strongBm25 ? 'high' : 'medium';
};

const classifySemanticConfidence = (semanticScore?: number): SearchConfidence => {
  if (semanticScore === undefined) return 'low';
  if (semanticScore > SEMANTIC_HIGH_SCORE_THRESHOLD) return 'high';
  if (semanticScore > SEMANTIC_MEDIUM_SCORE_THRESHOLD) return 'medium';
  return 'low';
};

const classifyBm25Confidence = (bm25Score?: number): SearchConfidence =>
  bm25Score !== undefined && bm25Score > BM25_MEDIUM_SCORE_THRESHOLD ? 'medium' : 'low';

export interface ClassifySearchConfidenceInput {
  query?: string;
  /** Optional pre-tokenized query from `prepareSearchQuery` to avoid re-scanning per row. */
  preparedQuery?: PreparedSearchQuery;
  filePath: string;
  sources: readonly ('bm25' | 'semantic')[];
  name?: string;
  label?: string;
  bm25Score?: number;
  semanticScore?: number;
}

/**
 * Derive match provenance (`matchType`) and calibrated trust tier (`confidence`)
 * from query-to-symbol/file alignment and per-lane retrieval scores.
 */
export const classifySearchConfidence = (
  input: ClassifySearchConfidenceInput,
): { matchType: MatchType; confidence: SearchConfidence } => {
  const { query, preparedQuery, filePath, sources, name, label, bm25Score, semanticScore } = input;
  const hasBm25 = sources.includes('bm25');
  const hasSemantic = sources.includes('semantic');
  const resolvedQuery = preparedQuery ?? (query ? prepareSearchQuery(query) : undefined);

  if (resolvedQuery && isExactSymbolQueryMatch(resolvedQuery, name, label)) {
    return { matchType: 'exact_symbol', confidence: 'high' };
  }

  if (resolvedQuery && isFileNameQueryMatch(resolvedQuery, filePath, label)) {
    return {
      matchType: 'file_name',
      confidence: hasBm25 && hasSemantic ? 'high' : 'medium',
    };
  }

  if (hasBm25 && hasSemantic) {
    return {
      matchType: 'hybrid_consensus',
      confidence: classifyHybridConsensusConfidence(bm25Score, semanticScore),
    };
  }

  if (hasSemantic) {
    return {
      matchType: 'semantic_vector',
      confidence: classifySemanticConfidence(semanticScore),
    };
  }

  return {
    matchType: 'bm25_keyword',
    confidence: classifyBm25Confidence(bm25Score),
  };
};

export const formatConfidenceTag = (confidence: SearchConfidence): string => {
  switch (confidence) {
    case 'high':
      return '[HIGH]';
    case 'medium':
      return '[MED]';
    case 'low':
      return '[LOW]';
  }
};

/**
 * Perform hybrid search combining BM25 and semantic results
 *
 * @param bm25Results - Results from BM25 keyword search
 * @param semanticResults - Results from semantic/embedding search
 * @param limit - Maximum results to return
 * @param query - Optional original query string for exact symbol/file calibration
 * @returns Merged and re-ranked results
 */
export const mergeWithRRF = (
  bm25Results: BM25SearchResult[],
  semanticResults: SemanticSearchResult[],
  limit: number = 10,
  query?: string,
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

  // Assign final ranks and calibrated confidence metadata
  const preparedQuery = sorted.length > 0 && query ? prepareSearchQuery(query) : undefined;
  sorted.forEach((r, i) => {
    r.rank = i + 1;
    const { matchType, confidence } = classifySearchConfidence({
      preparedQuery,
      filePath: r.filePath,
      sources: r.sources,
      name: r.name,
      label: r.label,
      bm25Score: r.bm25Score,
      semanticScore: r.semanticScore,
    });
    r.matchType = matchType;
    r.confidence = confidence;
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
    const derived =
      r.confidence && r.matchType
        ? { confidence: r.confidence, matchType: r.matchType }
        : classifySearchConfidence({
            filePath: r.filePath,
            sources: r.sources,
            name: r.name,
            label: r.label,
            bm25Score: r.bm25Score,
            semanticScore: r.semanticScore,
          });
    const confidence = r.confidence ?? derived.confidence;
    const matchType = r.matchType ?? derived.matchType;

    return `[${i + 1}] ${label}${name}
    Confidence: ${formatConfidenceTag(confidence)} ${matchType}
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
 * Returns merged results along with keyword-lane availability and diagnostics.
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
    semanticSearch(executeQuery, query, limit).catch((error) => {
      rethrowSymbolIdentityError(error);
      return [];
    }),
  ]);
  if (keyword.status === 'rejected') throw keyword.reason;
  if (semantic.status === 'rejected') throw semantic.reason;
  const fts = keyword.value;
  return {
    results: mergeWithRRF(fts.results, semantic.value, limit, query),
    ftsAvailable: fts.ftsAvailable,
    ftsQueryErrors: fts.nonBenignErrors ?? [],
    ftsMissingIndexes: fts.missingIndexes ?? [],
  };
};
