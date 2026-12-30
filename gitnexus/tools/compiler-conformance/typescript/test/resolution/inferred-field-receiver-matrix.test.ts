import * as matrixApi from '../../../support/fixtures.js';
import {
  registerInferredFields,
  type LanguageCase,
} from '../../../../../test/helpers/inferred-field-receiver.js';
// ── TypeScript ───────────────────────────────────────────────────────────────
const TS_FILE = 'src/app.ts';
const TS_SOURCE = `export class Inner { compute(v: number): number { return v * 2; } }
export class Outer { inner(): Inner { return new Inner(); } }
export class ControlLocal { run(x: number): number { const o = new Outer(); return o.inner().compute(x); } }
export class ControlTypedField { private p: Outer = new Outer(); run(x: number): number { return this.p.inner().compute(x); } }
export class InferredField { private p = new Outer(); run(x: number): number { return this.p.inner().compute(x); } }
export class AssignedField { private q; constructor() { this.q = new Outer(); } run(x: number): number { return this.q.inner().compute(x); } }
export class Alien { inner(): Inner { return new Inner(); } }
export class CallbackThis {
  private p = new Outer();
  attach(el: any): void { el.addEventListener('click', function () { this.p = new Alien(); }); }
  run(x: number): number { return this.p.inner().compute(x); }
}
export class ObjectLiteralThis {
  private p = new Outer();
  build(): unknown { return { m() { this.p = new Alien(); } }; }
  run(x: number): number { return this.p.inner().compute(x); }
}
export class StaticThis {
  private p = new Outer();
  static make(): void { this.p = new Alien(); }
  run(x: number): number { return this.p.inner().compute(x); }
}
export class StaticFieldSameName {
  private p = new Outer();
  static p = new Alien();
  run(x: number): number { return this.p.inner().compute(x); }
}
export class StaticAnnotatedFieldSameName {
  private r: Outer = new Outer();
  static r: Alien = new Alien();
  run(x: number): number { return this.r.inner().compute(x); }
}
export class StaticReadTwin {
  private p = new Outer();
  static p = new Alien();
  run(x: number): number { return this.p.inner().compute(x); }
}
export class StaticReadOnly {
  static q = new Alien();
}
export class StaticReader {
  readTwin(x: number): number { return StaticReadTwin.p.inner().compute(x); }
  readOnly(x: number): number { return StaticReadOnly.q.inner().compute(x); }
}
export const moduleLocal = new Outer();
export function runModuleLocal(x: number): number { return moduleLocal.inner().compute(x); }
this.moduleLocal = new Alien();
`;

