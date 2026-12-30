/**
 * Null ternary initializers: `const s = c ? new Svc() : null`.
 *
 * A `null` arm adds no receiver type, so the variable is bound to the value
 * arm, in either position and for constructor, call, member-call and
 * identifier arms.
 *
 * A call arm keeps the overload the call selects, as `const r = parse(1)` does.
 * A `let` or `var` call arm is not bound: only a constant keeps the selected
 * overload, so a binding there would fall back to the first overload.
 *
 * `undefined` is not treated as nullish: it is an ordinary name, and a
 * parameter or local named `undefined` can hold another receiver. Those arms,
 * and two value arms, must never link a single guessed receiver; the
 * assertions allow a later fix to link them correctly.
 *
 * Every receiver class has a same-named `ping`, so a call that resolves by
 * name alone, or to the wrong arm, shows up as a wrong or extra target.
 */
import { describe, it, expect, getRelationships, useFixture } from '../../../support/fixtures.js';
import { registerNullTernaryCases } from '../../../../../test/helpers/null-ternary.js';

const TS_CLASSES = `export class Svc {
  ping(): void {}
  next(): Svc { return new Svc(); }
}
export class Other {
  ping(): void {}
}
`;

const TS_OVERLOADS = `export class A { m(): void {} }
export class B { m(): void {} }
export function parse(s: string): A;
export function parse(n: number): B;
export function parse(x: string | number): A | B {
  return typeof x === 'string' ? new A() : new B();
}
`;

const TS_USE = `import { Svc, Other } from './svc';
import { parse } from './overloads';

export function makeSvc(): Svc { return new Svc(); }

export function ctorOrNull(c: boolean) { const s = c ? new Svc() : null; s?.ping(); }
export function nullOrCtor(c: boolean) { const s = c ? null : new Svc(); s?.ping(); }
export function callOrNull(c: boolean) { const s = c ? makeSvc() : null; s?.ping(); }
export function nullOrMemberCall(c: boolean, x: Svc) { const s = c ? null : x.next(); s?.ping(); }
export function identOrNull(c: boolean, x: Svc) { var s = c ? x : null; s?.ping(); }

export function numberOverloadOrNull(c: boolean) { const r = c ? parse(1) : null; r?.m(); }
export function nullOrStringOverload(c: boolean) { const r = c ? null : parse('x'); r?.m(); }
export function mutableNumberOverloadOrNull(c: boolean) { let r = c ? parse(1) : null; r?.m(); }

export function annotatedNumberOrNull(c: boolean) { const r: any = c ? parse(1) : null; r?.m(); }
export function nullOrAnnotatedNumber(c: boolean) { const r: any = c ? null : parse(1); r?.m(); }

export function ctorOrUndefined(c: boolean) { const s = c ? new Svc() : undefined; s?.ping(); }
export function shadowedUndefined(c: boolean, undefined: Other) {
  const s = c ? new Svc() : undefined;
  s.ping();
}
export function twoValueArms(c: boolean) { const s = c ? new Svc() : new Other(); s.ping(); }
`;

registerNullTernaryCases(
  { describe, useFixture, register: ({ title, run }) => it(title, run) },
  'TypeScript',
  {
    'svc.ts': TS_CLASSES,
    'overloads.ts': TS_OVERLOADS,
    'use.ts': TS_USE,
  },
);

describe('TypeScript null ternary call arms keep the selected overload', () => {
  const result = useFixture('null-ternary-overloads', {
    'svc.ts': TS_CLASSES,
    'overloads.ts': TS_OVERLOADS,
    'use.ts': TS_USE,
  });
  const mOwners = (caller: string) =>
    getRelationships(result(), 'CALLS')
      .filter((r) => r.source === caller && r.target === 'm')
      .map((r) => r.rel.targetId);

  it('parse(1) beside null selects parse(n: number): B', () => {
    expect(mOwners('numberOverloadOrNull')).toEqual([expect.stringContaining('B.m')]);
  });

  it("parse('x') beside null selects parse(s: string): A", () => {
    expect(mOwners('nullOrStringOverload')).toEqual([expect.stringContaining('A.m')]);
  });

  it('a let parse(1) beside null never links the first overload A.m', () => {
    expect(mOwners('mutableNumberOverloadOrNull').some((id) => id.includes('A.m'))).toBe(false);
  });

  it.each(['annotatedNumberOrNull', 'nullOrAnnotatedNumber'])(
    '%s with an explicit type never binds to the first overload A.m',
    (caller) => {
      expect(mOwners(caller)).not.toContainEqual(expect.stringContaining('A.m'));
    },
  );
});
