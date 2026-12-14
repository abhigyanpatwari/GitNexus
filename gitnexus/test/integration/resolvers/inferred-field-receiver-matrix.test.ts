import { matrixApi } from './helpers.js';
import {
  registerInferredFields,
  type LanguageCase,
} from '../../helpers/inferred-field-receiver.js';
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

// ── Python ───────────────────────────────────────────────────────────────────
const PY_FILE = 'src/app.py';
const PY_SOURCE = `class Inner:
    def compute(self, v):
        return v * 2


class Outer:
    def inner(self):
        return Inner()


class ControlLocal:
    def run(self, x):
        o = Outer()
        return o.inner().compute(x)


class AnnotatedField:
    def __init__(self):
        self.p: Outer = Outer()

    def run(self, x):
        return self.p.inner().compute(x)


class AssignedField:
    def __init__(self):
        self.q = Outer()

    def run(self, x):
        return self.q.inner().compute(x)


class ReassignedField:
    def __init__(self):
        self.r = Outer()
        self.r = self.rebuild()

    def rebuild(self):
        return Outer()

    def run(self, x):
        return self.r.inner().compute(x)
`;

// ── Ruby ─────────────────────────────────────────────────────────────────────
const RB_FILE = 'src/app.rb';
const RB_SOURCE = `class Inner
  def compute(v)
    v * 2
  end
end

class Outer
  def inner
    Inner.new
  end
end

class ControlLocal
  def run(x)
    o = Outer.new
    o.inner.compute(x)
  end
end

class AssignedField
  def initialize
    @q = Outer.new
  end

  def run(x)
    @q.inner.compute(x)
  end
end

class SingletonMethodSelfField
  def self.build
    @pool = Outer.new
  end

  def initialize
    @q = Outer.new
  end

  def run_self_ivar(x)
    @pool.inner.compute(x)
  end

  def run(x)
    @q.inner.compute(x)
  end
end

class SingletonClassSelfField
  class << self
    def build
      @cache = Outer.new
    end
  end

  def initialize
    @q = Outer.new
  end

  def run_self_ivar(x)
    @cache.inner.compute(x)
  end

  def run(x)
    @q.inner.compute(x)
  end
end

class ClassBodySelfField
  @shared = Outer.new

  def initialize
    @q = Outer.new
  end

  def run_self_ivar(x)
    @shared.inner.compute(x)
  end

  def run(x)
    @q.inner.compute(x)
  end
end

class Alien
  def inner
    Inner.new
  end
end

class ClassEvalBlockField
  Alien.class_eval do
    def warm
      @shared = Alien.new
    end
  end

  def initialize
    @q = Outer.new
  end

  def run_self_ivar(x)
    @shared.inner.compute(x)
  end

  def run(x)
    @q.inner.compute(x)
  end
end

class ClassNewBlockField
  Anon = Class.new do
    def warm
      @shared = Alien.new
    end
  end

  def initialize
    @q = Outer.new
  end

  def run_self_ivar(x)
    @shared.inner.compute(x)
  end

  def run(x)
    @q.inner.compute(x)
  end
end

class StructNewBlockField
  Pair = Struct.new(:x) do
    def warm
      @shared = Alien.new
    end
  end

  def initialize
    @q = Outer.new
  end

  def run_self_ivar(x)
    @shared.inner.compute(x)
  end

  def run(x)
    @q.inner.compute(x)
  end
end

class InstanceEvalBlockField
  def seed(other)
    other.instance_eval { @shared = Alien.new }
  end

  def initialize
    @q = Outer.new
  end

  def run_self_ivar(x)
    @shared.inner.compute(x)
  end

  def run(x)
    @q.inner.compute(x)
  end
end

class InstanceExecBlockField
  def seed(other)
    other.instance_exec { @shared = Alien.new }
  end

  def initialize
    @q = Outer.new
  end

  def run_self_ivar(x)
    @shared.inner.compute(x)
  end

  def run(x)
    @q.inner.compute(x)
  end
end

class DefineMethodBlockField
  define_method(:warm) { @shared = Alien.new }

  def initialize
    @q = Outer.new
  end

  def run_self_ivar(x)
    @shared.inner.compute(x)
  end

  def run(x)
    @q.inner.compute(x)
  end
end

class PlainBlockField
  def seed
    [1].each { @shared = Alien.new }
  end

  def initialize
    @q = Outer.new
  end

  def run_self_ivar(x)
    @shared.inner.compute(x)
  end

  def run(x)
    @q.inner.compute(x)
  end
end
`;

