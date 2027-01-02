export const COMPACT_CANDIDATE_LIMIT = 50;
const COMPACT_IDENTIFIER_LIMIT = 12;

export interface CompactQueryHit {
  id?: string;
  filePath?: string;
  name?: string;
  type?: string;
  startLine?: number;
}

export interface CompactPromotions {
  base?: string;
  imports: string[];
}

/** Preserve declarations and the first three direct results. Only move existing pointers. */
export function applyCompactPromotions<T extends { filePath: string }>(
  direct: T[],
  evidence: CompactPromotions | undefined,
  protectedCount: number,
): T[] {
  const keep = Math.max(3, protectedCount);
  if (!evidence || keep >= 5 || direct.length <= keep) return direct;
  const tail = direct.slice(keep);
  const byPath = new Map(tail.map((hit) => [hit.filePath, hit]));
  const promoted = new Set<T>();
  for (const path of [evidence.base, ...evidence.imports]) {
    const hit = path && byPath.get(path);
    if (hit) promoted.add(hit);
    if (promoted.size === 5 - keep) break;
  }
  return [...direct.slice(0, keep), ...promoted, ...tail.filter((hit) => !promoted.has(hit))];
}

export interface CompactQueryCandidates {
  promotions?: CompactPromotions;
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
  // Graph names can include the quotes themselves or just the enclosed spelling.
  for (const [quoted, inner] of text.matchAll(/`([^`\r\n]+)`/gu)) {
    yield quoted;
    yield inner;
  }
  // Keep operator punctuation and empty delimiter pairs, but split calls with arguments.
  const tokens = text.match(/[\p{L}\p{M}\p{N}_\p{S}!%&*/?.-]+(?:\[\]|\(\))?/gu) ?? [];
  for (const raw of tokens) {
    const token = raw.replace(/\.$/u, '');
    const words = token.match(/[\p{L}_$][\p{L}\p{M}\p{N}_$]*/gu) ?? [];
    if (words.length === 0) {
      if (/^\p{N}+$/u.test(token)) yield token;
      continue;
    }
    // A dotted name is also searchable by its components. Don't join two operands.
    const decorated = words.length === 1 && !/\p{N}/u.test(token.replace(words[0], ''));
    if (decorated || token.includes('.')) yield token;
    yield* words;
  }
}

// Keep the literal spelling as well. A trailing comma, for example, can
// belong to a declaration or just separate it from the surrounding prose.
function withoutDelimiters(value: string): string {
  let start = 0;
  let end = value.length;
  const open = '([{"\'`';
  const close = ')]}"\'`';
  while (start < end) {
    if (',.;:!?'.includes(value[end - 1])) {
      end--;
      continue;
    }
    if (end - start < 2 || close[open.indexOf(value[start])] !== value[end - 1]) break;
    start++;
    end--;
  }
  return value.slice(start, end);
}

function* symbolicSpellings(text: string) {
  for (const [part] of text.matchAll(/[^\s:]+/gu)) {
    if (!/[^\p{L}\p{M}\p{N}_$]/u.test(part)) continue;
    const bare = withoutDelimiters(part) || part;
    yield part;
    yield bare;
    // Some symbols are written without the quotes used in their declarations.
    if (!bare.includes('`') && /[^\p{L}\p{M}\p{N}_$]/u.test(bare)) yield '`' + bare + '`';
  }
}

// Indexed names may retain delimiters and the exact whitespace between words.
function* compoundNames(text: string) {
  yield text;
  const parts = [...text.matchAll(/[^\s:]+/gu)];
  // Interleave lengths and alternate ends. Neither a long prefix nor a
  // full page of pairs should crowd out a longer name at the other end.
  for (let offset = 0; offset < parts.length - 1; offset++) {
    const distance = Math.floor(offset / 2);
    // Each width has parts.length - width + 1 distinct starting positions.
    for (let width = 2; width <= Math.min(4, parts.length - offset); width++) {
      const start = offset % 2 === 0 ? parts.length - width - distance : distance;
      const end = start + width - 1;
      const stop = parts[end].index + parts[end][0].length;
      const phrase = text.slice(parts[start].index, stop);
      yield phrase;
      yield withoutDelimiters(phrase);
    }
  }
}

function takeFromBothEnds(names: string[], limit: number): string[] {
  if (names.length <= limit) return names;
  const tail = Math.floor(limit / 2);
  return [...names.slice(0, limit - tail), ...names.slice(names.length - tail)];
}

// When prose fills the budget, keep distinctive spellings first and sample
// both ends of each group so a long prefix cannot hide the target.
function selectIdentifiers(names: Set<string>): string[] {
  if (names.size <= COMPACT_IDENTIFIER_LIMIT) return [...names];
  const distinctive: string[] = [];
  const plain: string[] = [];
  for (const name of names) {
    const group = /[\p{Lu}\p{N}\p{P}\p{S}]/u.test(name) ? distinctive : plain;
    group.push(name);
  }
  const selected = takeFromBothEnds(distinctive, COMPACT_IDENTIFIER_LIMIT);
  return selected.concat(takeFromBothEnds(plain, COMPACT_IDENTIFIER_LIMIT - selected.length));
}

/**
 * Keep up to 12 individual spellings. Compound names share the same graph
 * read, with at most one spelling per available row in the result budget.
 */
export function compactQueryIdentifiers(query: string): string[] {
  const text = query.slice(0, 4096).trim();
  const terms = new Set<string>();
  for (const group of [identifierSpellings(text), symbolicSpellings(text)]) {
    for (const name of group) {
      if (name.length <= 128) terms.add(name);
    }
  }
  const names = new Set(selectIdentifiers(terms));
  for (const name of compoundNames(text)) {
    if (names.size >= COMPACT_CANDIDATE_LIMIT) break;
    if (name && name.length <= 128) names.add(name);
  }
  return [...names];
}
