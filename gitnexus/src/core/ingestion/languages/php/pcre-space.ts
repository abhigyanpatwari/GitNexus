/** PCRE's `\s` without the `u` flag, which Laravel's Blade patterns run under: ASCII whitespace only. */

export const isSpace = (c: string | undefined): boolean =>
  c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';

export const skipSpaces = (s: string, i: number): number => {
  let j = i;
  while (isSpace(s[j])) j++;
  return j;
};

/** `trim()` for PCRE's `\s` (ASCII whitespace only; JavaScript's also strips NBSP, U+2028, U+FEFF…). */
export const trimSpaces = (s: string): string => {
  let from = 0;
  let to = s.length;
  while (from < to && isSpace(s[from])) from++;
  while (to > from && isSpace(s[to - 1])) to--;
  return s.slice(from, to);
};
