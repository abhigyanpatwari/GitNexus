import path from 'node:path';
import { isIndexedDocumentationPath } from '../core/ingestion/utils/documentation-path.js';
import { toZeroBasedLine } from '../core/ingestion/utils/line-base.js';
import { isTestFilePath } from '../core/ingestion/utils/test-file-path.js';
import type {
  CompactQueryCandidates,
  CompactQueryHit,
  CompactQueryPreview,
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

function rankCandidates(
  result: CompactQueryPreview,
  { filePaths, symbols, exactSymbols }: CompactQueryCandidates,
  query: string,
): FileHit[] {
  const files = new Map<string, RankedFile>();

  function addHits(hits: readonly CompactQueryHit[], weight: number, displayLines = false) {
    const seen = new Set<string>();
    for (const hit of hits) {
      const { filePath, name, startLine } = hit;
      if (!filePath) continue;
      const line =
        typeof startLine === 'number' &&
        Number.isSafeInteger(startLine) &&
        startLine >= Number(displayLines)
          ? displayLines
            ? toZeroBasedLine(startLine)
            : startLine
          : undefined;
      const isFile = !name || hit.type === 'File';
      const symbolKey = hit.id ?? JSON.stringify([name, line]);
      const key = JSON.stringify([filePath, isFile ? null : symbolKey]);
      if (seen.has(key)) continue;
      seen.add(key);
      const rankScore = weight / (60 + seen.size);
      let file = files.get(filePath);
      if (!file) {
        file = { rankScore: 0, fileHit: { filePath }, symbols: new Map() };
        files.set(filePath, file);
      }
      if (isFile) {
        file.rankScore += rankScore;
        if (name || line !== undefined) file.fileHit = { filePath, name, startLine: line };
      } else {
        const symbol = file.symbols.get(symbolKey);
        if (symbol) symbol.rankScore += rankScore;
        else file.symbols.set(symbolKey, { hit: { filePath, name, startLine: line }, rankScore });
      }
    }
  }

  // Score lexical rank separately from the best symbol in each file.
  addHits(
    filePaths.map((filePath) => ({ filePath })),
    16,
  );
  addHits(result.process_symbols ?? [], 18, true);
  addHits(result.definitions ?? [], 12, true);
  addHits(symbols, 12);
  addHits(exactSymbols, 16);

  const queryTerms = [...new Set(terms(query.slice(0, 4096)))];
  const wantsTests = queryTerms.some((term) => /^(?:tests?|testing|specs?|fixtures?)$/.test(term));
  const wantsDocs = queryTerms.some((term) =>
    /^(?:docs?|documentation|readme|guides?|markdown|mdx?)$/.test(term),
  );

  return [...files]
    .map(([filePath, file]) => {
      const stem = path.posix.basename(filePath, path.posix.extname(filePath));
      const stemTerms = terms(stem);
      const pathScore =
        termCoverage(queryTerms, terms(filePath)) * 0.5 + termCoverage(queryTerms, stemTerms);
      let best = file.fileHit;
      let symbolScore = 0;
      for (const { hit, rankScore } of file.symbols.values()) {
        const score = termCoverage(queryTerms, terms(hit.name)) + rankScore;
        if (score > symbolScore) {
          symbolScore = score;
          best = hit;
        }
      }
      const isDoc =
        isIndexedDocumentationPath(filePath) ||
        /(?:^|\/)docs?\//i.test(filePath) ||
        /^readme$/i.test(stem);
      const isTest = isTestFilePath(filePath);
      const penalty = (!wantsTests && isTest) || (!wantsDocs && isDoc) ? 0.5 : 1;
      const intentScore = (wantsTests && isTest) || (wantsDocs && isDoc) ? 0.5 : 0;
      return {
        hit: { ...best, startLine: toDisplayLine(best.startLine) },
        score: (pathScore + file.rankScore + symbolScore + intentScore) * penalty,
      };
    })
    .sort((a, b) => b.score - a.score || compareCodeUnits(a.hit.filePath, b.hit.filePath))
    .map(({ hit }) => hit);
}

function singleLine(value: string): string {
  return formatPathForTerminal(value).replace(/[\u2028\u2029]/g, (ch) =>
    ch === '\u2028' ? String.raw`\u2028` : String.raw`\u2029`,
  );
}

/** The file limit applies after candidates have been gathered and ranked. */
function filePointers(hits: CompactQueryHit[], root: string, limit: number, cwd: string): string[] {
  const fromRoot = path.relative(root, cwd);
  const outside =
    fromRoot === '..' || fromRoot.startsWith('..' + path.sep) || path.isAbsolute(fromRoot);
  const seen = new Set<string>();
  const pointers: string[] = [];
  for (const hit of hits) {
    if (pointers.length >= limit) break;
    if (!hit.filePath || path.win32.isAbsolute(hit.filePath)) continue;
    const absolute = path.resolve(root, hit.filePath);
    const relative = path.relative(root, absolute);
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative) ||
      seen.has(relative)
    )
      continue;
    seen.add(relative);
    const file = outside ? absolute : path.relative(cwd, absolute);
    const line = hit.startLine;
    const location = line && Number.isSafeInteger(line) && line > 0 ? ':' + line : '';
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
  if (result.partial) lines.push(t('tool.query.partial'));
  if (result.warning) lines.push(singleLine(result.warning));
  if (result.staleness && result.staleness.status !== 'current') {
    lines.push(singleLine(result.staleness.hint || result.staleness.status));
  }
  return [...lines, ...(pointers.length ? pointers : [t('tool.query.empty')])].join('\n');
}
