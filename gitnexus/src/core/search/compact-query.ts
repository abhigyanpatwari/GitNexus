export const COMPACT_CANDIDATE_LIMIT = 50;
export const COMPACT_IDENTIFIER_LIMIT = 12;

export interface CompactQueryHit {
  id?: string;
  filePath?: string;
  name?: string;
  type?: string;
  startLine?: number;
}

export interface CompactQueryCandidates {
  /** File-only and merged lexical rankings from the same search. */
  filePaths: string[];
  mergedFilePaths?: string[];
  // Supplemental graph rows use zero-based coordinates.
  symbols: CompactQueryHit[];
  exactSymbols: CompactQueryHit[];
}

export interface CompactQueryPreview {
  process_symbols?: CompactQueryHit[];
  definitions?: CompactQueryHit[];
  compactCandidates?: CompactQueryCandidates;
  error?: string;
  warning?: string;
  partial?: boolean;
  indexedBranch?: string;
  graph_integrity?: { status: string; note?: string };
  staleness?: { status: string; hint?: string };
}

/** Keep raw case and spelling for exact graph lookups, including compound names. */
export function compactQueryIdentifiers(query: string): string[] {
  const tokens = query.slice(0, 4096).match(/[\p{L}\p{M}\p{N}_$\p{Sm}]+/gu) ?? [];
  const names = new Set<string>();
  for (const token of tokens) {
    const words = token.match(/[\p{L}_$][\p{L}\p{M}\p{N}_$]*/gu) ?? [];
    // Preserve adjacent math symbols as part of a name, but don't join two operands.
    if (words.length === 1 && /^\p{Sm}+$/u.test(token.replace(words[0], ''))) words.unshift(token);
    for (const name of words) {
      if (name.length <= 128) names.add(name);
      if (names.size === COMPACT_IDENTIFIER_LIMIT) return [...names];
    }
  }
  return [...names];
}
