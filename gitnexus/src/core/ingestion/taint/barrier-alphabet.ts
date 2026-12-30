/**
 * Language-neutral barrier alphabet checks (#3913 review).
 *
 * A validator body that proves `param0 ∈ alphabet` (via
 * `^[class]+(?![\s\S]).test(param0)`) may suppress only sink kinds whose safe
 * alphabet contains that set. `$` is refused: in JS it can match before a
 * trailing line terminator, so the string may contain characters outside the
 * class. Unknown / unsafe regex shapes yield no alphabet — never kill.
 */
import type { SinkKind } from './source-sink-config.js';

/** Max code points in one `a-b` range — blocks `[A-\u{10FFFF}]`-scale expansion. */
const MAX_CHAR_CLASS_RANGE = 128;
/** Max distinct characters in a harvested alphabet. */
const MAX_CHAR_CLASS_SIZE = 256;

/** Characters safe for command-injection barriers (`[A-Za-z0-9._-]`). */
export const COMMAND_SAFE_ALPHABET = expandCharClassBody('A-Za-z0-9._-')!;

/** Digits only — sql-injection barriers. */
export const SQL_SAFE_ALPHABET = expandCharClassBody('0-9')!;

/**
 * Expand a character-class body (contents of `[…]`) into a sorted unique
 * string of allowed characters. Returns undefined when the class uses a
 * refused form (negation, escapes, empty, inverted range, oversized range).
 *
 * Ranges are greedily `ClassAtom - ClassAtom` left-to-right (JS grammar):
 * after `0-0` in `0-0-0`, the next `-` is a literal, not another range start.
 * The previous "current char is `-`" walk dropped that literal hyphen and
 * could harvest digits-only for a class that also admits `-`.
 */
export function expandCharClassBody(body: string): string | undefined {
  if (!body || body.startsWith('^')) return undefined;
  const chars = new Set<string>();
  for (let i = 0; i < body.length; ) {
    const consumed = addClassAtom(body, i, chars);
    if (consumed === 0 || chars.size > MAX_CHAR_CLASS_SIZE) return undefined;
    i += consumed;
  }
  if (chars.size === 0) return undefined;
  return [...chars].sort((a, b) => a.localeCompare(b)).join('');
}

/**
 * Add the class atom at `body[i]`, or the range it starts, to `chars`.
 * Returns how many characters of `body` it consumed; 0 refuses the class.
 */
function addClassAtom(body: string, i: number, chars: Set<string>): number {
  if (body[i] === '\\') return 0; // refuse all escapes in the class
  // ClassAtom - ClassAtom when both ends are present (trailing/lone `-` is literal).
  if (i + 2 < body.length && body[i + 1] === '-') {
    return addClassRange(body, i, chars) ? 3 : 0;
  }
  chars.add(body[i]);
  return 1;
}

/** Add the range `body[i]-body[i + 2]` to `chars`; false refuses the class. */
function addClassRange(body: string, i: number, chars: Set<string>): boolean {
  if (body[i + 2] === '\\') return false;
  const from = body.codePointAt(i)!;
  const to = body.codePointAt(i + 2)!;
  if (to < from) return false;
  // Refuse non-BMP endpoints and huge spans (indexing DoS / multi-unit atoms).
  if (from > 0xffff || to > 0xffff) return false;
  if (to - from + 1 > MAX_CHAR_CLASS_RANGE) return false;
  for (let c = from; c <= to; c++) chars.add(String.fromCodePoint(c));
  return true;
}

/**
 * Parse a full regex pattern that must be `^[class]+(?![\s\S])` (or `*` /
 * `{n}` / bare class) with no other metacharacters. `$` is refused (trailing
 * newline hole). Returns the expanded alphabet or undefined when refused.
 */
export function alphabetFromAnchoredPattern(pattern: string): string | undefined {
  // ^[class] quantifier? (?![\s\S]) — end-of-input without the JS `$` newline hole.
  const m = /^\^\[([^\]]+)\](?:\+|\*|\{\d+(?:,\d*)?})?\(\?!\[\\s\\S\]\)$/.exec(pattern);
  if (!m) return undefined;
  return expandCharClassBody(m[1]);
}

/** True when every character of `alphabet` appears in `allowed`. */
export function alphabetSubsetOf(alphabet: string, allowed: string): boolean {
  const allow = new Set(allowed);
  for (const ch of alphabet) {
    if (!allow.has(ch)) return false;
  }
  return alphabet.length > 0;
}

/**
 * Sink kinds this alphabet may barrier. Empty when the alphabet is not a
 * subset of any registered safe set (code-injection / xss never qualify).
 */
export function sinkKindsForAlphabet(alphabet: string): readonly SinkKind[] {
  const out: SinkKind[] = [];
  if (alphabetSubsetOf(alphabet, COMMAND_SAFE_ALPHABET)) out.push('command-injection');
  if (alphabetSubsetOf(alphabet, SQL_SAFE_ALPHABET)) out.push('sql-injection');
  return out;
}

export function alphabetSupportsSink(alphabet: string, kind: SinkKind): boolean {
  return sinkKindsForAlphabet(alphabet).includes(kind);
}

/**
 * True when regex flags are accepted for barrier harvest (`i` only; empty ok).
 */
export function barrierRegexFlagsOk(flags: string): boolean {
  return flags === '' || flags === 'i';
}
