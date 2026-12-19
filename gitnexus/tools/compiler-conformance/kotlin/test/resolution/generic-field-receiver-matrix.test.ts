import * as matrixApi from '../../../support/fixtures.js';
import {
  registerGenericFields,
  type Case,
} from '../../../../../test/helpers/generic-field-receiver.js';
const CASES: readonly Case[] = [
  {
    name: 'kotlin',
    file: 'A.kt',
    source: `
class User
interface Repo<T> { fun save(x: T) }
class UserRepo : Repo<User> { override fun save(x: User) {} }
interface Plain { fun save(x: User) }
class PlainRepo : Plain { override fun save(x: User) {} }
class GenericSvc(private val repo: Repo<User>) {
  fun runGeneric(u: User) { repo.save(u) }
}
class ControlSvc(private val plain: Plain) {
  fun runControl(u: User) { plain.save(u) }
}
`,
    rows: [
      {
        caller: 'runControl',
        targets: ['Method:A.kt:Plain.save#1', 'Method:A.kt:PlainRepo.save#1'],
        note: 'control',
      },
      {
        caller: 'runGeneric',
        targets: ['Method:A.kt:Repo.save#1', 'Method:A.kt:UserRepo.save#1'],
        note: 'ALREADY CORRECT. Pinned against regression.',
        pairsWith: 'runControl',
      },
    ],
  },
  // ── Generic SPELLINGS ─────────────────────────────────────────────────────
  // The rows above all use the simplest possible generic, `Repo<User>`. A fix
  // that only handles that spelling is not a fix, so these pin the shapes real
  // code actually writes: a nullable generic, a wildcard, a raw type, a nested
  // generic, and a multi-argument one.
  //
  // READ THE LANGUAGE BEFORE READING THE ROW. Java, Kotlin and Rust erase type
  // arguments at INTERPRET time, so their spellings never reach the shared
  // lookup at all and their rows pass with or without it — they are regression
  // pins for the interpret-time path, and they cannot fail on a revert of the
  // shared change. The discriminating spelling rows are the TypeScript, C# and
  // Python ones: `ts-multiarg-generic` and `ts-python-nested-and-multiarg`.
  {
    name: 'kotlin-nullable-generic',
    file: 'A.kt',
    source: `
class User
interface Repo<T> { fun save(x: T) }
class UserRepo : Repo<User> { override fun save(x: User) {} }
class Svc(private val repo: Repo<User>?) {
  fun runNullableGeneric(u: User) { repo?.save(u) }
}
`,
    rows: [
      {
        caller: 'runNullableGeneric',
        targets: ['Method:A.kt:Repo.save#1', 'Method:A.kt:UserRepo.save#1'],
        note: 'nullable generic `Repo<User>?` — decoration and type arguments compose. INTERPRET-TIME PATH: cannot fail on a revert of the shared lookup.',
      },
    ],
    unpaired:
      'one row, and no non-generic control field on purpose: this case adds a SPELLING (`Repo<User>?`) to a language whose control/generic pair is the `kotlin` case',
  },
  // ── Class-level (static) member receivers ─────────────────────────────────
  // `ts-reach-shapes` pins the TypeScript spelling among its other reach
  // shapes. Kotlin reaches the same Case 6 by a different syntax — a
  // `companion object` rather than a `static` modifier — and was equally broken
  // for its non-generic control, so it gets its own case rather than a row.
  {
    name: 'kotlin-companion-static-member',
    file: 'A.kt',
    source: `
class User
interface Repo<T> { fun save(x: T) }
class UserRepo : Repo<User> { override fun save(x: User) {} }
interface Plain { fun save(x: User) }
class PlainRepo : Plain { override fun save(x: User) {} }
class Holder {
  companion object {
    lateinit var repo: Repo<User>
    lateinit var plain: Plain
  }
}
class StaticSvc {
  fun runKtStatic(u: User) { Holder.repo.save(u) }
  fun runKtStaticControl(u: User) { Holder.plain.save(u) }
}
`,
    rows: [
      {
        caller: 'runKtStaticControl',
        targets: ['Method:A.kt:Plain.save#1', 'Method:A.kt:PlainRepo.save#1'],
        note: 'control: a NON-generic companion member, emitting nothing before Case 6. Both members here are interface-typed so the pair is count-comparable, unlike the TypeScript one.',
      },
      {
        caller: 'runKtStatic',
        targets: ['Method:A.kt:Repo.save#1', 'Method:A.kt:UserRepo.save#1'],
        note: '`Holder.repo.save(u)` through a `companion object` member matches its control exactly, fan-out included. Kotlin erases type arguments at interpret time, so this row is about the class-level RECEIVER and nothing else — which is the point: the gap was never about generics in any language that reached it.',
        pairsWith: 'runKtStaticControl',
      },
    ],
  },
];

const { it } = matrixApi;
registerGenericFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
