import * as matrixApi from '../../../support/fixtures.js';
import {
  registerGenericFields,
  type Case,
} from '../../../../../test/helpers/generic-field-receiver.js';
const CASES: readonly Case[] = [
  {
    name: 'typescript',
    file: 'a.ts',
    source: `
export class User {}
export interface Repo<T> { save(x: T): void; }
export class UserRepo implements Repo<User> { save(x: User): void {} }
export interface Plain { save(x: User): void; }
export class PlainRepo implements Plain { save(x: User): void {} }
export class GenericSvc {
  private repo: Repo<User>;
  constructor(r: Repo<User>) { this.repo = r; }
  runGeneric(u: User): void { this.repo.save(u); }
}
export class ControlSvc {
  private plain: Plain;
  constructor(p: Plain) { this.plain = p; }
  runControl(u: User): void { this.plain.save(u); }
}
`,
    rows: [
      {
        caller: 'runControl',
        targets: ['Method:a.ts:Plain.save#1', 'Method:a.ts:PlainRepo.save#1'],
        note: 'control: interface-typed field, primary + dispatch fan-out',
      },
      {
        caller: 'runGeneric',
        targets: ['Method:a.ts:Repo.save#1', 'Method:a.ts:UserRepo.save#1'],
        note: '#2833: generic-typed field matches the control exactly, primary + fan-out',
        pairsWith: 'runControl',
      },
    ],
  },
  {
    name: 'ts-local-vs-field',
    file: 'a.ts',
    source: `
export class User {}
export interface Repo<T> { save(x: T): void; }
export class UserRepo implements Repo<User> { save(x: User): void {} }
export class Svc {
  private field: Repo<User>;
  constructor(r: Repo<User>) { this.field = r; }
  viaField(u: User): void { this.field.save(u); }
  viaLocal(u: User): void { const local: Repo<User> = this.field; local.save(u); }
  viaParam(p: Repo<User>, u: User): void { p.save(u); }
}
`,
    rows: [
      {
        caller: 'viaLocal',
        targets: ['Method:a.ts:Repo.save#1', 'Method:a.ts:UserRepo.save#1'],
        note: 'MUTATION CONTROL: a local of the identical generic type resolves today',
      },
      {
        caller: 'viaParam',
        targets: ['Method:a.ts:Repo.save#1', 'Method:a.ts:UserRepo.save#1'],
        note: 'MUTATION CONTROL: a parameter of the identical generic type resolves today',
      },
      {
        caller: 'viaField',
        targets: ['Method:a.ts:Repo.save#1', 'Method:a.ts:UserRepo.save#1'],
        note: 'the whole bug in one file — same type, same class, only the FIELD lost it',
      },
    ],
    unpaired:
      'its three rows pin the IDENTICAL target list for a local, a parameter and a field of the same generic type, which is a stronger statement than an equal COUNT — and none of the three is a non-generic control',
  },
  {
    name: 'neg-type-parameter',
    file: 'a.ts',
    source: `
export class T { foo(): void {} }
export class Plain { foo(): void {} }
export class Box<TItem> {
  private t: TItem;
  constructor(t: TItem) { this.t = t; }
  run(): void { this.t.foo(); }
}
export class Box2<T> {
  private t: T;
  constructor(t: T) { this.t = t; }
  run2(): void { this.t.foo(); }
}
export class BoxControl {
  private p: Plain;
  constructor(p: Plain) { this.p = p; }
  runPlain(): void { this.p.foo(); }
}
`,
    rows: [
      {
        caller: 'runPlain',
        targets: ['Method:a.ts:Plain.foo#0'],
        note: 'ANTI-VACUITY CONTROL for the two negatives below, and the reason it must be here: both of them are empty now, so without an ordinary field receiver resolving in this same fixture the case could go green on a repo that never parsed.',
      },
      {
        caller: 'run',
        targets: [],
        note: 'NEGATIVE: an unbounded type parameter denotes no declaration — no edge, ever',
      },
      {
        caller: 'run2',
        targets: [],
        note: "THE FALSE EDGE, now closed: a workspace `class T` used to answer for the type parameter `T`. Visibility was never the defect — `export class T` is declared, exported and lexically in scope, so no grounding rule could decline it, and `T` carries no type arguments so it never entered the generic path either. Only `Box2`'s own declared `typeParameters` record that `T` means something else inside it, and `findClassBindingInScope` now refuses a name a lexically enclosing declaration binds as a parameter.",
      },
    ],
    unpaired:
      'the two rows under test are asserted EMPTY on purpose and `runPlain` is an ANTI-VACUITY control for them, not a yardstick: pairing an empty row against it would pin 0 !== 1 forever and say nothing about type parameters',
  },
  {
    name: 'neg-bounded-type-parameter',
    file: 'a.ts',
    source: `
export interface Repo { save(): void; }
export class RepoImpl implements Repo { save(): void {} }
export class Box<T extends Repo> {
  private t: T;
  private direct: Repo;
  constructor(t: T, d: Repo) { this.t = t; this.direct = d; }
  run(): void { this.t.save(); }
  runDirect(): void { this.direct.save(); }
}
`,
    rows: [
      {
        caller: 'run',
        targets: ['Method:a.ts:Repo.save#0', 'Method:a.ts:RepoImpl.save#0'],
        note: 'a BOUNDED type parameter now resolves THROUGH its bound, with the same interface-dispatch fan-out a field of the bound produces. It comes for free with the parameter list that declines the UNBOUNDED case one fixture up: refusing `T` requires knowing `Box` declares it, and the same entry carries `extends Repo`. Resolving to the bound is the sound direction — every `T` here IS a `Repo` — so this is a deliberate semantics expansion, not fallout.',
        // Was a PINNED NON-MATCH while a bounded type parameter resolved to
        // nothing. It now resolves THROUGH the bound, so it matches a field of
        // that bound exactly — which is the claim the row makes.
        pairsWith: 'runDirect',
      },
      {
        caller: 'runDirect',
        targets: ['Method:a.ts:Repo.save#0', 'Method:a.ts:RepoImpl.save#0'],
        note: 'THE YARDSTICK for the row above: a field of the BOUND itself, in the same class of the same fixture. The two are now asserted to the same target set, which is the whole claim — resolving through a bound must land where naming the bound lands, not merely somewhere.',
      },
    ],
  },
  // ── Container-name collision: making an unguarded policy visible ───────────
  // Base-name erasure is not scoped to user-defined types. A workspace class
  // whose name collides with a standard container now answers for a field
  // annotated with that container, and the multi-argument shape is exactly
  // where the container ALLOW-LISTS decline to help, so nothing else competes.
  // Both rows are measured; both are what this project wants when the workspace
  // really does declare the class (the annotation names it, so the edge is
  // right), and both would emit nothing if it did not.
  {
    name: 'container-name-collision',
    file: 'a.ts',
    source: `
export class User { save(): void {} }
export class Map { save(): void {} }
export class Plain { save(): void {} }
export class TsSvc {
  private m: Map<string, User>;
  private plain: Plain;
  constructor(m: Map<string, User>, p: Plain) { this.m = m; this.plain = p; }
  runTsContainer(): void { this.m.save(); }
  runTsControl(): void { this.plain.save(); }
}
`,
    extraFiles: {
      'A.cs': `
class CsUser { public void Save() {} }
class Dictionary { public void Save() {} }
class CsPlain { public void Save() {} }
class CsSvc {
  private Dictionary<string, CsUser> d;
  private CsPlain plain;
  public void RunCsContainer() { this.d.Save(); }
  public void RunCsControl() { this.plain.Save(); }
}
`,
    },
    rows: [
      { caller: 'runTsControl', targets: ['Method:a.ts:Plain.save#0'], note: 'control (TS)' },
      { caller: 'RunCsControl', targets: ['Method:A.cs:CsPlain.Save#0'], note: 'control (C#)' },
      {
        caller: 'runTsContainer',
        targets: ['Method:a.ts:Map.save#0'],
        note: 'INTENDED, and new: `Map<string, User>` binds the workspace `class Map`, not the value type `User`. The annotation names `Map`, so naming `Map` is the right answer; the row exists because base-name erasure reaches it on the shared path with no container guard, and that policy should be readable here rather than inferred from an absence.',
        pairsWith: 'runTsControl',
      },
      {
        caller: 'RunCsContainer',
        targets: ['Method:A.cs:Dictionary.Save#0'],
        note: 'INTENDED, and new: same policy in C# for `Dictionary<string, CsUser>`. `CsUser` also declares `Save()` and does NOT receive the edge, which is what proves the base name won rather than the container allow-list unwrapping to the value type.',
        pairsWith: 'RunCsControl',
      },
    ],
  },
  {
    name: 'ts-multiarg-generic',
    file: 'a.ts',
    source: `
export class User {}
export class Key {}
export interface Handler<K, V> { handle(k: K, v: V): void; }
export class Svc {
  private h: Handler<Key, User>;
  constructor(h: Handler<Key, User>) { this.h = h; }
  run(k: Key, u: User): void { this.h.handle(k, u); }
}
`,
    rows: [
      {
        caller: 'run',
        targets: ['Method:a.ts:Handler.handle#2'],
        note: 'multi-argument generic `Handler<Key, User>` — the container allow-lists deliberately ignore multi-arg shapes, so this only resolves via base-name erasure. DISCRIMINATING: TypeScript is on the shared path.',
      },
    ],
    unpaired:
      "one row, adding the multi-argument SPELLING `Handler<Key, User>`; TypeScript's control/generic pair is the `typescript` case",
  },
  {
    name: 'ts-python-nested-and-multiarg',
    file: 'a.ts',
    source: `
export class User {}
export interface Repo<T> { save(x: T): void; }
export class UserRepo implements Repo<User> { save(x: User): void {} }
export class NestSvc {
  private nested: Repo<Repo<User>>;
  constructor(n: Repo<Repo<User>>) { this.nested = n; }
  runTsNested(u: User): void { this.nested.save(u); }
}
`,
    extraFiles: {
      'a.py': `
from typing import Generic, TypeVar

T = TypeVar("T")
K = TypeVar("K")
V = TypeVar("V")

class PyUser:
    pass

class PyKey:
    pass

class PyRepo(Generic[T]):
    def save(self, x):
        pass

class PyHandler(Generic[K, V]):
    def handle(self, k, v):
        pass

class PyNestSvc:
    def __init__(self, nested: PyRepo[PyRepo[PyUser]]):
        self.nested = nested

    def run_py_nested(self, u: PyUser) -> None:
        self.nested.save(u)

class PyMultiSvc:
    def __init__(self, h: PyHandler[PyKey, PyUser]):
        self.h = h

    def run_py_multiarg(self, k: PyKey, u: PyUser) -> None:
        self.h.handle(k, u)
`,
    },
    rows: [
      {
        caller: 'runTsNested',
        // No `UserRepo.save`, and that is the #2912 filter doing its job rather
        // than the receiver failing to resolve: `UserRepo implements Repo<User>`
        // is an implementor of a DIFFERENT instantiation from this receiver's
        // `Repo<Repo<User>>`, so no dispatch through it can reach `UserRepo`.
        // The primary edge to the interface's own declaration is unaffected,
        // which is what still proves the receiver typed correctly here.
        targets: ['Method:a.ts:Repo.save#1'],
        note: 'DISCRIMINATING nested generic: TypeScript reaches the shared lookup, unlike the Java/Kotlin/Rust spelling rows above',
      },
      {
        caller: 'run_py_nested',
        targets: ['Method:a.py:PyRepo.save#1'],
        note: 'DISCRIMINATING nested generic in the SQUARE-bracket spelling, `PyRepo[PyRepo[PyUser]]`',
      },
      {
        caller: 'run_py_multiarg',
        targets: ['Method:a.py:PyHandler.handle#2'],
        note: 'DISCRIMINATING multi-argument generic in the square-bracket spelling, `PyHandler[PyKey, PyUser]` — the shape the container allow-lists decline',
      },
    ],
    unpaired:
      'every row is a generic spelling, across two languages; the control/generic pairs for both live in the `typescript` and `python` cases',
  },
  // ── How the field is REACHED ──────────────────────────────────────────────
  // Every row above declares and uses the generic field in one file, in one
  // class, off `this`. These are the other ways `typeOfMemberOnClass` gets
  // there, in one fixture repo: through an import, through the MRO, through a
  // renamed import, through the module-HOISTED type-binding branch (the second
  // `resolveClassBindingForName` call this PR switched, which TypeScript is the
  // only language to reach today), and through a static member.
  {
    name: 'ts-reach-shapes',
    file: 'repo.ts',
    source: `
export class User {}
export interface Repo<T> { save(x: T): void; }
export class UserRepo implements Repo<User> { save(x: User): void {} }
export class Plain { save(x: User): void {} }
`,
    extraFiles: {
      'base.ts': `
import { Repo, User } from './repo';
export class Base {
  protected repo: Repo<User>;
  constructor(r: Repo<User>) { this.repo = r; }
}
`,
      'derived.ts': `
import { Base } from './base';
import { User } from './repo';
export class Derived extends Base {
  runInherited(u: User): void { this.repo.save(u); }
}
`,
      'holder.ts': `
import { Repo, User, Plain } from './repo';
export class Holder {
  static repo: Repo<User>;
  static plain: Plain;
}
export class StaticSvc {
  runStatic(u: User): void { Holder.repo.save(u); }
  runStaticControl(u: User): void { Holder.plain.save(u); }
}
`,
      'aliased.ts': `
import { Repo as R, User } from './repo';
export class AliasSvc {
  private r: R<User>;
  constructor(r: R<User>) { this.r = r; }
  runAliased(u: User): void { this.r.save(u); }
}
`,
      'hoist.ts': `
import { Repo, User } from './repo';
export class HoistSvc {
  private inner: Repo<User>;
  constructor(i: Repo<User>) { this.inner = i; }
  getRepo(): Repo<User> { return this.inner; }
  runHoisted(u: User): void { this.getRepo().save(u); }
}
`,
      'crossfile.ts': `
import { Repo, User } from './repo';
export class CrossSvc {
  private repo: Repo<User>;
  constructor(r: Repo<User>) { this.repo = r; }
  runCrossFile(u: User): void { this.repo.save(u); }
}
`,
    },
    rows: [
      {
        caller: 'runCrossFile',
        targets: ['Method:repo.ts:Repo.save#1', 'Method:repo.ts:UserRepo.save#1'],
        note: 'CROSS-FILE: the generic type is declared and imported from another file. Every other #2833 row is single-file.',
      },
      {
        caller: 'runInherited',
        targets: ['Method:repo.ts:Repo.save#1', 'Method:repo.ts:UserRepo.save#1'],
        note: 'INHERITANCE: the field is declared on the BASE class, so `typeOfMemberOnClass` finds it by walking the MRO — a different owner scope than the one the call is written in',
      },
      {
        caller: 'runAliased',
        targets: ['Method:repo.ts:Repo.save#1', 'Method:repo.ts:UserRepo.save#1'],
        note: 'IMPORT ALIAS: the field is annotated `R<User>` where `R` is `Repo` renamed at import. Base-name erasure yields `R`, which must still resolve through the alias.',
      },
      {
        caller: 'runHoisted',
        targets: [
          'Method:hoist.ts:HoistSvc.getRepo#0',
          'Method:repo.ts:Repo.save#1',
          'Method:repo.ts:UserRepo.save#1',
        ],
        note: 'MODULE-HOIST BRANCH: `this.getRepo().save(u)` types its step off a RETURN-type binding, which TypeScript hoists out of the class body onto the module scope — the second of the two `typeOfMemberOnClass` lookups this PR switched, and the one no other row reaches. The `getRepo` edge is the call itself and is part of the expectation.',
      },
      {
        caller: 'runStaticControl',
        targets: ['Method:repo.ts:Plain.save#1'],
        note: 'the control that CLASSIFIED the gap: a NON-generic static member receiver emitted nothing either, so `Holder.repo.save(u)` was never a generics failure. Case 6 closed both at once, and this row is the half that proves it was not a generics fix.',
      },
      {
        caller: 'runStatic',
        targets: ['Method:repo.ts:Repo.save#1', 'Method:repo.ts:UserRepo.save#1'],
        note: 'STATIC/class-level member receiver: `Holder.repo.save(u)` resolves, with the interface-dispatch fan-out every other reach shape in this fixture gets. A per-scope `typeBindings` map cannot hold both `repo` and `static repo` for one class, so Case 6 types the receiver off the static field DEF instead. The extra target relative to the control is the fan-out, not the staticness — `Repo` is an interface and `Plain` is a class.',
      },
    ],
    unpaired:
      '`runStaticControl` IS a control, but a class-typed one against an interface-typed generic, so the two differ by the dispatch fan-out BY DESIGN and an equal-count yardstick would misread it (the row notes say so); each row pins its exact target set instead, and the static REACH is swept as a pair by `kotlin-companion-static-member`, whose two sides are both class-typed',
  },
];

const { it } = matrixApi;
registerGenericFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
