import path from 'node:path';
import { isIndexedDocumentationPath } from '../core/ingestion/utils/documentation-path.js';
import { isTestFilePath } from '../core/ingestion/utils/test-file-path.js';
import {
  applyCompactPromotions,
  compactQueryIdentifiers,
  type CompactQueryCandidates,
  type CompactQueryHit,
  type CompactQueryPreview,
} from '../core/search/compact-query.js';
import { compareCodeUnits } from '../lib/utils.js';
import { toDisplayLine } from '../mcp/local/line-display.js';
import { formatPathForTerminal } from './format-path.js';
import { t } from './i18n/index.js';

function terms(value: string): string[] {
  return (
    value
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
      .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
      .toLowerCase()
      .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? []
  );
}

function termCoverage(queryTerms: readonly string[], valueTerms: readonly string[]): number {
  return queryTerms.filter((term) => valueTerms.includes(term)).length / (queryTerms.length || 1);
}

type FileHit = CompactQueryHit & { filePath: string };

interface RankedSymbol {
  hit: FileHit & { name: string };
  rankScore: number;
}

interface RankedFile {
  rankScore: number;
  fileHit: FileHit;
  symbols: Map<string, RankedSymbol>;
}

function validDisplayLine(line?: number): number | undefined {
  return Number.isSafeInteger(line) && line > 0 ? line : undefined;
}

function addHits(
  files: Map<string, RankedFile>,
  hits: readonly CompactQueryHit[],
  weight: number,
  displayLines = false,
) {
  const seen = new Set<string>();
  for (const hit of hits) {
    const { filePath, name, startLine } = hit;
    if (!filePath) continue;
    const line = validDisplayLine(displayLines ? startLine : toDisplayLine(startLine));
    // A File node or an unlocated hit can name a file, never a declaration.
    const isFile = !name || hit.type === 'File' || line === undefined;
    const symbolKey = hit.id ?? JSON.stringify([name, line]);
    const key = JSON.stringify([filePath, isFile ? null : symbolKey]);
    if (seen.has(key)) continue;
    seen.add(key);
    const rankScore = weight / (60 + seen.size);
    const file: RankedFile = files.get(filePath) ?? {
      rankScore: 0,
      fileHit: { filePath },
      symbols: new Map(),
    };
    files.set(filePath, file);
    if (isFile) {
      // File-only and merged ranks come from the same lexical search.
      file.rankScore = Math.max(file.rankScore, rankScore);
      if (name || line !== undefined) file.fileHit = { filePath, name, startLine: line };
      continue;
    }
    const previous = file.symbols.get(symbolKey);
    file.symbols.set(symbolKey, {
      hit: { filePath, name, startLine: previous?.hit.startLine ?? line },
      rankScore: (previous?.rankScore ?? 0) + rankScore,
    });
  }
}

