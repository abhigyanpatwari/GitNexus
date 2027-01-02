/**
 * Parse a declared TYPE-PARAMETER LIST out of its own source text.
 *
 * The sibling of `template-arguments.ts`, on the other axis: that file reads the
 * arguments a declaration was written AGAINST (`Vec<bool>` → `['bool']`), this
 * one reads the parameters it was written IN TERMS OF (`template <class T>`,
 * `class Box<T extends Repo>`). See `TypeParameter` in `gitnexus-shared` for why
 * conflating them is a defect rather than a simplification.
 *
 * ── WHY TEXT AND NOT A PER-LANGUAGE JSON PAYLOAD ─────────────────────────────
 *
 * The `@declaration.parameter-types` precedent synthesizes JSON inside each
 * language's `captures.ts`, because a *parameter type* can itself contain a
 * comma (`Dict[str, int]`) and needs a quoting convention. A type-parameter list
 * needs none: every language that has one delimits it with `<…>` and separates
 * entries with commas, and the nesting those commas can hide (`T extends
 * Map<K, V>`) is bracket nesting the same scanner already has to track. So the
 * capture can be the raw list node and the whole parse is shared, which keeps
 * the per-language cost at one query capture instead of a branch in six
 * emitters.
 *
 * ── WHY THIS NAMES NO LANGUAGE (AGENTS.md R6) ────────────────────────────────
 *
 * The same token rules apply to every input. `extends` and a standalone
 * `:` introduce a bound. Both colons in `::` belong to the qualified name.
 * Taking the last identifier ahead of the bound handles `class T`,
 * `typename T`, `in T`, `out T`, `reified T` and a bare `T` with the
 * same rule. No caller passes a
 * language tag and none is inspected — the direct analogue of
 * `extractTemplateArguments`, which has parsed `<…>` for every language from
 * shared code since it was written.
 */

import type { TypeParameter } from 'gitnexus-shared';

/** Matches a trailing identifier: the parameter's name sits at the END of the
 *  pre-bound text, after any keyword or variance modifier. Unicode is not
 *  attempted — every language measured restricts type-parameter names to ASCII
 *  identifier characters, and a name this rejects yields no parameter rather
 *  than a wrong one. */
const TRAILING_IDENTIFIER = /([A-Za-z_$][A-Za-z0-9_$]*)\s*$/;

/**
 * The declared type parameters in `text`, in source order, or `undefined` when
 * `text` holds no parseable list.
 *
 * `text` is the raw source of the list node — `<T extends Repo, U>`,
 * `<class T, typename U = int>`, `[T any]` is NOT accepted (see the bracket note
 * below). Leading content before the first `<` is skipped, so a capture that
 * spans `template <class T>` parses identically to one spanning `<class T>`.
 *
 * ANGLE BRACKETS ONLY. Every language this is wired to delimits with `<…>`.
 * Square brackets would be ambiguous against an array/subscript spelling in the
 * same position, and the one language that uses them for this (Go) is served by
 * its own main-thread reader — so accepting `[…]` here would buy nothing and
 * risk reading `int[]` as a parameter list.
 */
export function parseTypeParameterList(text: string): TypeParameter[] | undefined {
  text = withoutTypeComments(text);
  const open = text.indexOf('<');
  if (open === -1) return undefined;
  const out: TypeParameter[] = [];
  let start = open + 1;
  for (const end of parameterDelimiters(text, start)) {
    const parameter = parseEntry(text.slice(start, end));
    if (parameter) out.push(parameter);
    if (text[end] === '>') return out.length ? out : undefined;
    start = end + 1;
  }
  return undefined;
}

/** Top-level commas and the closing angle of the parameter list. */
export function* parameterDelimiters(text: string, start: number): Generator<number> {
  const finalCloser = text.lastIndexOf('>');
  let depth = 0;
  let inDefault = false;
  for (const i of ungroupedOffsets(text, start)) {
    const ch = text[i];
    if (ch === '<') depth++;
    else if (ch === '>' && depth > 0) depth--;
    else if (depth === 0) {
      // A comparison inside a default has its own closing angle later.
      // In a bound like Box<U>=Default, the nested angle closes above.
      if (ch === '=') inDefault = true;
      const closesList = ch === '>' && !(inDefault && text[i + 1] === '=' && i < finalCloser);
      if (ch === ',' || closesList) {
        yield i;
        inDefault = false;
      }
    }
  }
}

