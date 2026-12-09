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
 * The `?` in a query string cannot leak into the brace matching: `${...}`
 * spans are matched by braces here (before any `{param}` replacement), and
 * `normalizeHttpPath` splits on `?` only after the whole `${...}` span —
 * including any `?` inside it — has been collapsed to `{param}`. So
 * `` `${c}/api/x?id=${id}` `` reduces to `/api/x` on both orderings.
 */
export function stripLeadingTemplatePrefix(url: string): string | null {
  if (!url.startsWith('${')) return url;
  const rest = url.replace(/^(?:\$\{[^}]*\})+/, '');
  return rest.startsWith('/') && !rest.startsWith('//') ? rest : null;
}

/** Characters after which a slash starts a regular expression: no operand is there to divide. */
const BEFORE_REGEX = new Set('(,=:[!&|?{};+-*%<>~^');
const LINE_END = /[\n\r\u2028\u2029]/;
/** Templates nested in one another beyond this are read as text that cannot be delimited. */
const MAX_TEMPLATE_DEPTH = 32;

/** Index of the quote that closes the string opened at `open`, or -1. */
function quotedEnd(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === text[open]) return i;
  }
  return -1;
}

/** Index of the backtick that closes the template opened at `open`, or -1. */
function templateEnd(text: string, open: number, depth: number): number {
  let at = open + 1;
  while (at < text.length && text[at] !== '`') {
    if (text[at] === '\\') {
      at++;
    } else if (text[at] === '$' && text[at + 1] === '{') {
      at = templateSubstitutionEnd(text, at + 1, depth + 1);
      if (at < 0) return -1;
    }
    at++;
  }
  return at < text.length ? at : -1;
}

/** Index of the slash that closes the regular expression opened at `open`, or -1. */
function regexEnd(text: string, open: number): number {
  let inClass = false;
  for (let i = open + 1; i < text.length && !LINE_END.test(text[i]); i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '[') inClass = true;
    else if (text[i] === ']') inClass = false;
    else if (text[i] === '/' && !inClass) return i;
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

/**
 * Index of the last character of the string, template, comment or regular expression that starts
 * at `at`, `at` itself for any other character, -1 for one that never ends. `previous` is the last
 * significant character before `at`, which tells a regular expression from a division.
 */
function literalEnd(text: string, at: number, previous: string, depth: number): number {
  const char = text[at];
  if (char === '"' || char === "'") return quotedEnd(text, at);
  if (char === '`') return templateEnd(text, at, depth);
  if (char !== '/') return at;
  if (text[at + 1] === '/' || text[at + 1] === '*') return commentEnd(text, at);
  return BEFORE_REGEX.has(previous) ? regexEnd(text, at) : at;
}

/** Whether the token that starts at `at` and ends at `end` is a comment, not a regular expression. */
const isComment = (text: string, at: number, end: number): boolean =>
  end > at && text[at] === '/' && (text[at + 1] === '/' || text[at + 1] === '*');

/** 1 for an opening brace, -1 for a closing one, 0 for any other character. */
function braceStep(char: string): number {
  if (char === '{') return 1;
  return char === '}' ? -1 : 0;
}

/**
 * Index of the `}` that closes the `${` whose brace is at `open`, or -1 when the text does not
 * close it. The substitution holds an expression, so a brace in a string, a nested template, a
 * comment or a regular expression inside it does not count. The caller reads -1 as text it cannot
 * delimit, never as an empty substitution.
 */
export function templateSubstitutionEnd(text: string, open: number, nesting = 0): number {
  if (nesting > MAX_TEMPLATE_DEPTH) return -1;
  let depth = 0;
  let previous = '{';
  let at = open;
  while (at < text.length) {
    const end = literalEnd(text, at, previous, nesting);
    if (end < 0) return -1;
    const char = text[at];
    // A brace is no literal, so `end` is `at` for it.
    const step = braceStep(char);
    depth += step;
    if (step !== 0 && depth === 0) return at;
    if (!/\s/.test(char) && !isComment(text, at, end)) previous = char;
    at = end + 1;
  }
  return -1;
}

/**
 * `text` with each `${…}` replaced, the substitutions delimited by their syntax. A substitution
 * that does not close, and everything after it, is kept as written.
 */
export function replaceTemplateSubstitutions(text: string, replacement: string): string {
  let out = '';
  let at = 0;
  while (at < text.length) {
    if (text[at] !== '$' || text[at + 1] !== '{') {
      out += text[at];
      at++;
      continue;
    }
    const end = templateSubstitutionEnd(text, at + 1);
    if (end < 0) return out + text.slice(at);
    out += replacement;
    at = end + 1;
  }
  return out;
}
