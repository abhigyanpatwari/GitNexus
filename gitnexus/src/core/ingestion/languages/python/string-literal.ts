import type Parser from 'tree-sitter';

type LiteralOptions = { allowFormatted?: boolean; preserveUnknownEscapes?: boolean };

/** Decode only source-proven strings; interpolation and named escapes stay unknown. */
export function pythonStringLiteral(node: Parser.SyntaxNode): string | undefined {
  return readLiteral(node);
}

/** Route paths can also be f-strings when no expression needs evaluating. */
export function pythonRouteStringLiteral(node: Parser.SyntaxNode): string | undefined {
  return readLiteral(node, { allowFormatted: true, preserveUnknownEscapes: true });
}

function readLiteral(node: Parser.SyntaxNode, options: LiteralOptions = {}): string | undefined {
  if (node.hasError) return undefined;
  if (node.type !== 'concatenated_string') return readString(node, options);
  let value = '';
  for (const child of node.namedChildren) {
    if (child.type === 'comment') continue;
    const part = readString(child, options);
    if (part === undefined) return undefined;
    value += part;
  }
  return value;
}

function readString(
  node: Parser.SyntaxNode,
  { allowFormatted, preserveUnknownEscapes }: LiteralOptions,
): string | undefined {
  if (node.type !== 'string') return undefined;
  const start = /^([ru]|r?f|fr)?("""|'''|"|')/i.exec(node.text);
  const delimiter = start?.[2];
  if (!start || !delimiter || !node.text.endsWith(delimiter)) return undefined;
  const prefix = start[1]?.toLowerCase() ?? '';
  let body = node.text.slice(start[0].length, -delimiter.length);
  if (prefix.includes('f')) {
    if (!allowFormatted || node.namedChildren.some((part) => part.type === 'interpolation')) return;
    body = body.replaceAll('{{', '{').replaceAll('}}', '}');
  }
  return prefix.includes('r') ? body : decodeEscapes(body, preserveUnknownEscapes);
}

function numericEscape(body: string, cursor: number) {
  const escape = body[cursor];
  if (/[0-7]/.test(escape)) {
    const digits = /^[0-7]{1,3}/.exec(body.slice(cursor))?.[0];
    if (!digits) return;
    return { code: Number.parseInt(digits, 8), end: cursor + digits.length - 1 };
  }
  const widths: Readonly<Record<string, number>> = { x: 2, u: 4, U: 8 };
  const width = widths[escape];
  if (width === undefined) return;
  const digits = body.slice(cursor + 1, cursor + 1 + width);
  if (digits.length !== width || !/^[\da-f]+$/i.test(digits)) return;
  const code = Number.parseInt(digits, 16);
  if (code <= 0x10ffff) return { code, end: cursor + width };
}

function extendedEscape(body: string, cursor: number, preserveUnknownEscapes: boolean) {
  const numeric = numericEscape(body, cursor);
  if (numeric) return { text: String.fromCodePoint(numeric.code), end: numeric.end };
  // Python retains both characters in an unknown escape. Truncated numeric
  // escapes are invalid, and a named Unicode escape needs a name database.
  const escape = body[cursor];
  if (preserveUnknownEscapes && !/[xuUN]/.test(escape)) return { text: '\\' + escape, end: cursor };
}

function decodeEscapes(body: string, preserveUnknownEscapes = false): string | undefined {
  const escapes: Readonly<Record<string, string>> = {
    '\n': '',
    '\\': '\\',
    "'": "'",
    '"': '"',
    a: '\x07',
    b: '\b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
    v: '\v',
  };
  let value = '';
  let cursor = 0;
  while (cursor < body.length) {
    const token = body.charAt(cursor);
    cursor++;
    if (token !== '\\') {
      value += token;
      continue;
    }
    const escape = body[cursor];
    if (escape === undefined) return undefined;
    if (escape === '\r') {
      cursor += body[cursor + 1] === '\n' ? 2 : 1;
      continue;
    }
    if (escapes[escape] !== undefined) {
      value += escapes[escape];
      cursor++;
      continue;
    }
    const decoded = extendedEscape(body, cursor, preserveUnknownEscapes);
    if (!decoded) return undefined;
    value += decoded.text;
    cursor = decoded.end + 1;
  }
  return value;
}
