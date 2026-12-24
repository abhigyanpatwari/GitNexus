import { matrixApi } from './helpers.js';
import { registerGenericFields, type Case } from '../../helpers/generic-field-receiver.js';
const CASES: readonly Case[] = [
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
