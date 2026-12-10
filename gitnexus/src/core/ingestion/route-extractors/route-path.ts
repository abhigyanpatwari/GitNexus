import { isTestFilePath } from '../utils/test-file-path.js';

/**
 * Shared route-path normalization, route identity, and test-file classification.
 *
 * Extracted from the routes phase so both the routes phase (which creates the
 * `Route` graph node, keyed by `(method, url)` via `routeNodeKey` — #2289) and
 * the parse phase (which resolves each route's handler symbol and needs the
 * SAME key to associate the resolved id back to the route) can compute an
 * identical route identity without a phase-to-phase import cycle. Test-route
 * classification reuses the shared test-file path classifier.
 */

/**
 * Join a route's path with its (optional) prefix into a normalized,
 * leading-slash URL used as the Route node identity. Collapses duplicate
 * slashes and strips trailing ones; an empty result degrades to `/`.
 */
export function normalizeExtractedRoutePath(routePath: string, prefix: string | null): string {
  const joined = `/${prefix?.trim() ?? ''}/${routePath.trim()}`.replace(/\/+/g, '/');
  return joined.length > 1 && joined.endsWith('/') ? joined.slice(0, -1) : joined;
}

const VALID_HTTP_METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'TRACE',
  'CONNECT',
]);

/**
 * Canonicalize a route's HTTP verb for persistence on the Route node and for
 * the route identity key. Returns an upper-cased standard method, `'*'` for a
 * method-agnostic route (e.g. a Django function view), or `undefined` when the
 * value is not a real HTTP verb. Laravel `Route::resource` / `apiResource`
 * surface values like `resource` / `apiResource` (they expand to several verbs
 * at runtime), so they come back `undefined` — keeping the column clean and
 * letting the contract extractor fall back to its source-scan path.
 */
export function normalizeRouteMethod(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const verb = raw.trim().toUpperCase();
  // '*' marks a method-agnostic route. Preserve it so the contract layer emits a
  // wildcard provider that matches consumers of any method.
  if (verb === '*') return '*';
  return VALID_HTTP_METHODS.has(verb) ? verb : undefined;
}

/**
 * The Route node identity (#2289): `(method, path)` when the verb is known and
 * specific, falling back to URL-only when the method is `undefined` (filesystem
 * routes, Laravel `resource`/`apiResource`) or `'*'` (method-agnostic routes,
 * e.g. Django function views). The URL-fallback keeps those byte-identical to
 * the pre-#2289 URL-only ids, so only genuine declaration-style multi-verb
 * routes (`GET /x` + `POST /x`) split into separate nodes.
 *
 * Used by the routes phase (node id + registry key), the processes phase
 * (ENTRY_POINT_OF), and the handler-symbol resolver — all three must key
 * identically.
 */
export function routeNodeKey(method: string | undefined, url: string): string {
  return method && method !== '*' ? `${method} ${url}` : url;
}

/** Keep test registrations available, but let production files win duplicate route identities. */
export function isTestRouteFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  return isTestFilePath(normalized) || /(^|\/)e2e(\/|$)/i.test(normalized);
}