/**
 * One list entry → its parameter, or `undefined` when the entry declares no
 * type parameter this can name.
 *
 * DECLINING IS A RESULT, not a failure to handle: a Rust lifetime (`'a`) and a
 * C++ non-type parameter spelled without a trailing identifier declare nothing
 * a member lookup can be performed on, and admitting them under a made-up name
 * would put a binding in the shadowing guard that shadows nothing real.
 */
function parseEntry(entry: string): TypeParameter | undefined {
  // A default (`= int`, `= Repo<User>`) is not part of either the name or the
  // bound. Cut it first so `class T = int` still ends in its name. Only a
  // top-level `=` counts — `T extends Fn<() => void>` must keep its bound.
  const head = beforeTopLevelDefault(entry);

  const boundAt = findBoundIntroducer(head);
  const namePart = boundAt === undefined ? head : head.slice(0, boundAt.index);
  const bound =
    boundAt === undefined ? undefined : head.slice(boundAt.index + boundAt.length).trim();

  // The NAME is the trailing identifier of the pre-bound text. That one rule
  // covers a bare `T`, a keyword-prefixed `class T` / `typename T`, a
  // variance-annotated `in T` / `out T`, a modifier-prefixed `reified T`, and a
  // variadic `class... Ts` — every measured spelling puts the name last.
  const matched = TRAILING_IDENTIFIER.exec(namePart);
  const name = matched?.[1];
  if (matched === undefined || matched === null || name === undefined) return undefined;
  // A trailing path component names the type itself. Only a separate
  // identifier following that path can introduce a parameter binding.
  if (namePart.slice(0, matched.index).trimEnd().endsWith('::')) return undefined;

  // A LIFETIME (`'a`) is not a type parameter. Its name would otherwise be read
  // as the bare identifier after the sigil, putting `a` into the shadowing set
  // and hiding any real declaration by that name from every lookup in the
  // declaration's body — a missing edge invented out of a construct that
  // declares no type at all.
  if (namePart[matched.index - 1] === "'") return undefined;

  const defaultType = head.length < entry.length ? entry.slice(head.length + 1).trim() : undefined;
  return { name, ...(bound && { bound }), ...(defaultType && { defaultType }) };
}

/** Return the prefix before the default's top-level `=`. A generic bound
 *  can close immediately before that delimiter, as in `T extends Box<U>=V`. */
function beforeTopLevelDefault(entry: string): string {
  let depth = 0;
  for (const i of ungroupedOffsets(entry)) {
    const ch = entry[i];
    if (ch === '<') depth += 1;
    else if (ch === '>') depth -= 1;
    else if (ch === '=' && depth === 0 && entry[i - 1] !== '=' && entry[i + 1] !== '=') {
      return entry.slice(0, i);
    }
  }
  return entry;
}

/**
 * Where the bound starts in `head`, or `undefined` when the entry declares none.
 *
 * Two introducers, both at depth 0 only: the keyword `extends` and a bare `:`.
 * `:` is checked as a single character rather than a word, and `extends` is
 * required to stand as a whole word so a parameter named `extendsFoo` is not
 * mistaken for one.
 *
 * A `:` that is NOT a bound — C++ `template <int N>` has none, and a Rust const
 * generic `const N: usize` states a const parameter's TYPE — yields a `bound`
 * that no consumer can resolve to a class and therefore falls out harmlessly at
 * lookup. Reading it as a bound is the conservative direction: it can only fail
 * to find a member, never invent one.
 */
function findBoundIntroducer(head: string): { index: number; length: number } | undefined {
  let depth = 0;
  for (const i of ungroupedOffsets(head)) {
    const ch = head[i];
    if (ch === '<') depth += 1;
    else if (ch === '>') depth -= 1;
    else if (depth !== 0) continue;
    // Only a standalone colon introduces a bound. A qualified name can
    // occur before the parameter as well as inside the bound.
    else if (ch === ':' && head[i - 1] !== ':' && head[i + 1] !== ':')
      return { index: i, length: 1 };
    else if (
      ch === 'e' &&
      head.startsWith('extends', i) &&
      isWholeWord(head, i, 'extends'.length)
    ) {
      return { index: i, length: 'extends'.length };
    }
  }
  return undefined;
}

