import { matrixApi } from './helpers.js';
import { registerGenericFields, type Case } from '../../helpers/generic-field-receiver.js';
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
  {
    name: 'python',
    file: 'a.py',
    source: `
from typing import Generic, TypeVar

T = TypeVar("T")

class User:
    pass

class Repo(Generic[T]):
    def save(self, x):
        pass

class Plain:
    def save(self, x):
        pass

class GenericSvc:
    def __init__(self, repo: Repo[User]):
        self.repo = repo

    def run_generic(self, u: User) -> None:
        self.repo.save(u)

class ControlSvc:
    def __init__(self, plain: Plain):
        self.plain = plain

    def run_control(self, u: User) -> None:
        self.plain.save(u)
`,
    rows: [
      {
        caller: 'run_control',
        targets: ['Method:a.py:Plain.save#1'],
        note: 'control',
      },
      {
        caller: 'run_generic',
        targets: ['Method:a.py:Repo.save#1'],
        note: '#2833: fixed by base-name erasure in the Python interpreter — the bracket spelling never reached the `<`-gated generic branch',
        pairsWith: 'run_control',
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

  {
    name: 'php-typed-property',
    file: 'a.php',
    source: `<?php
class User {}
class Repo { public function save(User $x) {} }
class Plain { public function save(User $x) {} }
class GenericSvc {
    private Repo $repo;
    public function runGeneric(User $u) { $this->repo->save($u); }
}
class ControlSvc {
    private Plain $plain;
    public function runControl(User $u) { $this->plain->save($u); }
}
`,
    rows: [
      {
        caller: 'runControl',
        targets: ['Method:a.php:Plain.save#1'],
        note: 'control',
      },
      {
        caller: 'runGeneric',
        targets: ['Method:a.php:Repo.save#1'],
        note: 'PHP has no generic type syntax — `private Repo<User> $repo;` is a parse error — so a NATIVE typed property is the closest analogue and is pinned so neither the shared change nor the new docblock pass can regress it. The docblock spelling PHP actually uses for generics is a separate capture path with its own case below; this row must keep passing whatever that one does.',
        // Newly swept: this case always had a control and a generic row in one
        // fixture and was simply absent from the hand-maintained list the sweep
        // used to be — which is the failure mode deriving it from the rows
        // removes.
        pairsWith: 'runControl',
      },
    ],
  },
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
  {
    name: 'php-docblock-property',
    file: 'a.php',
    source: `<?php
class User {}
class Repo { public function save(User $x) {} }
class Plain { public function save(User $x) {} }
class DocSvc {
    /** @var Repo<User> */
    private $repo;
    /** @var Plain */
    private $plain;
    /** @var Repo[] */
    private $many;
    /** @var list<User> */
    private $listed;
    /** @var Repo|Plain */
    private $united;
    public function runPhpDocGeneric(User $u) { $this->repo->save($u); }
    public function runPhpDocControl(User $u) { $this->plain->save($u); }
    public function runPhpDocArray(User $u) { $this->many->save($u); }
    public function runPhpDocList(User $u) { $this->listed->save($u); }
    public function runPhpDocUnion(User $u) { $this->united->save($u); }
}
`,
    rows: [
      {
        caller: 'runPhpDocControl',
        targets: ['Method:a.php:Plain.save#1'],
        note: 'control: a NON-generic `@var Plain` on an untyped property bound nothing either, which is what makes the row below a docblock gap rather than a generics one',
      },
      {
        caller: 'runPhpDocGeneric',
        targets: ['Method:a.php:Repo.save#1'],
        note: '`@var Repo<User>` — the only spelling PHP has for a generic field, and the reason the arguments are erased in the PHP capture rather than left to the shared lookup: `normalizePhpType` reduces `X<Y>` to `Y` for the foreach/element convention, so passing the spelling through bound the field to `User` and emitted `User::save`. A WRONG edge, so the erasure happens before that rule can read it.',
        pairsWith: 'runPhpDocControl',
      },
      {
        caller: 'runPhpDocArray',
        targets: [],
        note: 'DECLINE, pinned: `@var Repo[]` types an ARRAY. Binding it to `Repo` would claim `$this->many->find(...)` for a repository class, so the array spelling emits no field binding at all — `extractPropertyElementType` reads the same annotation for `foreach`, and the two readings must not collide.',
      },
      {
        caller: 'runPhpDocList',
        targets: [],
        note: 'DECLINE, pinned: `@var list<User>` erases to `list`, which PHP has no type for — so the only class it could ever bind is a workspace class that happens to be called `list`, i.e. exactly the wrong-edge direction. Compared case-folded rather than by listing spellings.',
      },
      {
        caller: 'runPhpDocUnion',
        targets: [],
        note: 'DECLINE, pinned, and NOT by a rule of the docblock pass: `Repo|Plain` reaches the same `normalizePhpType` a native `private Repo|Plain $x;` goes through and is rejected there. The row is here because "delegated" is a claim about behaviour, and this is the measurement of it.',
      },
    ],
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
  // ── Erased base names must be GROUNDED ────────────────────────────────────
  // Reaching a declaration by name alone binds whatever the workspace declares
  // under that name. Python is where this bites hardest — it reduces
  // `Mapped[User]` to `Mapped` at capture time, so every such receiver arrives
  // as a bare class name with nothing to distinguish it from one — and
  // `sqlalchemy.orm.Mapped` beside a workspace `class Mapped` is not a
  // hypothetical collision.
  {
    name: 'py-erased-grounding',
    file: 'a.py',
    source: `
from models import User
from sqlalchemy.orm import Mapped

class Local:
    def ping(self, u):
        pass

def run_param(m: Mapped[User], u: User) -> None:
    m.save(u)

def run_local_control(l: Local, u: User) -> None:
    l.ping(u)

def run_head_chain(m: Mapped[User], u: User) -> None:
    m.inner.ping()

class InferredSvc:
    def __init__(self, m: Mapped[User]):
        self.m = m

    def run_inferred_field(self, u: User) -> None:
        self.m.save(u)

class AnnotatedSvc:
    m: Mapped[User]

    def run_annotated_field(self, u: User) -> None:
        self.m.save(u)
`,
    extraFiles: {
      'models.py': `
class User:
    def touch(self):
        pass
`,
      'other.py': `
class Inner:
    def ping(self):
        pass

class Mapped:
    inner: Inner

    def save(self, x):
        pass
`,
      'b.py': `
class BUser:
    pass

def run_no_import_channel(m: Mapped[BUser], u: BUser) -> None:
    m.save(u)
`,
    },
    rows: [
      {
        caller: 'run_local_control',
        targets: ['Method:a.py:Local.ping#1'],
        note: 'ANTI-VACUITY CONTROL: an ordinary same-file parameter receiver in the same module as the refusal below. Without it the empty row would also be what a file that stopped parsing produces.',
      },
      {
        caller: 'run_head_chain',
        targets: [],
        note: 'The unresolved external import of Mapped owns the name throughout compound receiver lookup. `m.inner.ping()` cannot borrow the unrelated workspace Mapped class; the same-file and no-import-channel rows retain positive controls.',
      },
      {
        caller: 'run_param',
        targets: [],
        note: 'THE REFUSAL: `Mapped[User]` no longer binds the unrelated workspace `class Mapped` in `other.py` (measured as `Method:other.py:Mapped.save#1` before). The erased base name is admitted only on a ground that connects this site to that declaration, and none holds — the name is imported from a module the workspace does not contain, `other.py` is a different file, and the index knows no `Mapped` template family.',
      },
      {
        caller: 'run_no_import_channel',
        targets: ['Method:other.py:Mapped.save#1'],
        note: 'THE GROUND THAT ADMITS, pinned so the refusal above cannot be read as "erased names never resolve": `b.py` imports nothing at all, so its failure to import `Mapped` is no evidence of anything, and the workspace-wide index answers. Identical spelling to `run_param`, opposite answer, and the file\'s import channel is the only difference.',
      },
      {
        caller: 'run_inferred_field',
        targets: [],
        note: 'THE FIELD-SIDE REFUSAL, and the row that says the grounding is no longer PARAMETER-side only: `self.m.save(u)` on a field inferred from the constructor parameter now declines exactly as `run_param` does. The wrong edge was never a defect in the grounding — the structural fold applied it and refused correctly — it was that a declined fold falls THROUGH to the text cascade by design, and the cascade held its own ungrounded copy of the member-typing lookup that re-minted the refused target from the workspace index. Both routes now ask through one lookup.',
      },
      {
        caller: 'run_annotated_field',
        targets: [],
        note: 'THE SAME REFUSAL FROM AN EXPLICIT ANNOTATION, which is what proves the fix is not about the binding SOURCE: a class-level `m: Mapped[User]` and a constructor-inferred `self.m` reach the identical answer, as they always did — both wrong before, both empty now. The receiver spelling was never the discriminator either; the two spellings simply entered different lookups, and only one of them was grounded.',
      },
    ],
    unpaired:
      'the rows are grounding routes and refusals, three of them asserted EMPTY, and `run_local_control` is an ANTI-VACUITY control for those rather than a count to match',
  },
  // The mirrors. A grounding rule is only as good as what it still admits, and
  // these are the four shapes that would break if it were tightened: two Python
  // channels (same-file and imported), a C++ `#include` — which materializes no
  // lexical binding whatever, so the index is its only channel — and a C#
  // cross-namespace reference with no `using`.
  {
    name: 'py-generic-grounding-mirrors',
    file: 'a.py',
    source: `
from typing import Generic, TypeVar
from repo import CrossRepo

T = TypeVar("T")

class User:
    pass

class SameRepo(Generic[T]):
    def save(self, x):
        pass

def run_same_file(r: SameRepo[User], u: User) -> None:
    r.save(u)

def run_imported(r: CrossRepo[User], u: User) -> None:
    r.save(u)
`,
    extraFiles: {
      'repo.py': `
from typing import Generic, TypeVar

T = TypeVar("T")

class CrossRepo(Generic[T]):
    def save(self, x):
        pass
`,
    },
    rows: [
      {
        caller: 'run_same_file',
        targets: ['Method:a.py:SameRepo.save#1'],
        note: 'MIRROR: a genuine same-file `SameRepo[User]` still resolves — the declaration is in the file the site is in, which is a ground on its own',
      },
      {
        caller: 'run_imported',
        targets: ['Method:repo.py:CrossRepo.save#1'],
        note: 'MIRROR: a genuine imported `CrossRepo[User]` still resolves — the import binds the name in the scope chain, the strongest ground. The two classes are named differently on purpose so neither can answer for the other.',
      },
    ],
    unpaired:
      "both rows are generic and both are MIRRORS — shapes the grounding rule must still admit — so neither is the other's control; Python's control/generic pair is the `python` case",
  },
];

const { it } = matrixApi;
registerGenericFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
