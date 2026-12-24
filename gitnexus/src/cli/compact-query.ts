import path from 'node:path';
import type { CompactQueryPreview } from '../mcp/local/compact-query-ranking.js';
import { formatPathForTerminal } from './format-path.js';
import { t } from './i18n/index.js';

function singleLine(value: string): string {
  return formatPathForTerminal(value).replace(/[\u2028\u2029]/g, (ch) =>
    ch === '\u2028' ? String.raw`\u2028` : String.raw`\u2029`,
  );
}

/** Preserve the selected pointer order and display lines. */
function filePointers(
  result: CompactQueryPreview,
  root: string,
  limit: number,
  cwd: string,
): string[] {
  const fromRoot = path.relative(root, cwd);
  const outside =
    fromRoot === '..' || fromRoot.startsWith('..' + path.sep) || path.isAbsolute(fromRoot);
  const seen = new Set<string>();
  const pointers: string[] = [];
  const hits = result.compact_files ?? [
    ...(result.process_symbols ?? []),
    ...(result.definitions ?? []),
  ];
  for (const hit of hits) {
    if (pointers.length >= limit) break;
    if (!hit.filePath || seen.has(hit.filePath)) continue;
    seen.add(hit.filePath);
    const absolute = path.resolve(root, hit.filePath);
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
): string {
  const pointers = filePointers(result, root, limit, cwd);
  const lines: string[] = [];
  if (result.partial) lines.push(t('tool.query.partial'));
  if (result.warning) lines.push(singleLine(result.warning));
  if (result.staleness && result.staleness.status !== 'current') {
    lines.push(singleLine(result.staleness.hint || result.staleness.status));
  }
  return [...lines, ...(pointers.length ? pointers : [t('tool.query.empty')])].join('\n');
}
