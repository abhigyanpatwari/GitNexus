import * as matrixApi from '../../../support/fixtures.js';
import {
  registerInferredFields,
  type LanguageCase,
} from '../../../../../test/helpers/inferred-field-receiver.js';
const { it } = matrixApi;
// ── JavaScript ───────────────────────────────────────────────────────────────
const JS_FILE = 'src/app.js';
const JS_SOURCE = `export class Inner { compute(v) { return v * 2; } }
export class Outer { inner() { return new Inner(); } }
export class ControlLocal { run(x) { const o = new Outer(); return o.inner().compute(x); } }
export class InferredField { p = new Outer(); run(x) { return this.p.inner().compute(x); } }
export class AssignedField { constructor() { this.q = new Outer(); } run(x) { return this.q.inner().compute(x); } }
export class Alien { inner() { return new Inner(); } }
export class ObjectLiteralCtorThis {
  p = new Outer();
  build() { return { constructor() { this.p = new Alien(); } }; }
  run(x) { return this.p.inner().compute(x); }
}
export class StaticFieldSameName {
  p = new Outer();
  static p = new Alien();
  run(x) { return this.p.inner().compute(x); }
}
export class StaticCtorThis {
  p = new Outer();
  static constructor() { this.p = new Alien(); }
  run(x) { return this.p.inner().compute(x); }
}
export class StaticReadOnly {
  static q = new Alien();
}
export class StaticReader {
  readOnly(x) { return StaticReadOnly.q.inner().compute(x); }
}
`;

const CASES: readonly LanguageCase[] = [
  {
    language: 'javascript',
    file: JS_FILE,
    source: JS_SOURCE,
    rows: [
      {
        name: 'control-local',
        callerId: `Method:${JS_FILE}:ControlLocal.run#1`,
        targets: [
          `Class:${JS_FILE}:Outer`,
          `Method:${JS_FILE}:Outer.inner#0`,
          `Method:${JS_FILE}:Inner.compute#1`,
        ],
        status: 'resolves',
      },
      {
        name: 'inferred-field',
        callerId: `Method:${JS_FILE}:InferredField.run#1`,
        targets: [`Method:${JS_FILE}:Outer.inner#0`, `Method:${JS_FILE}:Inner.compute#1`],
        status: 'resolves',
      },
      {
        name: 'assigned-field',
        callerId: `Method:${JS_FILE}:AssignedField.run#1`,
        targets: [`Method:${JS_FILE}:Outer.inner#0`, `Method:${JS_FILE}:Inner.compute#1`],
        status: 'resolves',
      },
      // JavaScript's half of the wrong-`this` guard above. Its binding comes
      // from `synthesizeConstructorFieldBindings`, which was already bounded to
      // a `constructor` body's direct statements — but matched a
      // `method_definition` anywhere, and an object literal's members are
      // `method_definition` too. So a literal named-`constructor` method typed
      // the enclosing class's field, the one shape where `.js` still read this
      // source differently from `.ts` once TypeScript's pattern was nested.
      // Same swap-not-empty construction: `Alien` declares `inner()`.
      {
        name: 'object-literal-constructor-this-does-not-retype-the-field',
        callerId: `Method:${JS_FILE}:ObjectLiteralCtorThis.run#1`,
        targets: [`Method:${JS_FILE}:Outer.inner#0`, `Method:${JS_FILE}:Inner.compute#1`],
        status: 'resolves',
      },
      // JavaScript's half of the static-FIELD guard. Class fields are the one
      // place `.js` and `.ts` write the same declaration under different grammar
      // node names (`field_definition` vs `public_field_definition`), so the
      // predicate that reads `static` off them is shared rather than duplicated
      // — this row is what proves the JavaScript spelling is actually covered.
      {
        name: 'static-field-does-not-retype-the-instance-field',
        callerId: `Method:${JS_FILE}:StaticFieldSameName.run#1`,
        targets: [`Method:${JS_FILE}:Outer.inner#0`, `Method:${JS_FILE}:Inner.compute#1`],
        status: 'resolves',
      },
      // `static constructor() {}` is legal JavaScript — the reserved-name rule
      // applies to instance methods only — and its `this` is the CLASS. The
      // JavaScript constructor-field walk matched on the NAME alone, so this
      // shape typed the instance field exactly the way TypeScript's static
      // method did before `isStaticMethodThis`. Same swap-not-empty shape.
      {
        name: 'static-constructor-this-does-not-retype-the-field',
        callerId: `Method:${JS_FILE}:StaticCtorThis.run#1`,
        targets: [`Method:${JS_FILE}:Outer.inner#0`, `Method:${JS_FILE}:Inner.compute#1`],
        status: 'resolves',
      },
      // JavaScript's half of the TypeScript static-only row: a field typed by
      // nothing but its initializer, read through the class. JavaScript has no
      // annotation to fall back on, so the initializer is the only evidence
      // there is — the `Config.DEFAULT.validate()` shape.
      {
        name: 'static-read-without-a-twin-types-from-its-initializer',
        callerId: `Method:${JS_FILE}:StaticReader.readOnly#1`,
        targets: [`Method:${JS_FILE}:Alien.inner#0`, `Method:${JS_FILE}:Inner.compute#1`],
        status: 'resolves',
      },
    ],
  },
];

registerInferredFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
