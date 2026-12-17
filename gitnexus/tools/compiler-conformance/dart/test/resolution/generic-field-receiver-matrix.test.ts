import * as matrixApi from '../../../support/fixtures.js';
import {
  registerGenericFields,
  type Case,
} from '../../../../../test/helpers/generic-field-receiver.js';
const CASES: readonly Case[] = [
  {
    name: 'dart',
    file: 'a.dart',
    source: `
class User {}
class Repo<T> { void save(User x) {} }
class Plain { void save(User x) {} }
class GenericSvc {
  Repo<User> repo = Repo<User>();
  void runGeneric(User u) { this.repo.save(u); }
}
class ControlSvc {
  Plain plain = Plain();
  void runControl(User u) { this.plain.save(u); }
}
`,
    rows: [
      {
        caller: 'runControl',
        targets: ['Method:a.dart:Plain.save#1'],
        note: 'control',
      },
      {
        caller: 'runGeneric',
        targets: ['Method:a.dart:Repo.save#1'],
        note: 'ALREADY CORRECT — same caveat as the Swift row: initializer of the identical generic type, so it pins the INITIALIZER path. `annotation-only-swift-dart` pins the annotation on its own.',
        pairsWith: 'runControl',
      },
    ],
  },
];

const { it } = matrixApi;
registerGenericFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
