const INT_MAX = 2_147_483_647n;
const UINT_MAX = 4_294_967_295n;
const LONG_MAX = 9_223_372_036_854_775_807n;
const ULONG_MAX = (1n << 64n) - 1n;

function positiveIntegerType(value: bigint, suffix: string): string {
  const isLong = suffix.includes('l');
  const isUnsigned = suffix.includes('u');
  if ((isLong && isUnsigned) || value > LONG_MAX) return 'ulong';
  if (isLong) return 'long';
  if (value > UINT_MAX) return isUnsigned ? 'ulong' : 'long';
  return isUnsigned || value > INT_MAX ? 'uint' : 'int';
}

/** The special int.MinValue and long.MinValue spellings require a directly
 * negated decimal token. Unary minus otherwise promotes uint to long.
 * `directNegation` is false for forms like `-(2147483648)`, where the minus
 * applies to a parenthesized value and must not take the MinValue shortcut. */
function negativeIntegerType(
  type: string,
  value: bigint,
  token: string,
  suffix: string,
  directNegation: boolean,
): string {
  const decimal = !/^0[xb]/iu.test(token);
  if (directNegation && decimal && !suffix && value === INT_MAX + 1n) return 'int';
  if (directNegation && decimal && !suffix.includes('u') && value === LONG_MAX + 1n) return 'long';
  if (type === 'ulong') return '';
  return type === 'uint' ? 'long' : type;
}

export function integerLiteralType(
  text: string,
  sign = '+',
  options?: { directNegation?: boolean },
): { type: string; constantValue?: string } {
  const suffix = /[ul]{1,2}$/iu.exec(text)?.[0].toLowerCase() ?? '';
  const token = text.slice(0, text.length - suffix.length).replaceAll('_', '');
  let value: bigint;
  try {
    value = BigInt(token);
  } catch {
    return { type: '' };
  }
  if (value > ULONG_MAX) return { type: '' };
  let type = positiveIntegerType(value, suffix);
  if (sign === '-') {
    type = negativeIntegerType(type, value, token, suffix, options?.directNegation !== false);
    if (!type) return { type: '' };
    value = -value;
  }
  return { type, constantValue: value.toString() };
}
