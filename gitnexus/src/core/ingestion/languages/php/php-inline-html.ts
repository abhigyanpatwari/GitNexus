/**
 * Where PHP code sits inside a text: the stretches of inline HTML around raw
 * `<?php … ?>` / `<?= … ?>` sections, as PHP's own tokenizer splits them
 * (`T_INLINE_HTML` tokens), with the quoted strings, heredocs and comments in
 * which a `?>` does not end a section.
 */

/** Opens a raw PHP section, which ends at its closing `?>` (see `rawPhpEnd`). */
const RAW_PHP_OPEN_RE = /<\?(?:php\b|=)/g;

/** Index just past the string that the delimiter at `i` opens, with `\\` escaping one character. */
const skipDelimited = (text: string, i: number): number => {
  const quote = text[i];
  let j = i + 1;
  while (j < text.length && text[j] !== quote) j += text[j] === '\\' ? 2 : 1;
  return Math.min(j + 1, text.length);
};

/** Index just past a quoted string starting at `i`, or -1 when no quote starts there. */
export const skipQuoted = (text: string, i: number): number =>
  text[i] === "'" || text[i] === '"' ? skipDelimited(text, i) : -1;

/**
 * Index just past a backtick (shell-execution) string starting at `i`, or -1
 * when none starts there. PHP lexes it like a double-quoted string, so a `?>`
 * inside it does not end the section.
 */
const skipBacktick = (text: string, i: number): number =>
  text[i] === '`' ? skipDelimited(text, i) : -1;

/** A heredoc (`<<<EOT`, `<<<"EOT"`) or nowdoc (`<<<'EOT'`) opener, matched at one position. */
const HEREDOC_OPEN_RE = /<<<[ \t]*(['"]?)([A-Za-z_\x80-\uffff][\w\x80-\uffff]*)\1\r?\n/y;

/** A character that can continue a PHP label. */
const LABEL_CHAR_RE = /[\w\x80-\uffff]/;

/**
 * Index just past the first line, from `from` on, that starts (after spaces
 * or tabs) with `label` not followed by another label character; the end of
 * the text when there is none.
 */
const closingLabelEnd = (text: string, from: number, label: string): number => {
  let line = from;
  while (line < text.length) {
    let j = line;
    while (text[j] === ' ' || text[j] === '\t') j++;
    const after = j + label.length;
    if (text.startsWith(label, j) && !LABEL_CHAR_RE.test(text[after] ?? '')) return after;
    const newline = text.indexOf('\n', j);
    if (newline === -1) return text.length;
    line = newline + 1;
  }
  return text.length;
};

/**
 * Index just past a heredoc or nowdoc string starting at `i`, or -1 when none
 * starts there. Its body is literal text, `?>` and quotes included, up to the
 * line that starts with the closing label (indented since PHP 7.3); unclosed,
 * it runs to the end of the text.
 */
const skipHeredoc = (text: string, i: number): number => {
  HEREDOC_OPEN_RE.lastIndex = i;
  const open = HEREDOC_OPEN_RE.exec(text);
  if (open === null) return -1;
  return closingLabelEnd(text, HEREDOC_OPEN_RE.lastIndex, open[2]);
};

/**
 * Index of the end of a `//` or `#` line comment starting at `i` (its newline,
 * or the `?>` that also ends it), or -1 when none starts there. `#[` opens a
 * PHP 8 attribute, not a comment.
 */
const skipLineComment = (text: string, i: number): number => {
  const isComment = text.startsWith('//', i) || (text[i] === '#' && text[i + 1] !== '[');
  if (!isComment) return -1;
  const newline = text.indexOf('\n', i);
  const tag = text.indexOf('?>', i);
  const ends = [newline, tag].filter((index) => index !== -1);
  return ends.length === 0 ? text.length : Math.min(...ends);
};

/**
 * Index just past the PHP literal or comment starting at `i` that can hold
 * a `?>` which does not end the section (a quoted or backtick string, heredoc, nowdoc or
 * block comment), or the end of a line comment; -1 when none starts there.
 */
const skipPhpLiteral = (text: string, i: number): number => {
  const quoted = skipQuoted(text, i);
  if (quoted !== -1) return quoted;
  const shell = skipBacktick(text, i);
  if (shell !== -1) return shell;
  const heredoc = skipHeredoc(text, i);
  if (heredoc !== -1) return heredoc;
  return skipLineComment(text, i);
};

/**
 * Index just past the `?>` that closes a raw PHP section whose code starts
 * at `start`, or the end of the text. A `?>` inside a quoted string, a
 * heredoc or nowdoc, or a block comment does not close it; PHP ends line
 * comments at `?>` too.
 */
const rawPhpEnd = (text: string, start: number): number => {
  let i = start;
  while (i < text.length) {
    const literal = skipPhpLiteral(text, i);
    if (literal !== -1) {
      i = literal;
    } else if (text.startsWith('/*', i)) {
      const close = text.indexOf('*/', i + 2);
      i = close === -1 ? text.length : close + 2;
    } else if (text.startsWith('?>', i)) {
      return i + 2;
    } else {
      i++;
    }
  }
  return text.length;
};

/** A stretch of inline HTML and the raw PHP section after it (empty after the last one). */
const sections = (text: string): { html: string; php: string }[] => {
  const found: { html: string; php: string }[] = [];
  let last = 0;
  for (const match of text.matchAll(RAW_PHP_OPEN_RE)) {
    if (match.index < last) continue;
    const end = rawPhpEnd(text, match.index + match[0].length);
    found.push({ html: text.slice(last, match.index), php: text.slice(match.index, end) });
    last = end;
  }
  found.push({ html: text.slice(last), php: '' });
  return found;
};

/**
 * The stretches of inline HTML between raw `<?php … ?>` / `<?= … ?>` sections:
 * Blade compiles directives in each one separately (`T_INLINE_HTML` tokens).
 */
export const inlineHtmlSegments = (text: string): string[] => sections(text).map((s) => s.html);

/** `text` with `change` applied to each stretch of inline HTML and the PHP left as it is. */
export const mapInlineHtml = (text: string, change: (html: string) => string): string =>
  sections(text)
    .map((s) => change(s.html) + s.php)
    .join('');