// Match the literal spelling, including punctuation inside a declaration.
// Only whitespace or surrounding prose delimiters can separate it from the query.
function mentionsPhrase(query: string, phrase: string): boolean {
  for (let i = query.indexOf(phrase); i !== -1; i = query.indexOf(phrase, i + 1)) {
    const before = query[i - 1] ?? ' ';
    const after = query[i + phrase.length] ?? ' ';
    if (/[ ,;:"'`\p{Ps}\p{Pi}]/u.test(before) && /[ ,.;:!?"'`\p{Pe}\p{Pf}]/u.test(after)) {
      return true;
    }
  }
  return false;
}

function declarationPriority(text: string, allowEmbedded: boolean) {
  const spellings = new Set(allowEmbedded ? compactQueryIdentifiers(text) : []);
  const query = text.replace(/\s+/gu, ' ');
  // More matched words put a full declaration ahead of its fragments.
  // Reserve the highest priority for an exact match of the entire query.
  const wholeQuery = query.split(' ').length + 1;

  return (name: string, termCount: number): number => {
    if (!text) return 0;
    if (name === text || name === '`' + text + '`' || text === '`' + name + '`') return wholeQuery;
    if (!allowEmbedded) return 0;
    // A plain prose word is weak evidence. Delimiters can distinguish declarations
    // even when they have the same search terms, as in operator() and operator[].
    if (termCount <= 1 && !/[^\p{L}\p{M}\p{N}]/u.test(name)) return 0;
    // A retrieved declaration can exceed the graph lookup's phrase budget.
    const phrase = name.replace(/\s+/gu, ' ');
    return spellings.has(name) || mentionsPhrase(query, phrase) ? phrase.split(' ').length : 0;
  };
}

function bestPointer(
  file: RankedFile,
  queryTerms: readonly string[],
  priority?: (name: string, termCount: number) => number,
) {
  let best = { hit: file.fileHit, score: 0, exact: 0 };
  for (const { hit, rankScore } of file.symbols.values()) {
    const nameTerms = terms(hit.name);
    const exact = priority?.(hit.name, nameTerms.length) ?? 0;
    const score = termCoverage(queryTerms, nameTerms) + rankScore;
    if (exact > best.exact || (exact === best.exact && score > best.score)) {
      best = { hit, score, exact };
    }
  }
  return best;
}

function rankCandidates(
  result: CompactQueryPreview,
  { filePaths, mergedFilePaths = [], symbols, exactSymbols, promotions }: CompactQueryCandidates,
  query: string,
): FileHit[] {
  const files = new Map<string, RankedFile>();
  for (const paths of [filePaths, mergedFilePaths]) {
    addHits(
      files,
      paths.map((filePath) => ({ filePath })),
      16,
    );
  }
  // The first valid line wins. Prefer declarations over semantic chunks of the same node.
  addHits(files, exactSymbols, 16);
  addHits(files, result.process_symbols ?? [], 18, true);
  addHits(files, result.definitions ?? [], 12, true);
  addHits(files, symbols, 12);

  const text = query.slice(0, 4096).trim();
  const queryTerms = [...new Set(terms(text))];
  // Check full paths for test conventions and individual words for intent.
  // Keep the original case and identifiers like runTests and generate_docs intact.
  const tokens = text.match(/[\p{L}\p{M}\p{N}_$]+(?:[./\\-][\p{L}\p{M}\p{N}_$]+)*/gu) ?? [];
  const words = tokens.flatMap((token) => token.split(/[/\\]/u));
  const wantsTests =
    tokens.some((token) => /[./\\]/u.test(token) && isTestFilePath(token)) ||
    words.some((word) => /^(?:tests?|testing|specs?|fixtures?)$/iu.test(word));
  const wantsDocs = words.some(
    (term) =>
      /^(?:docs?|documentation|readme|guides?|markdown|mdx?)$/iu.test(term) ||
      isIndexedDocumentationPath(term),
  );

  const priority = declarationPriority(text, !wantsDocs && !wantsTests);

  const ranked = [...files]
    .map(([filePath, file]) => {
      const stem = path.posix.basename(filePath, path.posix.extname(filePath));
      const stemTerms = terms(stem);
      const pathScore =
        termCoverage(queryTerms, terms(filePath)) * 0.5 + termCoverage(queryTerms, stemTerms);
      // An indexed heading can match an entire phrase without being a declaration.
      const indexedDoc = isIndexedDocumentationPath(filePath);
      const best = bestPointer(file, queryTerms, indexedDoc ? undefined : priority);
      const isDoc = indexedDoc || /(?:^|\/)docs?\//i.test(filePath) || /^readme$/i.test(stem);
      const isTest = isTestFilePath(filePath);
      const penalty = (!wantsTests && isTest) || (!wantsDocs && isDoc) ? 0.5 : 1;
      const intentScore = (wantsTests && isTest) || (wantsDocs && isDoc) ? 0.5 : 0;
      return {
        hit: best.hit,
        exact: best.exact,
        score: (pathScore + file.rankScore + best.score + intentScore) * penalty,
      };
    })
    .sort(
      (a, b) =>
        b.exact - a.exact || b.score - a.score || compareCodeUnits(a.hit.filePath, b.hit.filePath),
    );
  const direct = ranked.map(({ hit }) => hit);
  if (!promotions || result.partial) return direct;
  return applyCompactPromotions(direct, promotions, ranked.filter(({ exact }) => exact > 0).length);
}

function singleLine(value: string): string {
  return formatPathForTerminal(value).replace(/[\u2028\u2029]/g, (ch) =>
    ch === '\u2028' ? String.raw`\u2028` : String.raw`\u2029`,
  );
}

function outsideRepository(relative: string): boolean {
  return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
}

/** The file limit applies after candidates have been gathered and ranked. */
function filePointers(hits: CompactQueryHit[], root: string, limit: number, cwd: string): string[] {
  const outside = outsideRepository(path.relative(root, cwd));
  const seen = new Set<string>();
  const pointers: string[] = [];
  for (const hit of hits) {
    if (pointers.length >= limit) break;
    if (!hit.filePath || path.win32.isAbsolute(hit.filePath)) continue;
    const absolute = path.resolve(root, hit.filePath);
    const relative = path.relative(root, absolute);
    if (!relative || outsideRepository(relative) || seen.has(relative)) continue;
    seen.add(relative);
    const file = outside ? absolute : path.relative(cwd, absolute);
    const line = validDisplayLine(hit.startLine);
    const location = line ? ':' + line : '';
    const name = hit.name ? ' ' + singleLine(hit.name) : '';
    pointers.push(singleLine(file) + location + name);
  }
  return pointers;
}

export function formatCompactQuery(
  result: CompactQueryPreview,
  root: string,
  limit: number,
  cwd = process.cwd(),
  query = '',
): string {
  const hits = result.compactCandidates
    ? rankCandidates(result, result.compactCandidates, query)
    : [...(result.process_symbols ?? []), ...(result.definitions ?? [])];
  const pointers = filePointers(hits, root, limit, cwd);
  const lines: string[] = [];
  if (result.indexedBranch) {
    lines.push(t('tool.query.indexedBranch', { branch: singleLine(result.indexedBranch) }));
  }
  if (result.partial) lines.push(t('tool.query.partial'));
  if (result.warning) lines.push(singleLine(result.warning));
  if (result.graph_integrity?.status === 'unverified' && result.graph_integrity.note) {
    lines.push(singleLine(result.graph_integrity.note));
  }
  if (result.staleness && result.staleness.status !== 'current') {
    lines.push(singleLine(result.staleness.hint || result.staleness.status));
  }
  return [...lines, ...(pointers.length ? pointers : [t('tool.query.empty')])].join('\n');
}
