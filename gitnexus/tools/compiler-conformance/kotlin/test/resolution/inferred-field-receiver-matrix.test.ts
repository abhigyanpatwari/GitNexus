import * as matrixApi from '../../../support/fixtures.js';
import {
  registerInferredFields,
  type LanguageCase,
} from '../../../../../test/helpers/inferred-field-receiver.js';
const { it } = matrixApi;
// ── Kotlin ───────────────────────────────────────────────────────────────────
const KT_FILE = 'src/app.kt';
const KT_SOURCE = `class Inner {
    fun compute(v: Int): Int { return v * 2 }
}

class Outer {
    fun inner(): Inner { return Inner() }
}

class ControlLocal {
    fun run(x: Int): Int {
        val o = Outer()
        return o.inner().compute(x)
    }
}

class InferredField {
    val p = Outer()
    fun run(x: Int): Int {
        return this.p.inner().compute(x)
    }
}
`;

const CASES: readonly LanguageCase[] = [
  {
    language: 'kotlin',
    file: KT_FILE,
    source: KT_SOURCE,
    rows: [
      {
        name: 'control-local',
        callerId: `Method:${KT_FILE}:ControlLocal.run#1`,
        // Only this run constructs Outer. The field initializer runs during construction.
        targets: [
          `Class:${KT_FILE}:Outer`,
          `Method:${KT_FILE}:Inner.compute#1`,
          `Method:${KT_FILE}:Outer.inner#0`,
        ],
        status: 'resolves',
      },
      {
        name: 'inferred-field',
        callerId: `Method:${KT_FILE}:InferredField.run#1`,
        targets: [`Method:${KT_FILE}:Inner.compute#1`, `Method:${KT_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
    ],
  },
];

registerInferredFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
