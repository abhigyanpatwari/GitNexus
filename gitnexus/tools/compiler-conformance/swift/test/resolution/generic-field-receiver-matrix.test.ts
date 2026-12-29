import * as matrixApi from '../../../support/fixtures.js';
import {
  registerGenericFields,
  type Case,
} from '../../../../../test/helpers/generic-field-receiver.js';
const CASES: readonly Case[] = [
  {
    name: 'swift',
    file: 'A.swift',
    source: `
class User {}
class BoxRepo<T> { func save(x: User) {} }
class Plain { func save(x: User) {} }
class GenericSvc {
  let repo: BoxRepo<User> = BoxRepo<User>()
  func runGeneric(u: User) { repo.save(x: u) }
}
class ControlSvc {
  let plain: Plain = Plain()
  func runControl(u: User) { plain.save(x: u) }
}
`,
    rows: [
      {
        caller: 'runControl',
        targets: ['Function:A.swift:Plain.save#1'],
        note: 'control',
      },
      {
        caller: 'runGeneric',
        targets: ['Function:A.swift:BoxRepo.save#1'],
        note: 'ALREADY CORRECT — but the initializer is a constructor of the SAME generic type, so this row cannot separate "the annotation resolved" from "the construction resolved". It pins the INITIALIZER path only; `annotation-only-swift-dart` pins the annotation on its own.',
        pairsWith: 'runControl',
      },
    ],
  },
  // ── Annotation-only Swift and Dart ────────────────────────────────────────
  // The `swift` and `dart` cases above give the field an initializer of the
  // SAME generic type, so they cannot separate "the annotation resolved" from
  // "the construction resolved". Here the initializer cannot be the source: the
  // Swift property is an optional with no initializer, and the Dart one is
  // `late` with no initializer. Each has a non-generic control declared exactly
  // the same way, so a failure of the DECORATION (`?`, `late`) reads
  // differently from a failure of the type argument.
  {
    name: 'annotation-only-swift-dart',
    file: 'A.swift',
    source: `
class User {}
class BoxRepo<T> { func save(x: User) {} }
class Plain { func save(x: User) {} }
class AnnSvc {
  var repo: BoxRepo<User>?
  func runSwiftAnnotationOnly(u: User) { repo?.save(x: u) }
}
class AnnControl {
  var plain: Plain?
  func runSwiftAnnotationControl(u: User) { plain?.save(x: u) }
}
`,
    extraFiles: {
      'a.dart': `
class DUser {}
class DRepo<T> { void save(DUser x) {} }
class DPlain { void save(DUser x) {} }
class DAnnSvc {
  late DRepo<DUser> repo;
  void runDartAnnotationOnly(DUser u) { this.repo.save(u); }
}
class DAnnControl {
  late DPlain plain;
  void runDartAnnotationControl(DUser u) { this.plain.save(u); }
}
`,
    },
    rows: [
      {
        caller: 'runSwiftAnnotationControl',
        targets: ['Function:A.swift:Plain.save#1'],
        note: 'control (Swift), same optional decoration and no initializer',
      },
      {
        caller: 'runDartAnnotationControl',
        targets: ['Method:a.dart:DPlain.save#1'],
        note: 'control (Dart), same `late` and no initializer',
      },
      {
        caller: 'runSwiftAnnotationOnly',
        targets: ['Function:A.swift:BoxRepo.save#1'],
        note: 'the ANNOTATION alone types the receiver — no initializer exists to be the source',
        pairsWith: 'runSwiftAnnotationControl',
      },
      {
        caller: 'runDartAnnotationOnly',
        targets: ['Method:a.dart:DRepo.save#1'],
        note: 'the ANNOTATION alone types the receiver — `late` with no initializer',
        pairsWith: 'runDartAnnotationControl',
      },
    ],
  },
];

const { it } = matrixApi;
registerGenericFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
