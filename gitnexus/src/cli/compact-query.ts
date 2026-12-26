import path from 'node:path';
import { formatPathForTerminal } from './format-path.js';
import { t } from './i18n/index.js';

interface QueryHit {
  filePath?: string;
  name?: string;
  startLine?: number;
}

interface QueryPreview {
  process_symbols?: QueryHit[];
  definitions?: QueryHit[];
  warning?: string;
  partial?: boolean;
  staleness?: { status: string; hint?: string };
}

function singleLine(value: string): string {
  return formatPathForTerminal(value).replace(/[\u2028\u2029]/g, (ch) =>
    ch === '\u2028' ? String.raw`\u2028` : String.raw`\u2029`,
  );
}

/** Preserve backend order and display lines. The file limit never changes retrieval. */
function filePointers(result: QueryPreview, root: string, limit: number, cwd: string): string[] {
  const fromRoot = path.relative(root, cwd);
  const outside =
    fromRoot === '..' || fromRoot.startsWith('..' + path.sep) || path.isAbsolute(fromRoot);
  const seen = new Set<string>();
  const pointers: string[] = [];
  for (const hit of [...(result.process_symbols ?? []), ...(result.definitions ?? [])]) {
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
  result: QueryPreview,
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
