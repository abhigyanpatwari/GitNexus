export const COMPACT_CANDIDATE_LIMIT = 50;

export interface CompactQueryHit {
  id?: string;
  filePath?: string;
  name?: string;
  type?: string;
  startLine?: number;
}

export interface CompactQueryCandidates {
  filePaths: string[];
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
  staleness?: { status: string; hint?: string };
}

/** Keep raw case and spelling for exact graph lookups, including compound names. */
export function compactQueryIdentifiers(query: string): string[] {
  const matches = query.slice(0, 4096).matchAll(/[\p{L}_$][\p{L}\p{M}\p{N}_$]*/gu);
  const names = new Set<string>();
  for (const [name] of matches) {
    if (name.length <= 128) names.add(name);
    if (names.size === 12) break;
  }
  return [...names];
}
