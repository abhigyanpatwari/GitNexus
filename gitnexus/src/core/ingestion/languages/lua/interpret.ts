/**
 * Lua import interpretation (RFC #909).
 *
 * `require("a.b.c")` loads the module and (conventionally) returns its table.
 * Two forms:
 *   - `local X = require("a.b.c")`: emits a `namespace` ParsedImport so the
 *     IMPORTS edge materializes AND `X.foo()` member calls resolve across files
 *     (collectNamespaceTargets registers `X → target file`; Case 1 of the
 *     receiver-bound-calls pass links `X.foo()` to the target's `foo`).
 *   - bare `require("a.b.c")` (side-effect, no binding): emits `wildcard`; the
 *     IMPORTS edge materializes but no receiver is bound.
 *
 * `importedName` is the last dot-segment of the module path (e.g. `util` for
 * `lib.util`) — used by finalize to bind the target's self-named export when
 * present; harmless when the module returns an unnamed table.
 *
 * Local callable values and callback arguments are handled by the Lua capture
 * provider; receiver aliases that depend on table shape remain conservative.
 */
import type { CaptureMatch, ParsedImport } from 'gitnexus-shared';

const LUA_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  '"': '"',
  "'": "'",
};

function pushUtf8Bytes(bytes: number[], text: string): void {
  for (const byte of Buffer.from(text, 'utf8')) {
    bytes.push(byte);
  }
}

/**
 * Decode a Lua short-string body (inside `"..."` or `'...'`) per the Lua
 * reference manual §3.1: simple escapes, escaped newlines, `\z` whitespace
 * skipping, raw-byte `\xXX` / `\ddd`, and `\u{XXX}` Unicode escapes.
 *
 * Byte escapes accumulate into a single byte buffer before UTF-8 decoding so
 * multi-byte UTF-8 sequences such as `\195\169` or `\xc3\xa9` decode to `é`
 * instead of Latin-1 mojibake.
 */
function decodeLuaShortString(body: string): string {
  const bytes: number[] = [];
  let textStart = 0;
  const flushText = (end: number): void => {
    if (end > textStart) {
      pushUtf8Bytes(bytes, body.slice(textStart, end));
    }
  };
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\' || i + 1 >= body.length) continue;
    flushText(i);
    const next = body[i + 1];
    if (next in LUA_SIMPLE_ESCAPES) {
      pushUtf8Bytes(bytes, LUA_SIMPLE_ESCAPES[next]);
      i += 1;
      textStart = i + 1;
      continue;
    }
    if (next === '\r' || next === '\n') {
      // Escaped newline (CRLF, LFCR, LF, or CR) produces a single LF.
      bytes.push(0x0a);
      if (
        i + 2 < body.length &&
        ((next === '\r' && body[i + 2] === '\n') || (next === '\n' && body[i + 2] === '\r'))
      ) {
        i += 2;
      } else {
        i += 1;
      }
      textStart = i + 1;
      continue;
    }
    if (next === 'z') {
      // \z skips the following span of whitespace characters (including newlines).
      let j = i + 2;
      while (j < body.length && /[ \t\r\n\f\v]/.test(body[j])) j++;
      i = j - 1;
      textStart = i + 1;
      continue;
    }
    if (next === 'x' && i + 3 < body.length) {
      const hex = body.slice(i + 2, i + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 3;
        textStart = i + 1;
        continue;
      }
    }
    if (next === 'u' && body[i + 2] === '{') {
      const close = body.indexOf('}', i + 3);
      if (close > i + 3) {
        const hex = body.slice(i + 3, close);
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const codePoint = parseInt(hex, 16);
          if (codePoint <= 0x10ffff) {
            pushUtf8Bytes(bytes, String.fromCodePoint(codePoint));
            i = close;
            textStart = i + 1;
            continue;
          }
        }
      }
    }
    if (next >= '0' && next <= '9') {
      let end = i + 2;
      while (end < body.length && end < i + 4 && body[end] >= '0' && body[end] <= '9') {
        end++;
      }
      const value = parseInt(body.slice(i + 1, end), 10);
      if (value <= 255) {
        bytes.push(value);
        i = end - 1;
        textStart = i + 1;
        continue;
      }
    }
    // Fallback for unrecognized escape sequences: preserve the escaped code point.
    const cp = body.codePointAt(i + 1);
    const ch = cp !== undefined ? String.fromCodePoint(cp) : next;
    pushUtf8Bytes(bytes, ch);
    i += ch.length;
    textStart = i + 1;
  }
  flushText(body.length);
  return Buffer.from(bytes).toString('utf8');
}

export function stripLuaString(s: string): string {
  const long = s.match(/^\[(=*)\[([\s\S]*)\]\1\]$/);
  if (long) {
    // Lua long-bracket strings discard a single immediate leading newline
    // (\r\n, \n\r, \n, or \r) after the opening delimiter (Lua §3.1).
    return long[2].replace(/^(?:\r\n|\n\r|\n|\r)/, '');
  }
  const quoted = s.match(/^(["'])([\s\S]*)\1$/);
  if (quoted) {
    return decodeLuaShortString(quoted[2]);
  }
  return s;
}

export function interpretLuaImport(captures: CaptureMatch): ParsedImport | null {
  const source = captures['@import.source']?.text;
  if (source === undefined) return null;
  const targetRaw = stripLuaString(source);
  if (!targetRaw) return null;
  const localName = captures['@import.localName']?.text;
  if (localName) {
    const segments = targetRaw.split('.').filter(Boolean);
    const importedName = segments[segments.length - 1] ?? localName;
    return { kind: 'namespace', localName, importedName, targetRaw };
  }
  return { kind: 'wildcard', targetRaw };
}
