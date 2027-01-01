import type Parser from 'tree-sitter';

/** Decode only source-proven strings; interpolation and named escapes stay unknown. */
export function pythonStringLiteral(node: Parser.SyntaxNode): string | undefined {
  return readLiteral(node, false);
}

/** Route paths can also be f-strings when no expression needs evaluating. */
export function pythonRouteStringLiteral(node: Parser.SyntaxNode): string | undefined {
  return readLiteral(node, true);
}

function readLiteral(node: Parser.SyntaxNode, allowFormatted: boolean): string | undefined {
  if (node.hasError) return undefined;
  if (node.type !== 'concatenated_string') return readString(node, allowFormatted);
  let value = '';
  for (const child of node.namedChildren) {
    if (child.type === 'comment') continue;
    const part = readString(child, allowFormatted);
    if (part === undefined) return undefined;
    value += part;
  }
  return value;
}

function readString(node: Parser.SyntaxNode, allowFormatted: boolean): string | undefined {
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
  return prefix.includes('r') ? body : decodeEscapes(body);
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

function decodeEscapes(body: string): string | undefined {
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
  for (let cursor = 0; cursor < body.length; cursor++) {
    const token = body.charAt(cursor);
    if (token !== '\\') {
      value += token;
      continue;
    }
    const escape = body[++cursor];
    if (escape === undefined) return undefined;
    if (escape === '\r') {
      if (body[cursor + 1] === '\n') cursor++;
      continue;
    }
    if (escapes[escape] !== undefined) {
      value += escapes[escape];
      continue;
    }
    const decoded = numericEscape(body, cursor);
    if (!decoded) return undefined;
    value += String.fromCodePoint(decoded.code);
    cursor = decoded.end;
  }
  return value;
}
