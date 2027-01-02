import { admitsUndefined, field, literal, optionalField, pick, Service, literalToken, literalCount, optionalCode, optionalToken, disabled, enabled, grouped } from './signature';
export function strict(service: Service) {
  pick(null);
  pick(undefined);
  service.pick(null);
  service.pick(undefined);
  literal(null);
  field({ text: null });
  field({ text: undefined });
}

export function defaultOptionalFields() {
  const result = optionalField({ text: undefined });
  result.read();
  optionalField({});
  optionalField({ text: null });
  admitsUndefined({ text: undefined });
}

export function equal(value: number | undefined) {
  if (value === undefined) return pick(value);
  return pick(value);
}

export function checkedType(value: number | undefined) {
  if (typeof value === 'undefined') return pick(value);
  return pick(value);
}

export function absent(value: string | null | undefined) {
  if (value == null) return pick(value);
  return pick(value);
}

function fallback(value?: string): string { return value ?? ''; }

function resolve(value: string): 'required';
function resolve(value?: string): 'optional';
function resolve(value: unknown): 'other';
function resolve(value?: unknown): string { return String(value); }

export function forward(value?: string, count?: number) {
  fallback(value);
  resolve(value);
  resolve(count);
  if (value !== undefined) resolve(value);
}

export function guarded(value: string | null | undefined, other?: string) {
  if (value?.includes('x')) resolve(value);
  if (!value?.length) resolve(value);
  if (value?.length === 0) resolve(value);
  if (value?.length === undefined) resolve(value);
  if (value?.[0] === 'x') resolve(value);
  if (value?.length || value?.trim()) resolve(value);
  if (value?.length) resolve(other);
  if (!value?.includes('x')) return;
  fallback(value);
}

export function changed(value: string | null) {
  if (value?.length) {
    value = null;
    resolve(value);
  }
}
export function unset(value: string | undefined) {
  value = undefined;
  resolve(value);
}

export function compare(value: string | undefined, size: number, maybe?: number) {
  if (value?.length === size) resolve(value);
  else resolve(value);
  if (value?.length === maybe) resolve(value);
  if (value?.length === 1 || value?.length === 2) resolve(value);
  if (value?.length === 1 || value?.length !== 2) resolve(value);
  if (value?.length === 1 || value?.length === maybe) resolve(value);
}

export function shadowed(value: string | undefined, undefined: number) {
  if (value?.length !== undefined) resolve(value);
  else resolve(value);
}

export function defaultValue(value: string | undefined, replacement: string) {
  value ??= replacement;
  resolve(value);
}

export function conditionalWrite(value: string | undefined) {
  if (value?.length || (value = '')) resolve(value);
  else resolve(value);
  resolve(value);
}

export function shortCircuit(value: string | undefined, enabled: boolean) {
  if (enabled && (value = 'x')) resolve(value);
  resolve(value);
}

export function scopedWrite(value: string | undefined) {
  { const undefined = 'set'; value = undefined; }
  resolve(value);
}

export function scopedTest(value: string | undefined) {
  {
    const undefined = 1;
    if (value?.length === undefined) value = 'set';
    resolve(value);
  }
}

function classify(value: 'direct'): 0;
function classify(value: string): 1;
function classify(value: unknown): 2;
function classify(value: unknown): number {
  if (value === 'direct') return 0;
  return typeof value === 'string' ? 1 : 2;
}

export function impossibleBranches(value: 'home' | 'away', other: string | undefined) {
  if (value) classify(value);
  else classify(value);
  if (other?.length && (other = undefined)) classify(other);
  else classify(other);
}

export function widened(value: string | undefined) {
  if (value || (value = 'text')) classify(value);
  else classify(value);
}

export function guardedCopy(value: string | undefined, input: string | undefined) {
  if (!input) return;
  const first = 1, second = true;
  let rest = 2;
  value = input;
  return resolve(value);
}

export function computedSize(value: string | undefined, options: { size: number }) {
  const expected = options.size;
  if (value?.length === expected) return resolve(value);
}

export function optionalSize(value: string | undefined, options: { size?: number }) {
  const expected = options.size;
  if (value?.length === expected) return resolve(value);
}

export function comparedSize(value: string | undefined, expected: number | undefined) {
  if (value?.length === expected) resolve(value);
  if (expected && value?.length === expected) resolve(value);
  if (value?.length === expected && expected) resolve(value);
}

export function literalUnions(
  token: 'ok' | undefined,
  input: string | undefined,
  sign: 0 | 1,
  choice: 'x|y' | 'z',
) {
  literalToken('x|y');
  literalToken('x');
  literalToken('y');
  literalToken('');
  literalToken(choice);
  literalToken(null);
  literalCount(-1);
  literalCount(2);
  literalCount(sign);
  optionalCode(1n);
  optionalCode(3n);
  optionalCode(true);
  optionalCode(undefined);
  optionalToken(token);
  optionalToken(input);
  optionalToken(null);
}

enum Token { First = 'x|y', Other = 'y' }
enum Count { Zero, Two = 2 }

export function enumValues() {
  literalToken(Token.First);
  literalToken(Token.Other);
  literalCount(Count.Zero);
  literalCount(Count.Two);
  grouped('x|y');
  grouped('x');
  grouped('z');
  grouped('end');
}

export function guardedFlags(flag: boolean | undefined, state: boolean | 'ok') {
  if (!flag) disabled(flag);
  if (flag !== true) disabled(flag);
  disabled(flag);
  if (state) enabled(state);
  if (state !== false) enabled(state);
  enabled(state);
}

export function shadowedUndefined(undefined: string) {
  optionalToken(undefined);
  optionalToken(void 0);
}

export function localUndefined() {
  {
    const undefined = 'bad';
    optionalToken(undefined);
  }
  optionalToken(undefined);
}

export function matchingUndefined(undefined: 'ok') {
  optionalToken(undefined);
}

export function nullableUndefined(undefined: null) {
  optionalToken(undefined);
}

export function narrowUndefined(undefined: 'ok' | 'bad') {
  if (undefined === 'ok') optionalToken(undefined);
  if ('bad' === undefined) optionalToken(undefined);
}

export function typeOfUndefined(undefined: string | undefined) {
  if (typeof undefined === 'undefined') optionalToken(undefined);
  if (typeof undefined === 'string') optionalToken(undefined);
  optionalToken(void 0);
}

export function writeUndefined() {
  let undefined: 'ok' | 'bad' = 'ok';
  optionalToken(undefined);
  undefined = 'bad';
  optionalToken(undefined);
}
