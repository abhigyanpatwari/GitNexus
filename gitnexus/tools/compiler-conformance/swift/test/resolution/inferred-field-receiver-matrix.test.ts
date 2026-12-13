import * as matrixApi from '../../../support/fixtures.js';
import {
  registerInferredFields,
  type LanguageCase,
} from '../../../../../test/helpers/inferred-field-receiver.js';
// ── Swift ────────────────────────────────────────────────────────────────────
const SWIFT_FILE = 'src/app.swift';
const SWIFT_SOURCE = `class Inner {
  func compute(_ v: Int) -> Int { return v * 2 }
}

class Outer {
  func inner() -> Inner { return Inner() }
}

class ControlLocal {
  func run(_ x: Int) -> Int {
    let o = Outer()
    return o.inner().compute(x)
  }
}

class InferredField {
  let p = Outer()
  func run(_ x: Int) -> Int {
    return self.p.inner().compute(x)
  }
}

class OptionalAssignedField {
  var q: Outer?
  init() {
    self.q = Outer()
  }
  func run(_ x: Int) -> Int {
    return self.q!.inner().compute(x)
  }
}
`;

const CASES: readonly LanguageCase[] = [
  {
    language: 'swift',
    file: SWIFT_FILE,
    source: SWIFT_SOURCE,
    rows: [
      {
        name: 'control-local',
        callerId: `Function:${SWIFT_FILE}:ControlLocal.run#1`,
        targets: [
          `Class:${SWIFT_FILE}:Outer`,
          `Function:${SWIFT_FILE}:Inner.compute#1`,
          `Function:${SWIFT_FILE}:Outer.inner#0`,
        ],
        status: 'resolves',
      },
      {
        name: 'inferred-field',
        callerId: `Function:${SWIFT_FILE}:InferredField.run#1`,
        targets: [`Function:${SWIFT_FILE}:Inner.compute#1`, `Function:${SWIFT_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // Swift cannot declare a stored property with neither a type nor an
      // initializer, so its "assigned later" shape is an OPTIONAL field written
      // in `init` and read through a force-unwrap. Both halves were broken:
      // `var q: Outer?` put an `optional_type` between the annotation and the
      // `user_type` the query matched, so the field was never typed at all; and
      // `self.q!` is a `postfix_expression`, which the receiver walk did not
      // peel. Fixed together — this row needs both.
      {
        name: 'optional-assigned-field',
        callerId: `Function:${SWIFT_FILE}:OptionalAssignedField.run#1`,
        targets: [`Function:${SWIFT_FILE}:Inner.compute#1`, `Function:${SWIFT_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
    ],
  },
];

const { it } = matrixApi;
registerInferredFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
