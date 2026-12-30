import * as matrixApi from '../../../support/fixtures.js';
import {
  registerGenericFields,
  type Case,
} from '../../../../../test/helpers/generic-field-receiver.js';
const CASES: readonly Case[] = [
  // ── DOCBLOCK-declared field types ─────────────────────────────────────────
  // JavaScript has no type annotations at all and PHP cannot spell a generic in
  // its own syntax, so for both languages a docblock is the ONLY way a field
  // declares one — and neither bound anything, generic or not. Both now
  // synthesize the same annotation-strength `@type-binding` the native syntax
  // emits, so no resolution-side code distinguishes them.
  {
    name: 'js-docblock-field',
    file: 'a.js',
    source: `
export class User {}
export class Repo { save(x) {} }
export class Plain { save(x) {} }
export class GenericSvc {
  /** @type {Repo<User>} */
  repo;
  runJsGeneric(u) { this.repo.save(u); }
}
export class ControlSvc {
  /** @type {Plain} */
  plain;
  runJsControl(u) { this.plain.save(u); }
}
`,
    rows: [
      {
        caller: 'runJsControl',
        targets: ['Method:a.js:Plain.save#1'],
        note: 'control, and the row that says this was never a generics gap: a NON-generic `@type {Plain}` bound nothing either before the docblock pass',
      },
      {
        caller: 'runJsGeneric',
        targets: ['Method:a.js:Repo.save#1'],
        note: '`@type {Repo<User>}` on a class field. `Repo` is an ordinary class here because JavaScript has no way to declare a generic one — the type ARGUMENT is the part that has to survive the docblock and then erase, and it does, matching the control exactly.',
        pairsWith: 'runJsControl',
      },
    ],
  },
];

const { it } = matrixApi;
registerGenericFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
