const LABEL = /^\w+\s*:\s*/;

/** The comma-separated parts of a parenthesised type, or undefined when it is not one. */
export function tupleParts(type: string): string[] | undefined {
  const text = type.trim();
  if (!text.startsWith('(') || !text.endsWith(')')) return undefined;
  const parts: string[] = [];
  let depth = 0;
  let start = 1;
  for (const [i, ch] of text.split('').entries()) {
    if (ch === '(' || ch === '[' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || (ch === '>' && text[i - 1] !== '-')) depth--;
    if (depth === 0 && i < text.length - 1) return undefined; // `(A) -> (B)` is no tuple
    if (depth === 1 && ch === ',') {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start, -1));
  return parts.map((part) => part.trim().replace(LABEL, ''));
}

/** `([User])` is `[User]`; a real tuple or anything else is kept as written. */
export function unparenthesize(type: string): string {
  let text = type.trim();
  for (;;) {
    const parts = tupleParts(text);
    if (parts?.length !== 1 || !parts[0]) return text;
    text = parts[0];
  }
}
