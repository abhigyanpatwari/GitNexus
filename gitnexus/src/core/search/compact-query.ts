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
  const text = query.slice(0, 4096).trim();
  // Keep operator punctuation and empty delimiter pairs, but split calls with arguments.
  const tokens = text.match(/[\p{L}\p{M}\p{N}_\p{S}!%&*/?-]+(?:\[\]|\(\))?/gu) ?? [];
  const names = new Set<string>();
  for (const token of tokens) {
    const words = token.match(/[\p{L}_$][\p{L}\p{M}\p{N}_$]*/gu) ?? [];
    // A second word or a numeric operand makes this an expression, not one name.
    if (words.length === 1 && token !== words[0] && !/\p{N}/u.test(token.replace(words[0], ''))) {
      words.unshift(token);
    }
    for (const name of words) {
      if (name.length <= 128) names.add(name);
      if (names.size === COMPACT_IDENTIFIER_LIMIT) return [...names];
    }
  }
  // A declaration can contain whitespace or punctuation lost during tokenization.
  // Try its full spelling in the same lookup without displacing any extracted names.
  if (names.size > 0 && text.length <= 128) names.add(text);
  return [...names];
}
