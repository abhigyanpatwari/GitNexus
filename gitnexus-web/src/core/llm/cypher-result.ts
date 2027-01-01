/** Graph fields that hold source code or prose, also inside an expression such as `collect(n.content)`. */
const TEXT_FIELD = /\b(content|description|text)\b/i;

/** Far above the length of real IDs, names and file paths, which the agent needs in full. */
const MAX_VALUE_LENGTH = 1_000;

/** About 10,000 tokens, for all rows together. */
export const MAX_RESULT_LENGTH = 40_000;

const cut = (value: string, limit: number): string =>
  value.length > limit ? `${value.slice(0, limit - 3)}...` : value;

/** Shortens a value of a query result: known text fields to `textLimit`, others only when huge. */
export const shortenValue = (field: string, value: string, textLimit: number): string =>
  cut(value, TEXT_FIELD.test(field) ? textLimit : MAX_VALUE_LENGTH);

/** The first rows that fit into one answer. At least one row is kept, cut when necessary. */
export const fitRows = (rows: string[]): string[] => {
  let length = 0;
  const firstHidden = rows.findIndex((row) => (length += row.length) > MAX_RESULT_LENGTH);
  if (firstHidden === -1) return rows;
  return firstHidden === 0 ? [cut(rows[0], MAX_RESULT_LENGTH)] : rows.slice(0, firstHidden);
};