/**
 * Strip LEADING template interpolations from a consumer url as gateway/host
 * bindings — the enterprise wrapper shape `` `${serviceClient}/api/v1/x` ``
 * where `${serviceClient}` selects the gateway service, not a route segment.
 * This is consumer-path framework semantics (mirrors how an absolute
 * `https://host/path` url keeps only its path), so the group consumer
 * normalizer and the graph's `normalizeFetchURL` (#3488) share it rather than
 * any one language plugin owning it:
 *   - `` `${c}/api/x` ``      → `/api/x`   (clean prefix; `${c}${d}/api/x` → `/api/x`)
 *   - `` `${c}/api/x/${id}` ``→ `/api/x/${id}` (mid/tail interpolations are left for the `{param}` pass)
 * Returns null when the stripped remainder is not a single-slash path:
 *   - remainder without `/` — relative fragment (`${c}api/x`) or scheme/host
 *     (`${scheme}://${host}/api/x`); whether it is a path depends on
 *     unverifiable runtime state, so it is dropped rather than guessed at;
 *   - remainder starting with `//` — protocol-relative (`${proto}//host/api/x`);
 *     keeping it would later collapse to `/host/api/x`.
 *
 * The `?` in a query string cannot leak into the delimiting: `${...}`
 * spans are delimited by their syntax here (`templateSubstitutionEnd`, before
 * any `{param}` replacement), and
 * `normalizeHttpPath` splits on `?` only after the whole `${...}` span —
 * including any `?` inside it — has been collapsed to `{param}`. So
 * `` `${c}/api/x?id=${id}` `` reduces to `/api/x` on both orderings.
 */
export function stripLeadingTemplatePrefix(url: string): string | null {
  if (!url.startsWith('${')) return url;
  let at = 0;
  while (url.startsWith('${', at)) {
    const end = templateSubstitutionEnd(url, at + 1);
    // Text that does not close, or that the scanner cannot delimit, names no path.
    if (end < 0) return null;
    at = end + 1;
  }
  const rest = url.slice(at);
  return rest.startsWith('/') && !rest.startsWith('//') ? rest : null;
}

/** Characters after which an operand starts, so a slash is a regular expression, not a division. */
const BEFORE_REGEX = new Set('(,=:[!&|?{};+-*%<>~^/');
/**
 * Reserved words that never end an operand, so a slash after one starts a regular expression.
 * Every other word that is not contextual ends one (`this`, `null`, any name), so a slash divides.
 */
const KEYWORDS_BEFORE_REGEX = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'extends',
  'default',
  // A line break after these ends the statement, and the slash after it starts the next one.
  'break',
  'continue',
  'debugger',
]);
/** Words that are a name in one program and an operator in another: the text alone does not tell. */
const CONTEXTUAL_WORDS = new Set([
  'of',
  'yield',
  'await',
  'async',
  'let',
  'static',
  'get',
  'set',
  'as',
  'from',
]);
/** A name or a number, read by code point so a character beyond the Basic Multilingual Plane stays whole. */
const WORD = /(?:[\p{ID_Continue}$\u200c\u200d]|\\u[0-9a-fA-F]{4}|\\u\{[0-9a-fA-F]+\})+/uy;
const LINE_END = /[\n\r\u2028\u2029]/;
/** Templates nested in one another beyond this are read as text that cannot be delimited. */
const MAX_TEMPLATE_DEPTH = 32;
/** Slashes whose reading the text does not decide, beyond which the text is not delimited. */
const MAX_AMBIGUOUS_SLASHES = 16;

/**
 * What a slash is, by the token before it. After `)`, `]` or `}` the text alone does not tell:
 * `if (x) /re/.test(y)` starts a regular expression, `(a) / b` divides.
 */
type SlashReading = 'regex' | 'division' | 'either';

/** Where a scan of a substitution stands, and what a slash would be there. */
interface Scan {
  /** Braces opened since the substitution began and not yet closed. */
  braces: number;
  slash: SlashReading;
  /** The last token is a `.`, so a word after it names a member and is never a keyword. */
  member: boolean;
}

/** A token's last character, or -1 when it never ends, and what a slash is after it. */
interface Token {
  end: number;
  slash: SlashReading;
  member: boolean;
}

/** Ambiguous slashes the scan may still read both ways. */
interface Splits {
  left: number;
}

/** Index of the quote that closes the string opened at `open`, or -1. */
function quotedEnd(text: string, open: number): number {
  let at = open + 1;
  while (at < text.length && text[at] !== text[open]) at += text[at] === '\\' ? 2 : 1;
  return at < text.length ? at : -1;
}