function isWholeWord(text: string, index: number, length: number): boolean {
  const before = index === 0 ? '' : text[index - 1]!;
  const after = text[index + length] ?? '';
  return !isIdentifierChar(before) && !isIdentifierChar(after);
}

/** Operators in a grouped expression, e.g. `(N >= 1)`, cannot close the outer parameter list. */
export function* ungroupedOffsets(
  text: string,
  start = 0,
  delimitedRawStrings = true,
): Generator<number> {
  let depth = 0;
  for (const i of syntaxOffsets(text, start, delimitedRawStrings)) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0) yield i;
  }
}

// A number starts at a token boundary, so the 8 in the character literal u8','
// cannot consume its opening quote. Separators stay in the numeric spelling.
const numericMantissas = [
  /\b0x[\da-f.](?:'?[\da-f]|\.)*/iy,
  /\b0b[01](?:'?[01])*/iy,
  /\b\d(?:'?\d|\.)*/y,
];
const numericExponent = /[ep][+-]?\d(?:'?\d)*/iy;

function numericLiteralEnd(text: string, start: number): number {
  for (const mantissa of numericMantissas) {
    mantissa.lastIndex = start;
    if (!mantissa.test(text)) continue;
    numericExponent.lastIndex = mantissa.lastIndex;
    return numericExponent.test(text) ? numericExponent.lastIndex : mantissa.lastIndex;
  }
  return start + 1;
}

// A raw string such as R"tag(a"b)tag" ends at its own delimiter, not at the
// next quote. Its contents have no escapes.
const rawOpener = /(?<=(?<!\p{ID_Continue})(?:u8|[LUu])?R)"([^\s()\\]{0,16})\(/uy;

function rawStringScanner(text: string) {
  let possible = text.includes('R"');
  return (quote: number): number | undefined => {
    if (!possible || text[quote] !== '"') return;
    rawOpener.lastIndex = quote;
    const match = rawOpener.exec(text);
    if (!match) return;
    const closing = ')' + match[1] + '"';
    const end = text.indexOf(closing, rawOpener.lastIndex);
    // Search for a missing delimiter once, not again at every later quote.
    possible = end >= 0;
    if (possible) return end + closing.length;
  };
}

function quotedEnd(text: string, start: number, lastCommentEnd: number): number | undefined {
  let end = start + 1;
  while (end < text.length && text[end] !== text[start]) {
    end += text[end] === '\\' ? 2 : 1;
  }
  if (end < text.length && !isLifetimePair(text, start, end, lastCommentEnd)) return end + 1;
}

/** End of the text before `i`, without the whitespace in between. */
function tokenBefore(text: string, i: number): number {
  while (i > 0 && /\s/u.test(text[i - 1])) i--;
  return i;
}

/** Whether the "=" at `i` ends the name of an operator function, as in &S::operator== */
function endsOperatorName(text: string, i: number): boolean {
  while (i > 0 && '=!<>+-*/%&|^'.includes(text[i - 1])) i--;
  return text.endsWith('operator', tokenBefore(text, i));
}

function angleOperatorEnd(text: string, i: number): number | undefined {
  const ch = text[i];
  // Both <= and <=> are single operators. Their angles do not delimit a list.
  if (ch === '<' && text[i + 1] === '=') return text[i + 2] === '>' ? i + 3 : i + 2;
  // In &S::operator => the final angle closes a list after the operator name.
  if (ch === '=' && text[i + 1] === '>' && endsOperatorName(text, i)) return;
  if ((ch === '=' || ch === '-') && text[i + 1] === '>') return i + 2;
}

function tokenEnd(text: string, i: number, lastCommentEnd: number): number | undefined {
  return '"\'`'.includes(text[i]) ? quotedEnd(text, i, lastCommentEnd) : angleOperatorEnd(text, i);
}

/** Comments and quoted strings are opaque even when they contain each other's delimiters. */
function* opaqueSpans(text: string, start: number, delimitedRawStrings: boolean) {
  let lastCommentEnd = start;
  const hasApostrophe = text.includes("'");
  const rawStringEnd = delimitedRawStrings ? rawStringScanner(text) : undefined;
  let cursor = start;
  while (cursor < text.length) {
    const i = cursor++;
    const ch = text[i];
    if (hasApostrophe && ch >= '0' && ch <= '9') {
      cursor = numericLiteralEnd(text, i);
      continue;
    }
    const commentEnd = ch === '/' ? endOfComment(text, i) : undefined;
    if (commentEnd !== undefined) {
      cursor = commentEnd;
      lastCommentEnd = commentEnd;
      yield { start: i, end: cursor, comment: true };
      continue;
    }
    const end = rawStringEnd?.(i) ?? tokenEnd(text, i, lastCommentEnd);
    if (end !== undefined) {
      cursor = end;
      yield { start: i, end, comment: false };
    }
  }
}

function endOfComment(text: string, start: number): number | undefined {
  if (text[start + 1] === '*') {
    const close = text.indexOf('*/', start + 2);
    return close === -1 ? text.length : close + 2;
  }
  if (text[start + 1] !== '/') return undefined;
  let end = start + 2;
  while (end < text.length && !'\n\r\u2028\u2029'.includes(text[end])) end++;
  return end;
}

/** Structural offsets in the original source spelling. */
export function* syntaxOffsets(
  text: string,
  start = 0,
  delimitedRawStrings = true,
): Generator<number> {
  let i = start;
  for (const span of opaqueSpans(text, start, delimitedRawStrings)) {
    for (; i < span.start; i++) yield i;
    i = span.end;
  }
  for (; i < text.length; i++) yield i;
}

/** Preserve token boundaries in semantic type spellings when discarding comments. */
export function withoutTypeComments(text: string, delimitedRawStrings = true): string {
  if (!text.includes('/*') && !text.includes('//')) return text;
  let result = '';
  let start = 0;
  for (const span of opaqueSpans(text, 0, delimitedRawStrings)) {
    if (!span.comment) continue;
    result += text.slice(start, span.start) + ' ';
    start = span.end;
  }
  return start ? result + text.slice(start) : text;
}

function initialLifetimeEnd(
  text: string,
  start: number,
  lastCommentEnd: number,
): number | undefined {
  if (text[start] !== "'") return;
  const before = tokenBefore(text, start) - 1;
  if (before >= lastCommentEnd && !'<,:&+'.includes(text[before])) return;
  return lifetimeNameEnd(text, start);
}

function lifetimeNameEnd(text: string, start: number): number | undefined {
  const name = /'[_\p{XID_Start}][_\p{XID_Continue}]*/uy;
  name.lastIndex = start;
  return name.test(text) ? name.lastIndex : undefined;
}

/** In <'a, T, 'b> each apostrophe starts a name. Neither quotes the comma. */
function isLifetimePair(text: string, start: number, end: number, lastCommentEnd: number): boolean {
  const firstEnd = initialLifetimeEnd(text, start, lastCommentEnd);
  if (firstEnd === undefined || firstEnd === end) return false; // e.g. 'x'_suffix

  // If the apparent closing quote is another lifetime or lies in a comment
  // after a separator, the outer scanner must see the intervening tokens.
  let separator = false;
  let cursor = firstEnd;
  while (cursor < end) {
    const i = cursor++;
    if (/\s/u.test(text[i])) continue;
    const after = text[i] === '/' ? endOfComment(text, i) : undefined;
    if (after !== undefined) {
      if (after > end) return separator && after < text.length;
      cursor = after;
    } else {
      separator = '<,:&+='.includes(text[i]);
    }
  }
  if (!separator) return false;
  // The next quote can also start a character literal, as in Foo<'a, '1'>.
  // That literal is a whole argument, unlike the '+' in 'a,'+'1'.
  const literalArgument = /'(?:[^'\\]|\\.)'\s*(?:[,>]|\/[*/]|$)/uy;
  literalArgument.lastIndex = end;
  return lifetimeNameEnd(text, end) !== undefined || literalArgument.test(text);
}

function isIdentifierChar(ch: string): boolean {
  return ch.length === 1 && /[A-Za-z0-9_$]/.test(ch);
}
