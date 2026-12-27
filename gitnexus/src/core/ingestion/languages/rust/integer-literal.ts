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
export function rustConstInteger(
  text: string,
  type: string | undefined,
  permitsOverflow: () => boolean,
): string | undefined {
  if (!type || !/^[iu](?:8|16|32|64|128|size)$/.test(type)) return;
  const negative = text.startsWith('-');
  if (negative && type.startsWith('u')) return;
  const digits = negative ? text.slice(1).trimStart() : text;
  const suffix = INTEGER_SUFFIX.exec(digits)?.[0];
  if (suffix && suffix !== type) return;
  const magnitude = unsignedMagnitude(digits);
  // rustc rejects magnitudes beyond u128 even with overflowing_literals allowed.
  if (magnitude === undefined || magnitude >= 1n << 128n) return;
  const value = negative ? -magnitude : magnitude;
  const convert = type.startsWith('i') ? BigInt.asIntN : BigInt.asUintN;
  // Cargo source roots carry no information about the compilation target.
  // Without a known pointer width require the same value on 16/32/64-bit Rust.
  const pointerSized = type.endsWith('size');
  const truncated = convert(pointerSized ? 16 : Number(type.slice(1)), value);
  if (pointerSized && (truncated !== convert(32, value) || truncated !== convert(64, value)))
    return;
  if (truncated !== value && !permitsOverflow()) return;
  return 'integer:' + truncated;
}