// ── PHP ──────────────────────────────────────────────────────────────────────
const PHP_FILE = 'src/app.php';
const PHP_SOURCE = `<?php
class Inner { public function compute($v) { return $v * 2; } }
class Outer { public function inner() { return new Inner(); } }
class ControlLocal {
  public function run($x) { $o = new Outer(); return $o->inner()->compute($x); }
}
class ControlTypedField {
  private Outer $p;
  public function __construct() { $this->p = new Outer(); }
  public function run($x) { return $this->p->inner()->compute($x); }
}
class AssignedField {
  private $q;
  public function __construct() { $this->q = new Outer(); }
  public function run($x) { return $this->q->inner()->compute($x); }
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
        targets: [`Class:${JS_FILE}:Outer`, `Method:${JS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'inferred-field',
        callerId: `Method:${JS_FILE}:InferredField.run#1`,
        targets: [`Method:${JS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'assigned-field',
        callerId: `Method:${JS_FILE}:AssignedField.run#1`,
        targets: [`Method:${JS_FILE}:Outer.inner#0`],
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
        targets: [`Method:${JS_FILE}:Outer.inner#0`],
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
        targets: [`Method:${JS_FILE}:Outer.inner#0`],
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
        targets: [`Method:${JS_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // JavaScript's half of the TypeScript static-only row: a field typed by
      // nothing but its initializer, read through the class. JavaScript has no
      // annotation to fall back on, so the initializer is the only evidence
      // there is — the `Config.DEFAULT.validate()` shape.
      {
        name: 'static-read-without-a-twin-types-from-its-initializer',
        callerId: `Method:${JS_FILE}:StaticReader.readOnly#1`,
        targets: [`Method:${JS_FILE}:Alien.inner#0`],
        status: 'resolves',
      },
    ],
  },
  {
    language: 'python',
    file: PY_FILE,
    source: PY_SOURCE,
    rows: [
      {
        name: 'control-local',
        callerId: `Method:${PY_FILE}:ControlLocal.run#1`,
        targets: [`Class:${PY_FILE}:Outer`, `Method:${PY_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'control-annotated-field',
        callerId: `Method:${PY_FILE}:AnnotatedField.run#1`,
        targets: [`Method:${PY_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'assigned-field',
        callerId: `Method:${PY_FILE}:AssignedField.run#1`,
        targets: [`Method:${PY_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // A method call is not a construction. `self.r = Outer()` followed by
      // `self.r = self.rebuild()` must keep the FIRST binding: both would sit
      // in the weakest tier, so accepting `self.rebuild()` as a constructor let
      // the later one displace the real type and the field went untyped again —
      // measured as zero CALLS edges before `constructorCallTypeName` learned to
      // reject a callee rooted at the receiver. This row fails without that
      // rejection, which is the only reason it exists.
      {
        name: 'reassigned-from-method-call',
        callerId: `Method:${PY_FILE}:ReassignedField.run#1`,
        targets: [`Method:${PY_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
    ],
  },
  {
    language: 'ruby',
    file: RB_FILE,
    source: RB_SOURCE,
    rows: [
      {
        name: 'control-local',
        callerId: `Method:${RB_FILE}:ControlLocal.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'assigned-field',
        callerId: `Method:${RB_FILE}:AssignedField.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // ── An `@ivar` is only an INSTANCE field when `self` is an instance ────
      //
      // The three `*-self-ivar` rows below all write `@x = Outer.new` where
      // Ruby's `self` is the CLASS object, not an instance: inside
      // `def self.build`, inside a `class << self` body, and directly in the
      // class body. None of those ivars exists on an instance, so an instance
      // method reading them reads `nil` and must resolve NOTHING. Hoisting the
      // binding to the Class scope regardless of whose `self` owns it fabricated
      // an `Outer.inner` edge from a receiver that is never assigned.
      //
      // Each is PAIRED with an `*-instance-ivar` row on the SAME class that
      // writes `@q` from `initialize` and must still resolve both links. The
      // pairing is what keeps the empty rows honest: an empty expectation passes
      // vacuously if the fixture never reached the ivar-field machinery at all,
      // so the partner row asserts a NON-empty result through the very same
      // class. Break the hoist entirely and the partner goes red; keep the
      // unconditional hoist and the empty row goes red.
      {
        name: 'singleton-method-self-ivar',
        callerId: `Method:${RB_FILE}:SingletonMethodSelfField.run_self_ivar#1`,
        targets: [],
        status: 'known-gap',
      },
      {
        name: 'singleton-method-instance-ivar',
        callerId: `Method:${RB_FILE}:SingletonMethodSelfField.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'singleton-class-self-ivar',
        callerId: `Method:${RB_FILE}:SingletonClassSelfField.run_self_ivar#1`,
        targets: [],
        status: 'known-gap',
      },
      {
        name: 'singleton-class-instance-ivar',
        callerId: `Method:${RB_FILE}:SingletonClassSelfField.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'class-body-self-ivar',
        callerId: `Method:${RB_FILE}:ClassBodySelfField.run_self_ivar#1`,
        targets: [],
        status: 'known-gap',
      },
      {
        name: 'class-body-instance-ivar',
        callerId: `Method:${RB_FILE}:ClassBodySelfField.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // ── A BLOCK's `self` is chosen by its RECEIVER, not by where it is written ─
      //
      // The three shapes above are the ones a `self`-keyword search finds. They
      // are not the whole family: a `def` written inside a BLOCK attaches to
      // whatever that block's receiver made the default definee, so
      // `Other.class_eval do def warm; @shared = Alien.new; end end` writes a
      // field of `Other` — while the walk that only knew about singletons fell
      // straight through the block, reached the enclosing LEXICAL class, and
      // published `Alien` as that class's field type. Measured, before the fix:
      // every `run_self_ivar` below emitted `Alien.inner#0` + `Inner.compute#1`
      // from a receiver that is `nil` on every instance of its own class.
      //
      // The rows use `Alien` rather than `Outer` on purpose. A wrong bind then
      // shows up as the ALIEN type's edge, which is unmistakably an ownership
      // failure; had they reused `Outer` a regression would emit the same
      // targets the correct rows expect and read as an ordinary miss.
      //
      // The fix keys on the block NODES (`do … end`, `{ … }`), never on the
      // call that owns them, so these row names are representative rather than
      // exhaustive: `module_eval`, `class_exec`, `Module.new`, `Data.define`
      // and `refine` all parse to one of the same two block nodes and are
      // covered by the identical path. An enumeration of rebinding call NAMES
      // could not be complete anyway — `def helper(&b) = Foo.class_eval(&b)`
      // rebinds a block it merely receives, and nothing at the block's own
      // syntax reveals that.
      {
        name: 'class-eval-block-self-ivar',
        callerId: `Method:${RB_FILE}:ClassEvalBlockField.run_self_ivar#1`,
        targets: [],
        status: 'known-gap',
      },
      {
        name: 'class-eval-block-instance-ivar',
        callerId: `Method:${RB_FILE}:ClassEvalBlockField.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'class-new-block-self-ivar',
        callerId: `Method:${RB_FILE}:ClassNewBlockField.run_self_ivar#1`,
        targets: [],
        status: 'known-gap',
      },
      {
        name: 'class-new-block-instance-ivar',
        callerId: `Method:${RB_FILE}:ClassNewBlockField.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'struct-new-block-self-ivar',
        callerId: `Method:${RB_FILE}:StructNewBlockField.run_self_ivar#1`,
        targets: [],
        status: 'known-gap',
      },
      {
        name: 'struct-new-block-instance-ivar',
        callerId: `Method:${RB_FILE}:StructNewBlockField.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // `instance_eval` / `instance_exec` differ from the three above in shape,
      // not just in name: the write is DIRECT in a brace block inside an
      // ordinary instance method, with no `def` between it and the block. The
      // old walk reached `method(seed)`, set its flag, and bound the field —
      // the same wrong answer by a different route, so it needs its own row.
      {
        name: 'instance-eval-block-self-ivar',
        callerId: `Method:${RB_FILE}:InstanceEvalBlockField.run_self_ivar#1`,
        targets: [],
        status: 'known-gap',
      },
      {
        name: 'instance-eval-block-instance-ivar',
        callerId: `Method:${RB_FILE}:InstanceEvalBlockField.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'instance-exec-block-self-ivar',
        callerId: `Method:${RB_FILE}:InstanceExecBlockField.run_self_ivar#1`,
        targets: [],
        status: 'known-gap',
      },
      {
        name: 'instance-exec-block-instance-ivar',
        callerId: `Method:${RB_FILE}:InstanceExecBlockField.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // `define_method` is the one member of the family the ORIGINAL walk
      // already answered correctly, and only by accident: its block holds the
      // write directly in a class body, so the walk hit `class` with the
      // `method` flag still false. Pinned so the block rule cannot be removed
      // in favour of "it already worked" — under a name-based deny-list this
      // row would be the only survivor, and it is the least informative one.
      {
        name: 'define-method-block-self-ivar',
        callerId: `Method:${RB_FILE}:DefineMethodBlockField.run_self_ivar#1`,
        targets: [],
        status: 'known-gap',
      },
      {
        name: 'define-method-block-instance-ivar',
        callerId: `Method:${RB_FILE}:DefineMethodBlockField.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      // A DELIBERATE over-discard, asserted so the cost is visible rather than
      // discovered. `[1].each { @shared = Alien.new }` inside an instance method
      // really does write that instance's field — Ruby's `each` does not rebind
      // `self` — and this row records that the fix drops it anyway. It has to:
      // the block's syntax is identical to the `instance_eval` block two rows
      // up, and only the receiver's IMPLEMENTATION distinguishes them. Per the
      // safety doctrine (`scope-resolution/passes/compound-receiver.ts`) a
      // missed edge is the acceptable cost of never inventing a wrong one. If a
      // later change makes ownership provable, this row is the one to flip.
      {
        name: 'plain-block-self-ivar',
        callerId: `Method:${RB_FILE}:PlainBlockField.run_self_ivar#1`,
        targets: [],
        status: 'known-gap',
      },
      {
        name: 'plain-block-instance-ivar',
        callerId: `Method:${RB_FILE}:PlainBlockField.run#1`,
        targets: [`Method:${RB_FILE}:Inner.compute#1`, `Method:${RB_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
    ],
  },
  {
    language: 'php',
    file: PHP_FILE,
    source: PHP_SOURCE,
    rows: [
      {
        name: 'control-local',
        callerId: `Method:${PHP_FILE}:ControlLocal.run#1`,
        targets: [`Class:${PHP_FILE}:Outer`, `Method:${PHP_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'control-typed-field',
        callerId: `Method:${PHP_FILE}:ControlTypedField.run#1`,
        targets: [`Method:${PHP_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
      {
        name: 'assigned-field',
        callerId: `Method:${PHP_FILE}:AssignedField.run#1`,
        targets: [`Method:${PHP_FILE}:Outer.inner#0`],
        status: 'resolves',
      },
    ],
  },
];

registerInferredFields({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
