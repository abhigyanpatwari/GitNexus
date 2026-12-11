const INTEGER_DIGIT_FORMS = [/^0x[0-9a-f]+$/i, /^0b[01]+$/i, /^0[0-7]*$/, /^[1-9]\d*$/];
const INTEGER_SUFFIXES = new Set(
  ['', 'l', 'L', 'll', 'LL'].flatMap((length) => [
    length,
    'u' + length,
    'U' + length,
    length + 'u',
    length + 'U',
  ]),
);

/**
 * Split an integer literal into its digits and `u`/`l` suffix. No digit form
 * contains `u` or `l`, so the suffix starts at the first one.
 */
export function splitIntegerLiteral(text: string): { digits: string; suffix: string } | undefined {
  const cut = text.search(/[ul]/i);
  const digits = cut === -1 ? text : text.slice(0, cut);
  const suffix = cut === -1 ? '' : text.slice(cut);
  if (!INTEGER_DIGIT_FORMS.some((form) => form.test(digits)) || !INTEGER_SUFFIXES.has(suffix)) {
    return undefined;
  }
  return { digits, suffix };
}

export function integerLiteralValue(digits: string): bigint | undefined {
  // Bound bigint work by significant digits. Keep the radix prefix and at least one digit.
  if (digits.length > 66) digits = digits.replace(/^(0[xb]?)0+(?=.)/i, '$1');
  if (digits.length > 66) return undefined;
  return BigInt(/^0[0-7]+$/.test(digits) ? `0o${digits.slice(1)}` : digits);
}

/** Equivalent literal extents denote one array type in declarations and calls. */
export function canonicalArrayExtent(text: string): string {
  const literal = splitIntegerLiteral(text.replaceAll("'", ''));
  return (literal && integerLiteralValue(literal.digits)?.toString()) ?? text;
}
