/**
 * Graph fields that hold source code or prose, also inside an expression such as
 * `collect(n.content)`. A name before a dot is a variable, as in `text.id`.
 */
const TEXT_FIELD = /\b(content|description|text)\b(?!\.)/i;

/** The agent needs IDs and file paths in full. The server accepts paths of up to 4,096 characters. */
const MAX_VALUE_LENGTH = 5_000;

/** About 10,000 tokens, for all rows together. */
export const MAX_RESULT_LENGTH = 40_000;

const cut = (value: string, limit: number): string =>
  value.length > limit ? `${value.slice(0, limit - 3)}...` : value;

/** Shortens a value of a query result: known text fields to `textLimit`, others only when huge. */
export const shortenValue = (field: string, value: string, textLimit: number): string =>
  cut(value, TEXT_FIELD.test(field) ? textLimit : MAX_VALUE_LENGTH);

const formatRow = (cells: string[]): string => `| ${cells.join(' | ')} |`;

/**
 * Formats the first rows that fit into one answer. When the first row does not fit on its
 * own, its long cells are cut, so that every column is still there.
 */
export const fitRows = (rows: string[][]): string[] => {
  const lines: string[] = [];
  let length = 0;
  for (const cells of rows) {
    let line = formatRow(cells);
    if (lines.length === 0 && line.length > MAX_RESULT_LENGTH) {
      // Leaves space for the separators between the cells.
      const cellLimit = Math.floor(MAX_RESULT_LENGTH / cells.length) - 4;
      line = formatRow(cells.map((cell) => cut(cell, cellLimit)));
    }
    length += line.length;
    if (length > MAX_RESULT_LENGTH) break;
    lines.push(line);
  }
  return lines;
};
