/** Offset following a Swift block comment, or undefined when the text ends inside it. */
export function skipBlockComment(text: string, start: number): number | undefined {
  let index = start + 2;
  let depth = 1;
  while (index < text.length && depth > 0) {
    if (text.startsWith('/*', index)) {
      depth += 1;
      index += 2;
      continue;
    }
    if (text.startsWith('*/', index)) {
      depth -= 1;
      index += 2;
      continue;
    }
    index += 1;
  }
  return depth === 0 ? index : undefined;
}