/** Index of the backtick that closes the template opened at `open`, or -1. */
function templateEnd(text: string, open: number, nesting: number, splits: Splits): number {
  let at = open + 1;
  while (at < text.length && text[at] !== '`') {
    if (text[at] === '\\') {
      at++;
    } else if (text[at] === '$' && text[at + 1] === '{') {
      at = substitutionEnd(text, at + 1, nesting + 1, splits);
      if (at < 0) return -1;
    }
    at++;
  }
  return at < text.length ? at : -1;
}

/** Index of the slash that closes the regular expression opened at `open`, or -1. */
function regexEnd(text: string, open: number): number {
  let inClass = false;
  let at = open + 1;
  while (at < text.length && !LINE_END.test(text[at])) {
    if (text[at] === '\\') at++;
    else if (text[at] === '[') inClass = true;
    else if (text[at] === ']') inClass = false;
    else if (text[at] === '/' && !inClass) return at;
    at++;
  }
  return -1;
}

/** Index of the last character of the comment opened at `open`, or -1 when it never ends. */
function commentEnd(text: string, open: number): number {
  if (text[open + 1] === '*') {
    const close = text.indexOf('*/', open + 2);
    return close < 0 ? -1 : close + 1;
  }
  const lineEnd = text.slice(open).search(LINE_END);
  return lineEnd < 0 ? -1 : open + lineEnd - 1;
}

/** Whether the slash at `at` opens a comment, which no reading of a slash changes. */
const opensComment = (text: string, at: number): boolean =>
  text[at] === '/' && (text[at + 1] === '/' || text[at + 1] === '*');

/** 1 for an opening brace, -1 for a closing one, 0 for any other character. */
function braceStep(char: string): number {
  if (char === '{') return 1;
  return char === '}' ? -1 : 0;
}

/**
 * What a slash is after the punctuation character at `at`: a regular expression after the
 * characters that cannot end an operand and after a spread `...`, undecided after every other
 * (`)`, `]`, `}`, a bang, a doubled sign as in `a++ / 2` against `x = +/re/.lastIndex`, a lone dot).
 */
function slashAfter(text: string, at: number): SlashReading {
  const char = text[at];
  if (char === '.' && text.startsWith('...', at - 2)) return 'regex';
  // `!/re/.test(x)` negates a regular expression, the TypeScript `total! / 2` asserts a value.
  if (char === '!' || ((char === '+' || char === '-') && text[at - 1] === char)) return 'either';
  return BEFORE_REGEX.has(char) ? 'regex' : 'either';
}

/** A string, a template or a regular expression ends an operand: a slash divides after it. */
const operand = (end: number): Token => ({ end, slash: 'division', member: false });

/**
 * What a slash is after a word. Only a member name (`a.of`) is certainly a name; a reserved word
 * that cannot end an operand starts an expression; a contextual word is undecided.
 */
function slashAfterWord(word: string, member: boolean): SlashReading {
  if (member) return 'division';
  if (KEYWORDS_BEFORE_REGEX.has(word)) return 'regex';
  return CONTEXTUAL_WORDS.has(word) ? 'either' : 'division';
}

/** The word, name or number matched at `at` by the sticky pattern, or null when none starts there. */
function wordAt(text: string, at: number): string | null {
  WORD.lastIndex = at;
  return WORD.exec(text)?.[0] ?? null;
}

/**
 * A line terminator between an operand and a slash can end the statement (`break` then a regular
 * expression, `a` then `++`), so a division there is no longer certain.
 */
function afterWhitespace(scan: Scan, skipped: string): Scan {
  return LINE_END.test(skipped) && scan.slash === 'division' ? { ...scan, slash: 'either' } : scan;
}

