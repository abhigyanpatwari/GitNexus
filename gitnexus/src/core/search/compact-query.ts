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

function* identifierSpellings(text: string) {
  // Keep operator punctuation and empty delimiter pairs, but split calls with arguments.
  const tokens = text.match(/[\p{L}\p{M}\p{N}_\p{S}!%&*/?.-]+(?:\[\]|\(\))?/gu) ?? [];
  for (const raw of tokens) {
    const token = raw.replace(/\.$/u, '');
    const words = token.match(/[\p{L}_$][\p{L}\p{M}\p{N}_$]*/gu) ?? [];
    if (words.length === 0) continue;
    // A dotted name is also searchable by its components. Don't join two operands.
    const decorated = words.length === 1 && !/\p{N}/u.test(token.replace(words[0], ''));
    if (decorated || token.includes('.')) yield token;
    yield* words;
  }
}

// Indexed names may retain delimiters, quoting and the exact whitespace between words.
function* compoundNames(text: string) {
  yield text;
  const parts = [...text.matchAll(/[^\s:]+/gu)].slice(0, COMPACT_IDENTIFIER_LIMIT);
  for (const [part] of parts) {
    if (!/^[\p{S}\p{P}]+$/u.test(part)) continue;
    yield part;
    if (!part.includes('`')) yield '`' + part + '`';
  }

  // Try adjacent spans of two to four words, starting at the end of the query.
  for (let end = parts.length - 1; end > 0; end--) {
    const stop = parts[end].index + parts[end][0].length;
    for (let start = end - 1; start >= Math.max(0, end - 3); start--) {
      yield text.slice(parts[start].index, stop);
    }
  }
}

/** Spend the bounded exact lookup on identifiers first, then compound spellings. */
export function compactQueryIdentifiers(query: string): string[] {
  const text = query.slice(0, 4096).trim();
  const names = new Set<string>();
  for (const candidates of [identifierSpellings(text), compoundNames(text)]) {
    for (const name of candidates) {
      if (name && name.length <= 128) names.add(name);
      if (names.size === COMPACT_IDENTIFIER_LIMIT) return [...names];
    }
  }
  return [...names];
}
