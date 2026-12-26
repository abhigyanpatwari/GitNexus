import { field, literal, optionalField, pick, primitive, Service, literalToken, literalCount, optionalCode, optionalToken, disabled, enabled } from './signature';
export function loose(service: Service) {
  pick(null);
  pick(undefined);
  service.pick(null);
  service.pick(undefined);
  literal(null);
  literal(undefined);
  primitive(null);
  primitive(undefined);
  field({ text: null });
  field({ text: undefined });
  optionalField({ text: undefined });
}

export function fieldControls() {
  field({ text: 42 });
  field({ text: "ok" });
}

export function shadowed(undefined: number) {
  field({ text: undefined });
  optionalField({ text: undefined });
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

export function looseLiteralUnions(input: 'ok' | 'no') {
  literalToken('x|y');
  literalToken('y');
  literalToken(null);
  literalCount(-1);
  literalCount(0x1);
  literalCount(3);
  optionalCode(2n);
  optionalCode(null);
  optionalToken(null);
  optionalToken(input);
}

export function looseGuardedFlags(flag: boolean | undefined, state: boolean | 'ok') {
  if (!flag) disabled(flag);
  if (flag !== true) disabled(flag);
  disabled(flag);
  if (state) enabled(state);
  if (state !== false) enabled(state);
  enabled(state);
}

export function looseShadowedUndefined(undefined: unknown) {
  optionalToken(undefined);
  optionalToken(void 0);
}

export function looseNullableUndefined(undefined: null) {
  optionalToken(undefined);
}

export function looseLocalUndefined() {
  const undefined = false;
  optionalToken(undefined);
}