/** The token that starts at `at`. A slash that is not a comment is read as `scan.slash` says. */
function tokenAt(text: string, at: number, scan: Scan, nesting: number, splits: Splits): Token {
  const char = text[at];
  if (opensComment(text, at)) {
    const end = commentEnd(text, at);
    return { ...afterWhitespace(scan, text.slice(at, end + 1)), end };
  }
  if (/\s/.test(char)) return { ...afterWhitespace(scan, char), end: at };
  const word = wordAt(text, at);
  if (word !== null) {
    return { end: at + word.length - 1, slash: slashAfterWord(word, scan.member), member: false };
  }
  if (char === '"' || char === "'") return operand(quotedEnd(text, at));
  if (char === '`') return operand(templateEnd(text, at, nesting, splits));
  if (char === '/' && scan.slash === 'regex') return operand(regexEnd(text, at));
  return { end: at, slash: slashAfter(text, at), member: char === '.' || char === '#' };
}

/**
 * The end of the substitution when the slash at `at`, which could close a regular expression on its
 * line, divides and when it starts one. Text the two readings delimit differently is not delimited.
 */
function scanBothReadings(
  text: string,
  at: number,
  scan: Scan,
  nesting: number,
  splits: Splits,
): number {
  const close = regexEnd(text, at);
  if (close >= 0 && --splits.left < 0) return -1;
  const divides = scanFrom(
    text,
    at + 1,
    { ...scan, slash: 'regex', member: false },
    nesting,
    splits,
  );
  if (close < 0) return divides;
  const starts = scanFrom(
    text,
    close + 1,
    { ...scan, slash: 'division', member: false },
    nesting,
    splits,
  );
  return divides === starts ? divides : -1;
}

/** Index of the `}` that closes the substitution, scanning from `from` in the state `start`. */
function scanFrom(
  text: string,
  from: number,
  start: Scan,
  nesting: number,
  splits: Splits,
): number {
  let at = from;
  let scan = start;
  while (at < text.length) {
    if (scan.slash === 'either' && text[at] === '/' && !opensComment(text, at)) {
      return scanBothReadings(text, at, scan, nesting, splits);
    }
    const token = tokenAt(text, at, scan, nesting, splits);
    if (token.end < 0) return -1;
    const braces = scan.braces + braceStep(text[at]);
    // A brace is no literal, so its token ends where it starts.
    if (braces === 0 && braceStep(text[at]) !== 0) return at;
    scan = { braces, slash: token.slash, member: token.member };
    at = token.end + 1;
  }
  return -1;
}

function substitutionEnd(text: string, open: number, nesting: number, splits: Splits): number {
  if (nesting > MAX_TEMPLATE_DEPTH) return -1;
  return scanFrom(text, open, { braces: 0, slash: 'regex', member: false }, nesting, splits);
}

/**
 * Index of the `}` that closes the `${` whose brace is at `open`, or -1 when the text does not
 * close it. The substitution holds an expression, so a brace in a string, a nested template, a
 * comment or a regular expression inside it does not count. The token before a slash decides
 * whether it starts a regular expression or divides; where the text alone cannot tell (after `)`,
 * `]` or `}`), both readings are scanned, and text they delimit differently is not delimited. The
 * caller reads -1 as text it cannot delimit, never as an empty substitution.
 */
export function templateSubstitutionEnd(text: string, open: number, nesting = 0): number {
  return substitutionEnd(text, open, nesting, { left: MAX_AMBIGUOUS_SLASHES });
}

/**
 * `text` with each `${…}` replaced, the substitutions delimited by their syntax, or null when one
 * does not close or the scanner declines it. Text the tool cannot delimit is withheld as a whole:
 * a caller never reads a path out of the raw expression, where a `?` or a `/` of its own would
 * end it early.
 */
export function replaceTemplateSubstitutions(text: string, replacement: string): string | null {
  let out = '';
  let at = 0;
  while (at < text.length) {
    if (text[at] !== '$' || text[at + 1] !== '{') {
      out += text[at];
      at++;
      continue;
    }
    const end = templateSubstitutionEnd(text, at + 1);
    if (end < 0) return null;
    out += replacement;
    at = end + 1;
  }
  return out;
}
