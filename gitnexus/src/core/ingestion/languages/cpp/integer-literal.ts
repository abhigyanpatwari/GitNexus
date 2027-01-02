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
  if (text.includes("'")) {
    const invalid = /^[+-]?0x/i.test(text) ? /[^\da-f]'|'(?![\da-f])/i : /\D'|'(?!\d)/;
    if (invalid.test(text)) return;
  }
  return splitIntegerLiteral(text.replace(/^[+-]/, '').replaceAll("'", ''));
}

export function integerLiteralValue(digits: string): bigint | undefined {
  // Bound bigint work by significant digits. Keep the radix prefix and at least one digit.
  if (digits.length > 66) digits = digits.replace(/^(0[xb]?)0+(?=.)/i, '$1');
  if (digits.length > 66) return undefined;
  return BigInt(/^0[0-7]+$/.test(digits) ? `0o${digits.slice(1)}` : digits);
}

// Model the ASCII-compatible execution character sets used by our Clang and
// GCC checks. The index has no per-file execution charset flags. Within this
// range 'x', L'x' and 120 agree for a fixed parameter. Keep the prefix for
// auto: u8'x' has a type of its own since C++20. Leave larger values opaque
// because char signedness can differ.
export function characterId(text: string, deduced: boolean): string | undefined {
  const match = /^(u8|[LUu])?'(?:\\x([\da-fA-F]+)|\\([0-7]{1,3})|([^'\\\r\n]))'$/u.exec(text);
  if (!match) return;
  const [, prefix = '', hex, octal, plain] = match;
  const value = plain?.codePointAt(0) ?? Number.parseInt(hex ?? octal, hex ? 16 : 8);
  if (value > 127) return;
  return deduced ? String.raw`${prefix}'\x${value.toString(16)}'` : String(value);
}

const UINT32_MAX = 0xffffffffn;
const INT64_MAX = 0x7f_ff_ff_ff_ff_ff_ff_ffn;
const UINT64_MAX = 0xff_ff_ff_ff_ff_ff_ff_ffn;

// [lex.icon] Both LP64 and LLP64 select unsigned int for an unsuffixed
// non-decimal literal in this range, before trying signed long.
function implicitUnsignedInt(digits: string, value: bigint) {
  return digits.startsWith('0') && value > 0x7fffffffn && value <= UINT32_MAX;
}

function literalSuffix(literal: { digits: string; suffix: string }, value: bigint) {
  const suffix = literal.suffix.toLowerCase().replace(/^(l{1,2}|z)u$/, 'u$1');
  if (!suffix && implicitUnsignedInt(literal.digits, value)) return 'u';
  // Past int (and unsigned int for non-decimal forms), unsuffixed and
  // L have the same candidate sequence on LP64 and LLP64.
  if (!suffix && value > 0x7fffffffn && value <= INT64_MAX) return 'l';
  if (value <= UINT32_MAX || value > UINT64_MAX) return suffix;
  // Above UINT32_MAX a U suffix already selects unsigned long on
  // LP64 and unsigned long long on LLP64. Keep the spelling parseable.
  if (suffix === 'u' || suffix === 'ul') return 'u';
  // [lex.icon] A non-decimal literal can select an unsigned type even
  // without a U suffix. LL always tries unsigned long long last.
  if (!literal.digits.startsWith('0') || value <= INT64_MAX) return suffix;
  if (suffix === 'z') return 'uz';
  if (suffix === 'll') return 'ull';
  return !suffix || suffix === 'l' ? 'u' : suffix;
}

// A long can still have different widths. Preserve the radix category
// if the type or the result of unary minus depends on that choice.
function mayWrapBeforeConversion(digits: string, suffix: string, value: bigint) {
  if (!digits.startsWith('0')) return false;
  // At 2^32 and above even a 32-bit unsigned long cannot hold the
  // operand, so both models select a signed 64-bit type up to INT64_MAX.
  if (suffix === 'l' || suffix === 'z') return value > 0x7fffffffn && value <= UINT32_MAX;
  return value > INT64_MAX;
}

// Keep the literal type for a deduced parameter. Large literals without
// an unsigned suffix can deduce different types in different radices.
export function integerId(
  text: string,
  deduced: boolean,
  literal = splitIntegerArgument(text),
): string {
  if (!literal) return nonIntegerId(text, deduced);
  const value = integerLiteralValue(literal.digits);
  if (value === undefined) return text;
  const suffix = literalSuffix(literal, value);
  const unsigned = suffix.startsWith('u');
  const negative = value !== 0n && text.startsWith('-');
  // Non-decimal forms share the same candidate types. Keep them distinct
  // from decimal, but ignore digit separators, case and leading zeroes.
  if (
    !unsigned &&
    (negative || deduced) &&
    mayWrapBeforeConversion(literal.digits, suffix, value)
  ) {
    return (negative ? '-0x' : '0x') + value.toString(16) + suffix;
  }
  if (negative && unsigned) return negateUnsigned(value, suffix, deduced);
  return (negative ? '-' : '') + value + (deduced ? suffix : '');
}

// [expr.unary.op] Negation happens before conversion to the parameter
// type. LP64 and LLP64 agree on unsigned int and unsigned long long.
function negateUnsigned(value: bigint, suffix: string, deduced: boolean) {
  if (suffix === 'u' && value <= UINT32_MAX) {
    return BigInt.asUintN(32, -value).toString() + (deduced ? suffix : '');
  }
  // A size literal above UINT32_MAX requires a 64-bit size_t on the
  // supported data models. Retain its type for a deduced parameter.
  const wide = suffix === 'ull' || suffix === 'u' || (suffix === 'uz' && value > UINT32_MAX);
  if (wide && value <= UINT64_MAX) {
    const result = BigInt.asUintN(64, -value);
    // Writing a small result as 1u would narrow its deduced type.
    if (deduced && suffix === 'u' && result <= UINT32_MAX) return '-' + value + suffix;
    return result.toString() + (deduced ? suffix : '');
  }
  // Preserve the suffix when the operand's width is target-dependent.
  return '-' + value + suffix;
}

