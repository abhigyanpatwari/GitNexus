export const INTEGER_SUFFIX = /[iu](?:8|16|32|64|128|size)$/;
const RADIX_DIGITS: Readonly<Record<string, RegExp>> = {
  '0b': /^[01]+$/,
  '0o': /^[0-7]+$/,
  '0x': /^[\da-f]+$/i,
};

/** Bound conversion even for parser input containing thousands of digits.
 * Keep an overflow distinguishable from an unrecognized index expression. */
export function unsignedMagnitude(spelling: string): bigint | undefined {
  const raw = spelling.replace(INTEGER_SUFFIX, '').replaceAll('_', '');
  const prefix = /^0[box]/.exec(raw)?.[0] ?? '';
  const digits = raw.slice(prefix.length);
  const valid = RADIX_DIGITS[prefix] ?? /^\d+$/;
  if (!valid.test(digits)) return;
  const significant = digits.replace(/^0+/, '') || '0';
  if (significant.length > 128) return 1n << 128n;
  return BigInt(prefix + significant);
}

/** Compare literals in the declared const parameter's integer type. An
 * unsuffixed literal takes that type, an explicit suffix must agree. */
export function rustConstInteger(text: string, type: string | undefined): string | undefined {
  if (!type || !/^[iu](?:8|16|32|64|128|size)$/.test(type)) return;
  const negative = text.startsWith('-');
  if (negative && type.startsWith('u')) return;
  const digits = negative ? text.slice(1).trimStart() : text;
  const suffix = INTEGER_SUFFIX.exec(digits)?.[0];
  if (suffix && suffix !== type) return;
  const magnitude = unsignedMagnitude(digits);
  if (magnitude === undefined) return;
  const bits = type.endsWith('size') ? 64n : BigInt(type.slice(1));
  const limit = 1n << (type.startsWith('i') ? bits - 1n : bits);
  if (negative ? magnitude > limit : magnitude >= limit) return;
  return 'integer:' + (negative ? -magnitude : magnitude);
}
