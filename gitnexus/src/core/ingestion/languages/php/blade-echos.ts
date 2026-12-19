/**
 * Blade's echo compiler as `ComponentTagCompiler::compileAttributeEchos` runs it
 * on an attribute value (illuminate/view v13.45.0): `{!! x !!}`, `{{{ x }}}` and
 * `{{ x }}` become `<?php echo … ?>` blocks, the single quotes outside PHP are
 * escaped, and the blocks turn into string concatenation. What the value then
 * holds decides where a quote opens or closes, so what a later directive sees.
 */

import { skipSpaces, isSpace } from './pcre-space.js';
import { mapInlineHtml } from './php-inline-html.js';

interface EchoTags {
  open: string;
  close: string;
  /** What the echo becomes, given the expression inside it. */
  echo: (expression: string) => string;
  /** Whether an `@` before the opening tag keeps the whole echo as text, `@` too. */
  keepsAt: boolean;
}

/** `Str::INVISIBLE_CHARACTERS`, which `Str::trim` strips besides whitespace. */
const INVISIBLE_CHARACTERS = new Set(
  [
    0x0009, 0x0020, 0x00a0, 0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e, 0x2000,
    0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x200b, 0x200c,
    0x200d, 0x200e, 0x200f, 0x202f, 0x205f, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x2065, 0x206a,
    0x206b, 0x206c, 0x206d, 0x206e, 0x206f, 0x3000, 0x2800, 0x3164, 0xfeff, 0xffa0, 0x1d159,
    0x1d173, 0x1d174, 0x1d175, 0x1d176, 0x1d177, 0x1d178, 0x1d179, 0x1d17a, 0xe0020,
  ].map((code) => String.fromCodePoint(code)),
);

/**
 * Whether `Str::trim` strips this character: its `/u` pattern's `\s` (PHP sets
 * UCP with `u`, so Unicode separators and tab, LF, VT, FF, CR: JavaScript's
 * `\s` without U+FEFF, which the invisible list holds anyway, and with U+0085
 * added, which PCRE counts as white space and JavaScript does not), `\0`, and
 * `Str::INVISIBLE_CHARACTERS`.
 */
const isTrimmed = (char: string): boolean =>
  /^\s$/u.test(char) || char === '\u0085' || char === '\0' || INVISIBLE_CHARACTERS.has(char);

/** `Str::trim` with no character list, code point by code point. */
const laravelTrim = (value: string): string => {
  const chars = [...value];
  let from = 0;
  let to = chars.length;
  while (from < to && isTrimmed(chars[from])) from++;
  while (to > from && isTrimmed(chars[to - 1])) to--;
  return chars.slice(from, to).join('');
};

/** `wrapInEchoHandler`: the expression trimmed, and cut at its last `;` when it ends with one. */
const expressionOf = (content: string): string => {
  // Laravel tests the original capture for a final semicolon before trimming.
  const trimmed = laravelTrim(content);
  return content.endsWith(';') ? trimmed.slice(0, trimmed.lastIndexOf(';')) : trimmed;
};

// In the order `compileEchos` runs them.
const ECHO_TAGS: readonly EchoTags[] = [
  { open: '{!!', close: '!!}', echo: expressionOf, keepsAt: false },
  { open: '{{{', close: '}}}', echo: (c) => `e(${expressionOf(c)})`, keepsAt: true },
  { open: '{{', close: '}}', echo: (c) => `e(${expressionOf(c)})`, keepsAt: false },
];

interface EchoMatch {
  /** Where the match starts: at the `@` of an escaped echo. */
  start: number;
  end: number;
  escaped: boolean;
  expression: string;
  /** The line break the pattern takes along, which the echo repeats. */
  newline: string;
}

const lineBreakAt = (text: string, at: number): string => {
  if (text.startsWith('\r\n', at)) return '\r\n';
  return text.startsWith('\n', at) ? '\n' : '';
};

/**
 * The echo that `(@)?OPEN\s*(.+?)\s*CLOSE(\r?\n)?` (flag `s`) matches at the
 * OPEN at `at`, or null. The expression runs from after the whitespace to the
 * first CLOSE that has something before it (a whitespace character is given
 * back when that is all there is). It is found with `indexOf`, since the
 * pattern itself backtracks; `lastClose` says whether a CLOSE is left at all.
 */
const matchEcho = (
  text: string,
  { open, close }: EchoTags,
  at: number,
  last: number,
  lastClose: number,
): EchoMatch | null => {
  const bodyStart = at + open.length;
  const from = skipSpaces(text, bodyStart);
  let closeAt = lastClose < from + 1 ? -1 : text.indexOf(close, from + 1);
  let contentStart = from;
  if (closeAt === -1 && from > bodyStart && text.startsWith(close, from)) {
    closeAt = from;
    contentStart = from - 1;
  }
  if (closeAt === -1) return null;
  let contentEnd = closeAt;
  while (contentEnd > contentStart + 1 && isSpace(text[contentEnd - 1])) contentEnd--;
  const newline = lineBreakAt(text, closeAt + close.length);
  const escaped = at > last && text[at - 1] === '@';
  return {
    start: escaped ? at - 1 : at,
    end: closeAt + close.length + newline.length,
    escaped,
    expression: text.slice(contentStart, contentEnd),
    newline,
  };
};

/** One pass of the echo compiler over `text` for one kind of tag. */
const compileEchoTags = (text: string, tags: EchoTags): string => {
  const lastClose = text.lastIndexOf(tags.close);
  let out = '';
  let last = 0;
  for (let at = text.indexOf(tags.open); at !== -1; at = text.indexOf(tags.open, at + 1)) {
    if (at < last) continue;
    const echo = matchEcho(text, tags, at, last, lastClose);
    if (echo === null) break;
    const whole = text.slice(echo.start, echo.end);
    const kept = tags.keepsAt ? whole : whole.slice(1);
    const compiled = `<?php echo ${tags.echo(echo.expression)}; ?>${echo.newline}${echo.newline}`;
    out += text.slice(last, echo.start) + (echo.escaped ? kept : compiled);
    last = echo.end;
  }
  return out + text.slice(last);
};

/** `compileAttributeEchos`: the value as the text between the quotes of its `'name' => '…'`. */
export const compileAttributeEchos = (value: string): string => {
  let compiled = value;
  for (const tags of ECHO_TAGS) compiled = compileEchoTags(compiled, tags);
  // ComponentTagCompiler applies both substitutions globally, including existing PHP.
  return mapInlineHtml(compiled, (html) => html.replaceAll("'", String.raw`\'`))
    .replaceAll('<?php echo ', "'.")
    .replaceAll('; ?>', ".'");
};
