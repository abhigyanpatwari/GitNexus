import { isIndexedDocumentationPath } from '../core/ingestion/utils/documentation-path.js';
import { isTestFilePath } from '../core/ingestion/utils/test-file-path.js';
import { toDisplayLine } from '../mcp/local/line-display.js';

export interface Pointer {
  filePath: string;
  name?: string;
  startLine?: number;
}

export interface Candidates {
  stock: Pointer[];
  lexical: Pointer[];
  symbols: Pointer[];
  exact: Pointer[];
}

function terms(value: string): string[] {
  return (
    value
      .replace(/(\p{Ll}|\d)(\p{Lu})/gu, '$1 $2')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function matchScore(needle: string[], value: string) {
  const words = terms(value);
  const unique = new Set(words);
  const overlap = needle.filter((word) => unique.has(word)).length;
  const compound = needle.length && needle.join('') === words.join('');
  return overlap + (compound ? 3 : 0);
}

const categories = [
  { matches: isTestFilePath, terms: new Set(['test', 'tests', 'testing', 'spec', 'specs']) },
  {
    matches: isIndexedDocumentationPath,
    terms: new Set(['docs', 'doc', 'documentation', 'readme', 'markdown', 'md', 'mdx']),
  },
];

function pathScore(needle: string[], path: string) {
  const words = terms(path);
  const penalty = categories.some(
    (group) =>
      (group.matches(path) || words.some((word) => group.terms.has(word))) &&
      !needle.some((word) => group.terms.has(word)),
  );
  return matchScore(needle, path) - (penalty ? 3 : 0);
}

interface ScoredFile {
  score: number;
  best: number;
  pointer: Pointer;
}

function considerSymbol(file: ScoredFile, row: Pointer, needle: string[], index: number) {
  const { filePath, name, startLine } = row;
  if (!name) return;
  if (startLine == null || startLine < 0) {
    if (!file.pointer.name) file.pointer = { filePath, name };
    return;
  }
  const score = matchScore(needle, name) + 1 / (index + 2);
  if (score > file.best) {
    file.best = score;
    file.pointer = { filePath, name, startLine: toDisplayLine(startLine) };
  }
}

// One vote per source and path: a file with many matching symbols shouldn't
// crowd out other files. Choose the strongest location independently.
export function rankFiles(
  query: string,
  candidates: Candidates,
  limit: number,
  rank = true,
): Pointer[] {
  const needle = terms(query).slice(0, 32);
  const files = new Map<string, ScoredFile>();
  for (const source of [
    candidates.stock,
    candidates.lexical,
    candidates.symbols,
    candidates.exact,
  ]) {
    const seen = new Set<string>();
    for (const [index, row] of source.entries()) {
      const { filePath } = row;
      if (!filePath) continue;
      const file = files.get(filePath) ?? {
        score: pathScore(needle, filePath),
        best: -1,
        pointer: { filePath },
      };
      if (!seen.has(filePath)) {
        file.score += 6 / (6 + seen.size);
        seen.add(filePath);
      }
      considerSymbol(file, row, needle, index);
      files.set(filePath, file);
    }
  }
  const results = [...files.values()];
  if (rank) results.sort((a, b) => b.score + b.best - (a.score + a.best));
  // Stock hits may point inside a semantic chunk. Lookup order is unrelated
  // to the ranking above; use only unambiguous declarations for navigation.
  return results.slice(0, limit).map(({ pointer }) => {
    if (!pointer.name) return pointer;
    const declarations = candidates.exact.filter(
      (row) => row.filePath === pointer.filePath && row.name === pointer.name,
    );
    const line = declarations.length === 1 ? declarations[0].startLine : undefined;
    return line == null || line < 0 ? pointer : { ...pointer, startLine: toDisplayLine(line) };
  });
}

export function stockPointers(result: {
  process_symbols?: Pointer[];
  definitions?: Pointer[];
}): Pointer[] {
  return [...(result.process_symbols ?? []), ...(result.definitions ?? [])].map(
    ({ filePath, name, startLine }) => ({
      filePath,
      name,
      startLine: startLine == null ? undefined : startLine - 1,
    }),
  );
}
