import { NODE_TABLES } from 'gitnexus-shared';

const REFERENCE_FIELD = /^(id|name|filePath|\w+Id)$/;
const SOURCE_CODE_CHARACTER = /[\n;={}"'`<>|*?]/;

/**
 * Whether a value from the graph is an ID, a name or a file path. The agent needs those in
 * full for its next call, while source code and descriptions can be shortened.
 *
 * A query can rename a field or collect it into a list, so the value itself counts as well:
 * an ID starts with its node label, and a path has a slash and no character that is typical
 * of source code. A path with spaces must also end in a file extension.
 */
export const isGraphReference = (field: string, value: string): boolean => {
  if (REFERENCE_FIELD.test(field)) return true;
  const [label, rest] = value.split(':', 2);
  if (rest && !/^\s/.test(rest) && (NODE_TABLES as readonly string[]).includes(label)) return true;
  if (!value.includes('/') || SOURCE_CODE_CHARACTER.test(value)) return false;
  return !/\s/.test(value) || /\.\w+$/.test(value);
};
