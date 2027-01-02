/** The web agent needs paths up to 4,096 characters and IDs built from those paths. */
const MAX_VALUE_LENGTH = 5_000;
export const MAX_RESULT_LENGTH = 40_000;

// In expressions like collect(n.content), ignore variable names such as text.id.
const TEXT_FIELD = /\b(content|description|text)\b(?!\.)/i;

function cut(value: string, limit: number): string {
  if (value.length <= limit) return value;
  if (limit <= 3) return '...'.slice(0, limit);
  return value.slice(0, limit - 3) + '...';
}

export const shortenValue = (field: string, value: string, textLimit: number): string =>
  cut(value, TEXT_FIELD.test(field) ? textLimit : MAX_VALUE_LENGTH);

// Keep JSON parseable and avoid introducing Markdown columns or extra rows.
const escapePipes = (json: string) => json.replaceAll('|', String.raw`\u007c`);
const tableText = (text: string) =>
  /[|\\\r\n]/.test(text) ? escapePipes(JSON.stringify(text)) : text;

type ListCell = { items: string[]; count: number; length: number };
type Cell = string | ListCell | { json: string; length: number };

function jsonCell(json: string): Cell {
  return { json, length: json.length };
}

function formatCell(column: string, value: unknown): Cell {
  if (value == null) return '';
  // Bare aliases and mixed expressions like [n.filePath, n.content] do
  // not tell us that every string in the column is source text.
  const field = column.includes('.') && !column.includes(',') ? column : '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (
    typeof value === 'string' ||
    typeof value === 'bigint' ||
    typeof value === 'symbol' ||
    typeof value === 'function'
  ) {
    const text = shortenValue(field, String(value), 60);
    const escaped = tableText(text);
    return text === escaped ? text : jsonCell(escaped);
  }

  const encode = (entry: unknown) =>
    escapePipes(
      JSON.stringify(entry, (key, item) => {
        if (typeof item !== 'string') return item;
        return shortenValue(/^\d*$/.test(key) ? field : key, item, 200);
      }) ?? 'null',
    );
  if (!Array.isArray(value)) return jsonCell(encode(value));

  // No later entry can fit once this prefix alone exceeds the entire answer.
  const items: string[] = [];
  let length = 2; // brackets
  for (const entry of value) {
    const json = encode(entry);
    length += json.length + (items.length ? 1 : 0);
    if (length > MAX_RESULT_LENGTH) break;
    items.push(json);
  }
  return { items, count: value.length, length };
}

const listNote = (count: number) => `"... (${count} more)"`;

function renderCell(cell: Cell, limit: number): string {
  if (typeof cell === 'string') return cut(cell, limit);
  if ('json' in cell) {
    if (cell.length <= limit) return cell.json;
    return limit >= 5 ? '"..."' : cut('...', limit);
  }
  if (cell.length <= limit) return '[' + cell.items.join(',') + ']';

  const kept: string[] = [];
  let length = 2;
  for (const item of cell.items) {
    const note = listNote(cell.count - kept.length - 1);
    if (length + item.length + 1 + note.length > limit) break;
    kept.push(item);
    length += item.length + 1;
  }
  const note = listNote(cell.count - kept.length);
  if (length + note.length > limit) return cut('...', limit);
  return '[' + [...kept, note].join(',') + ']';
}

// Short columns give their unused share to longer ones, e.g. a path beside a large list.
function cellLimit(lengths: number[], available: number): number {
  lengths.sort((a, b) => a - b);
  for (const [i, length] of lengths.entries()) {
    const share = Math.floor(available / (lengths.length - i));
    if (length >= share) return share;
    available -= length;
  }
  return MAX_RESULT_LENGTH;
}

const isList = (cell: Cell): cell is ListCell => typeof cell !== 'string' && 'items' in cell;

function fitFirstRow(cells: Cell[], available: number): string[] {
  // Keep even long, escaped scalar IDs intact if the lists can absorb the cut.
  const lists = cells.filter(isList);
  const remaining = cells.reduce(
    (left, cell) => (isList(cell) ? left : left - cell.length),
    available,
  );
  const minimum = lists.reduce(
    (sum, cell) => sum + Math.min(cell.length, 2 + listNote(cell.count).length),
    0,
  );
  const trimListsOnly = lists.length > 0 && remaining >= minimum;
  const trimmed = trimListsOnly ? lists : cells;
  const limit = cellLimit(
    trimmed.map((cell) => cell.length),
    trimListsOnly ? remaining : available,
  );
  return cells.map((cell) =>
    renderCell(cell, trimListsOnly && !isList(cell) ? cell.length : limit),
  );
}

const formatRow = (cells: string[]): string => `| ${cells.join(' | ')} |`;

/** Only the first row can be shortened. Stop at the first later row that cannot fit. */
export function fitRows(rows: Iterable<Cell[]>, budget = MAX_RESULT_LENGTH): string[] {
  const lines: string[] = [];
  for (const cells of rows) {
    const available = budget - (3 * cells.length + 1); // table separators
    if (available < 0) break;
    const fits = cells.reduce((sum, cell) => sum + cell.length, 0) <= available;
    if (!fits && lines.length > 0) break;
    // Whole entries or a JSON placeholder can leave room for later rows.
    const values = fits
      ? cells.map((cell) => renderCell(cell, available))
      : fitFirstRow(cells, available);
    const line = formatRow(values);
    lines.push(line);
    budget -= line.length + 1; // newline before the next row
    if (budget <= 0) break;
  }
  return lines;
}

export function formatCypherTable(results: Record<string, unknown>[], columns: string[]): string {
  const header = formatRow(columns.map(tableText));
  const separator = `|${columns.map(() => '---').join('|')}|`;
  const summary = `**${results.length} results:**\n\n`;
  const heading = `${summary}${header}\n${separator}\n`;
  function notice(n: number): string {
    if (!n) return '';
    return `\n\n_(${n} more row${n === 1 ? '' : 's'})_`;
  }
  const budget = MAX_RESULT_LENGTH - heading.length - notice(results.length - 1).length;
  if (budget < 4 * columns.length + 1)
    return summary + 'Result columns too wide. Return fewer columns or use shorter aliases.';

  function* rows() {
    for (const row of results.slice(0, 50)) yield columns.map((col) => formatCell(col, row[col]));
  }
  const lines = fitRows(rows(), budget);
  return heading + lines.join('\n') + notice(results.length - lines.length);
}
