const GO_LITERAL_DELIMITERS = new Set(['"', "'", '`']);

/** A string or rune in an array length or struct tag can contain type punctuation. */
export function isGoLiteralDelimiter(char: string): boolean {
  return GO_LITERAL_DELIMITERS.has(char);
}

/** Closing quote, or text.length if this fragment ends inside the literal. */
export function goLiteralEnd(text: string, start: number): number {
  const quote = text.charAt(start);
  for (let index = start + 1; index < text.length; index++) {
    const char = text.charAt(index);
    if (char === quote) return index;
    if (char === '\\' && quote !== '`') index++;
  }
  return text.length;
}