const CASES: readonly LanguageCase[] = [
  {
    language: 'typescript',
    file: TS_FILE,
    source: TS_SOURCE,
    rows: [
      {
        name: 'control-local',
        callerId: `Method:${TS_FILE}:ControlLocal.run#1`,
        targets: [
          `Class:${TS_FILE}:Outer`,
          `Method:${TS_FILE}:Inner.compute#1`,
          `Method:${TS_FILE}:Outer.inner#0`,
        ],
        status: 'resolves',
      },
      {
        name: 'control-typed-field',
        callerId: `Method:${TS_FILE}:ControlTypedField.run#1`,
        targets: [`Method:${TS_FILE}:Inner.compute#1`, `Method:${TS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'inferred-field',
        callerId: `Method:${TS_FILE}:InferredField.run#1`,
        targets: [`Method:${TS_FILE}:Inner.compute#1`, `Method:${TS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'assigned-field',
        callerId: `Method:${TS_FILE}:AssignedField.run#1`,
        targets: [`Method:${TS_FILE}:Inner.compute#1`, `Method:${TS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // ── The wrong-`this` guard rows ────────────────────────────────────────
      //
      // Each of the next four writes `this.p = new Alien()` from a context
      // where `this` is NOT an instance of the class the binding would land on,
      // and each one is a shape the context-free version of the `this.<field> =
      // new …` pattern accepted. The receiver they must NOT retype is
      // `private p = new Outer()`, already typed by its initializer, so the
      // pattern's `>=` tie-break (later match wins at equal source strength)
      // OVERWROTE the field's real type.
      //
      // `Alien` deliberately declares `inner()` too. That is what keeps these
      // rows honest: a wrong binding does not empty the target set, it swaps
      // `Outer.inner#0` for `Alien.inner#0`. Asserting the exact set therefore
      // fails on the defect instead of passing vacuously the way an
      // expected-empty row would — and the last row is a module local, not a
      // field, so it also pins that the marker cannot escape a class at all.
      {
        name: 'callback-this-does-not-retype-the-field',
        callerId: `Method:${TS_FILE}:CallbackThis.run#1`,
        targets: [`Method:${TS_FILE}:Inner.compute#1`, `Method:${TS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'object-literal-this-does-not-retype-the-field',
        callerId: `Method:${TS_FILE}:ObjectLiteralThis.run#1`,
        targets: [`Method:${TS_FILE}:Inner.compute#1`, `Method:${TS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'static-this-does-not-retype-the-instance-field',
        callerId: `Method:${TS_FILE}:StaticThis.run#1`,
        targets: [`Method:${TS_FILE}:Inner.compute#1`, `Method:${TS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'module-level-this-does-not-retype-a-module-local',
        callerId: `Function:${TS_FILE}:runModuleLocal`,
        targets: [`Method:${TS_FILE}:Inner.compute#1`, `Method:${TS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // ── …and a static FIELD is not the instance field of that name ────────
      //
      // The four rows above all guard the ASSIGNMENT form (`this.x = new …`).
      // A static field DECLARATION reaches the same Class scope without any
      // `this` at all, and JS/TS keep static and instance members in separate
      // namespaces, so `p = new Outer(); static p = new Alien();` is legal and
      // `this.p` is `Outer`. Both bindings carried the same source strength, so
      // the `>=` tie-break handed the field to whichever pattern matched LAST —
      // the static one — and `this.p.inner()` resolved to `Alien.inner`.
      //
      // Written the same swap-not-empty way as the guard rows: `Alien` declares
      // `inner()`, so the defect produces a DIFFERENT non-empty target set and
      // this positive assertion cannot pass vacuously.
      //
      // The annotated twin is a separate row because it is a separate pattern
      // (`@type-binding.annotation`, not `@type-binding.constructor`) and it
      // collides at the `annotation` strength rather than `constructor-inferred`
      // — a fix that only guarded the initializer form would leave it red.
      {
        name: 'static-field-does-not-retype-the-instance-field',
        callerId: `Method:${TS_FILE}:StaticFieldSameName.run#1`,
        targets: [`Method:${TS_FILE}:Inner.compute#1`, `Method:${TS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'static-annotated-field-does-not-retype-the-instance-field',
        callerId: `Method:${TS_FILE}:StaticAnnotatedFieldSameName.run#1`,
        targets: [`Method:${TS_FILE}:Inner.compute#1`, `Method:${TS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // ── WHAT DROPPING THE STATIC BINDING COSTS, MEASURED ──────────────────
      //
      // The three rows above are bought by DROPPING a `static` field's type
      // binding outright (`isStaticClassFieldBinding` in
      // `languages/typescript/captures.ts`), because `Scope.typeBindings` is one
      // map per Class scope with no static/instance split, so the static twin
      // cannot be recorded without colliding with the instance one. The two rows
      // here are the other side of that trade. They exist because the cost was
      // described in a comment and pinned by nothing — a cost no row measures is
      // a cost nobody notices changing (#2807 review, S7).
      //
      // Both were measured by disabling the drop and rebuilding. What the trade
      // actually bought and sold:
      //
      //   shape                      with the drop      without it
      //   -------------------------  -----------------  ------------------
      //   `this.p` (instance twin)   Outer  ✓ correct    Alien  ✗ wrong
      //   `Host.p` (static twin)     Outer  ✗ WRONG      Alien  ✓ correct
      //   `Host.q` (static, no twin) — none, missed      Alien  ✓ correct
      //
      // The `Host.q` cell has moved since, without touching the drop: the
      // class-level receiver route types ONE hop from the static Property node's
      // initializer type, so `Host.q.m()` now resolves `Alien.m` (the second row
      // below). Only the twin row still pays the trade in full.
      //
      // So the trade is NOT the "missed edge beats a wrong one" the comment on
      // `isStaticClassFieldBinding` claims, and this row is why that comment now
      // says otherwise. For a class with BOTH twins the wrong edge did not go
      // away, it MOVED — a static read now picks up the INSTANCE twin's type.
      // The trade is still right, because `this.p` is overwhelmingly the more
      // common access and a rarely-written `Host.p` is the cheaper place to be
      // wrong; but it is a wrong edge, and it is recorded as one rather than
      // described as a missing one.
      //
      // Asserted as a POSITIVE target: this row goes red when the static read
      // starts resolving `Alien` — which is what closing S7 properly looks like.
      // It is a pin on today's measured behaviour, NOT an endorsement of it.
      {
        name: 'static-read-of-a-same-name-twin-picks-up-the-instance-type',
        callerId: `Method:${TS_FILE}:StaticReader.readTwin#1`,
        targets: [`Method:${TS_FILE}:Inner.compute#1`, `Method:${TS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // The static-only shape — no instance twin, so nothing at all is left in
      // the map. This was the genuine MISSED edge, and the common static shape.
      // The class-level receiver route does not read the map: it types
      // `StaticReadOnly.q` from the static Property NODE, which now carries the
      // type its initializer constructs when the field declares none. So the
      // first hop resolves to `Alien.inner` — and not to `Outer.inner`, which
      // `Alien` shares the name with, so this cannot pass on a wrong type.
      //
      // `Inner.compute` is still absent, and that is the remaining gap: the
      // second hop's receiver `StaticReadOnly.q.inner()` goes through the
      // compound fold, which types a field step only from the class-scope map
      // the static binding is kept out of.
      {
        name: 'static-read-without-a-twin-types-from-its-initializer',
        callerId: `Method:${TS_FILE}:StaticReader.readOnly#1`,
        targets: [`Method:${TS_FILE}:Alien.inner#0`],
        status: 'resolves',
      },
    ],
  },
];

const { it } = matrixApi;
registerInferredFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