function nonIntegerId(text: string, deduced: boolean) {
  if (!deduced && text.includes('\0')) return text.slice(0, text.indexOf('\0'));
  if (!deduced && text === 'true') return '1';
  if (!deduced && text === 'false') return '0';
  return characterId(text, deduced) ?? text;
}

// A value forwarded to template<auto> has the parameter's declared type,
// even when the caller wrote a literal of a different type.
const PARAMETER_SUFFIXES = {
  // These parameter types have no integer-literal suffix. An internal
  // tag survives forwarding to auto until the next integral conversion.
  short: '\0short',
  'unsigned short': '\0unsigned short',
  'signed char': '\0signed char',
  'unsigned char': '\0unsigned char',
  wchar_t: '\0wchar_t',
  char8_t: '\0char8_t',
  char16_t: '\0char16_t',
  char32_t: '\0char32_t',
  unsigned: 'u',
  long: 'l',
  'unsigned long': 'ul',
  'long long': 'll',
  'unsigned long long': 'ull',
};
export type CppParameterKind =
  | { readonly typeName: string }
  | 'type'
  | 'value'
  | 'auto'
  | 'bool'
  | 'char'
  | keyof typeof PARAMETER_SUFFIXES;

export function isCppParameterKind(kind: unknown): kind is CppParameterKind {
  if (kind !== null && typeof kind === 'object')
    return 'typeName' in kind && typeof kind.typeName === 'string';
  return (
    typeof kind === 'string' &&
    (kind === 'type' ||
      kind === 'value' ||
      kind === 'auto' ||
      kind === 'bool' ||
      kind === 'char' ||
      Object.hasOwn(PARAMETER_SUFFIXES, kind))
  );
}

const SIGNED_INTEGERS = ['value', 'long', 'long long'] as const;
const UNSIGNED_INTEGERS = ['unsigned', 'unsigned long', 'unsigned long long'] as const;

export function valueParameterKind(text: string | undefined): CppParameterKind {
  if (!text) return { typeName: '' };
  if (text === 'int') return 'value';
  if (isCppParameterKind(text) && text !== 'type' && text !== 'value') return text;
  const words = text.split(/\s+/);
  if (!words.every((word) => ['signed', 'unsigned', 'long', 'short', 'int', 'char'].includes(word)))
    return { typeName: text };
  const unsigned = words.includes('unsigned');
  if (words.includes('short')) return unsigned ? 'unsigned short' : 'short';
  if (words.includes('char')) return unsigned ? 'unsigned char' : 'signed char';
  const width = words.filter((word) => word === 'long').length;
  const kinds = unsigned ? UNSIGNED_INTEGERS : SIGNED_INTEGERS;
  return kinds[width] ?? 'value';
}

// Forwarding one of these to auto must give the identity of a written literal.
const CHARACTER_PREFIXES: Partial<Record<CppParameterKind & string, string>> = {
  char: '',
  wchar_t: 'L',
  char8_t: 'u8',
  char16_t: 'u',
  char32_t: 'U',
};

// Widths common to the provider's LP64 and LLP64 targets. Exclude long,
// pointers and record layouts. The normalized base alone loses integer width.
// Types are spelled "unsigned int" and template arguments "unsigned".
export const BYTE_WIDTHS = new Map([
  ['bool', 1],
  ['char', 1],
  ['signed char', 1],
  ['unsigned char', 1],
  ['char8_t', 1],
  ['short', 2],
  ['unsigned short', 2],
  ['char16_t', 2],
  ['int', 4],
  ['unsigned', 4],
  ['unsigned int', 4],
  ['char32_t', 4],
  ['float', 4],
  ['long long', 8],
  ['unsigned long long', 8],
  ['double', 8],
]);

/** The value of sizeof(int), or the expression itself if the target decides it. */
export function measuredSize(id: string): string {
  const type = /^sizeof\((.*)\)$/.exec(id)?.[1];
  return BYTE_WIDTHS.get(type ?? '')?.toString() ?? id;
}

export function boundIntegerId(text: string, kind: (CppParameterKind & string) | undefined) {
  let id = integerId(text, kind === 'auto');
  if (!kind || kind === 'auto' || kind === 'type') return id;
  // sizeof has type size_t. A fixed parameter converts it before forwarding
  // it to auto, even when we cannot compute the target-dependent value.
  id = measuredSize(id);
  if (id.startsWith('sizeof(')) return id + '\0' + kind;
  if (kind === 'value' || !/^-?\d+$/.test(id)) return id;
  if (kind === 'bool') return id === '0' ? 'false' : 'true';
  const prefix = CHARACTER_PREFIXES[kind];
  const code = Number(id);
  if (prefix !== undefined && code >= 0 && code <= 127)
    return String.raw`${prefix}'\x${code.toString(16)}'`;
  return kind === 'char' ? id : id + PARAMETER_SUFFIXES[kind];
}

/** Equivalent literal extents denote one array type in declarations and calls. */
export function canonicalArrayExtent(text: string): string {
  if (text === 'true') return '1';
  const character = characterId(text, false);
  if (character) return character;
  if (text.startsWith('-') || text.includes('\0')) return integerId(text, false);
  const literal = splitIntegerArgument(text);
  return (literal && integerLiteralValue(literal.digits)?.toString()) ?? text;
}
