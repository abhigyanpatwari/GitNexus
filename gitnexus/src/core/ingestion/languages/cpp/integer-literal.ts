const INTEGER_DIGIT_FORMS = [/^0x[0-9a-f]+$/i, /^0b[01]+$/i, /^0[0-7]*$/, /^[1-9]\d*$/];
const INTEGER_SUFFIXES = new Set(
  ['', 'l', 'L', 'll', 'LL', 'z', 'Z'].flatMap((length) => [
    length,
    'u' + length,
    'U' + length,
    length + 'u',
    length + 'U',
  ]),
);

/**
 * No digit form contains u, l or the C++23 size suffix z.
 */
export function splitIntegerLiteral(text: string): { digits: string; suffix: string } | undefined {
  const cut = text.search(/[ulz]/i);
  const digits = cut === -1 ? text : text.slice(0, cut);
  const suffix = cut === -1 ? '' : text.slice(cut);
  if (!INTEGER_DIGIT_FORMS.some((form) => form.test(digits)) || !INTEGER_SUFFIXES.has(suffix)) {
    return undefined;
  }
  return { digits, suffix };
}

/** The sign is a unary operator. Keep it on the expression while parsing
 * the literal itself, including digit separators and the type suffix. */
export function splitIntegerArgument(text: string) {
  if (!/^[+-]?\d/.test(text)) return;
  // A separator must occur strictly between digits, including in hex.
  if (text.includes("'") && /(?:^[+-]?0b'|[^\da-f]'|'(?![\da-f]))/i.test(text)) return;
  return splitIntegerLiteral(text.replace(/^[+-]/, '').replaceAll("'", ''));
}

export function integerLiteralValue(digits: string): bigint | undefined {
  // Bound bigint work by significant digits. Keep the radix prefix and at least one digit.
  if (digits.length > 66) digits = digits.replace(/^(0[xb]?)0+(?=.)/i, '$1');
  if (digits.length > 66) return undefined;
  return BigInt(/^0[0-7]+$/.test(digits) ? `0o${digits.slice(1)}` : digits);
}

// Keep the suffix for a deduced parameter. Larger unsuffixed literals can
// also deduce different types in different radices, depending on the ABI.
export function integerId(
  text: string,
  deduced: boolean,
  literal = splitIntegerArgument(text),
): string {
  if (!deduced && text === 'true') return '1';
  if (!deduced && text === 'false') return '0';
  if (!literal) return text;
  const value = integerLiteralValue(literal.digits);
  if (value === undefined || (deduced && value > 0x7fffffffn)) return text;
  const negative = value !== 0n && text.startsWith('-');
  const suffix = literal.suffix.toLowerCase().replace(/^(l{1,2}|z)u$/, 'u$1');
  if (negative && suffix.includes('u')) return text;
  return (negative ? '-' : '') + value + (deduced ? suffix : '');
}

/** Equivalent literal extents denote one array type in declarations and calls. */
export function canonicalArrayExtent(text: string): string {
  if (text === 'true') return '1';
  if (text.startsWith('-')) return text;
  const literal = splitIntegerArgument(text);
  return (literal && integerLiteralValue(literal.digits)?.toString()) ?? text;
}
