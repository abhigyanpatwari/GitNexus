import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  getRelationships,
  runInlineProject,
  useFixture,
  writeFixtureRepo,
} from '../support/fixtures.js';
import { assertMethodDeclaration } from '../support/method-declaration.js';
import { ordered } from '../support/ordered.mjs';

// ---------------------------------------------------------------------------
// Forward-referenced annotations: a parameter or return annotation may name a
// class bound LATER in the file, including the class the method belongs to
// (`def from_config(cls) -> "UserService"`). Python never evaluates a quoted
// (or `from __future__ import annotations`) annotation at the `def`; for call
// graph inference the annotated value is used at call time, after the module
// has executed, so the class must be found even though it is bound later.
// ---------------------------------------------------------------------------
describe('Python forward-referenced parameter and return annotations', () => {
  let repoDir: string;

  it('compares inline/forward-annotations with CPython', { timeout: 60000 }, async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-python-forward-annotations-'));
    writeFixtureRepo(repoDir, {
      'service.py': `class UserService:
    @classmethod
    def from_config(cls, config: dict) -> "UserService":
        return cls()

    def with_name(self, name: str) -> "UserService":
        return self

    @staticmethod
    def report() -> "Report":
        return Report()

    def merge(self, other: "UserService") -> bool:
        return other.run()

    def run(self) -> bool:
        return True


def export(target: "Report") -> bool:
    return target.store()


def make_report() -> "Report":
    return Report()


class Report:
    def store(self) -> bool:
        return True
`,
      'rebound.py': `class Config:
    def first(self) -> bool:
        return True


def read_first(config: Config) -> bool:
    return config.first()


class Config:
    def second(self) -> bool:
        return True


def read_second(config: Config) -> bool:
    return config.second()
`,
      'app.py': `from service import UserService, make_report


def from_factory():
    svc = UserService.from_config({})
    svc.run()


def from_fluent():
    svc = UserService().with_name("x")
    svc.run()


def from_later_class():
    rep = UserService.report()
    rep.store()


def from_free_function():
    rep = make_report()
    rep.store()
`,
      'unicode.py': `def use_before(x: "Étoile") -> bool:
    return x.finish()


class Étoile:
    def finish(self) -> bool:
        return True


def use_after(x: "Étoile") -> bool:
    return x.finish()
`,
      'settings.py': `class Config:
    def load(self) -> bool:
        return True
`,
      'eager.py': `from settings import Config


class Service:
    def configure(self, cfg: Config) -> bool:
        return cfg.load()

    class Config:
        def load(self) -> bool:
            return False
`,
      // The name is bound before the def and rebound after it. A deferred
      // annotation reads the module-end binding, as typing.get_type_hints does.
      'postponed.py': `from __future__ import annotations

from settings import Config


def read_postponed(cfg: Config) -> bool:
    return cfg.load()


class Config:
    def load(self) -> bool:
        return False
`,
      'quoted.py': `from settings import Config


def read_quoted(cfg: "Config") -> bool:
    return cfg.load()


class Config:
    def load(self) -> bool:
        return False
`,
      'redefined.py': `class Config:
    def first(self) -> bool:
        return True


def read_deferred(config: "Config") -> bool:
    return config.second()


class Config:
    def second(self) -> bool:
        return True
`,
    });
    const result = await runInlineProject('inline/forward-annotations', repoDir, () => {});
    const calls = getRelationships(result, 'CALLS');
    for (const [file, reader, method, line] of [
      ['postponed.py', 'read_postponed', 'load', 11],
      ['quoted.py', 'read_quoted', 'load', 9],
      ['redefined.py', 'read_deferred', 'second', 11],
    ] as const) {
      const fileCalls = calls.filter((edge) => edge.sourceFilePath === file);
      assert.deepEqual(
        fileCalls.map((edge) => edge.rel.sourceId),
        [`Function:${file}:${reader}`],
        file,
      );
      assertMethodDeclaration(result, {
        file,
        line,
        column: 4,
        name: method,
        id: `Method:${file}:Config.${method}#0`,
      });
    }
  });

  after(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });
});

// `Self` is PEP 673's only when it is typing's (or typing_extensions'): a
// project class named `Self` keeps its own identity. And it is relative to the
// receiver: a subclass instance calling an inherited `-> Self` method stays
// that subclass.
describe('Python `-> Self` provenance and receiver-relative results', () => {
  const result = useFixture('inline/self-provenance', {
    'collision.py': `class Self:
    def done(self) -> bool:
        return True


class Factory:
    def make(self) -> Self:
        return Self()

    def done(self) -> bool:
        return False


def use_collision():
    Factory().make().done()
`,
    'shapes.py': `class Self:
    def done(self) -> bool:
        return True
`,
    'shadow.py': `from shapes import Self


class Maker:
    def make(self) -> Self:
        return Self()

    def done(self) -> bool:
        return False


def use_shadowed():
    Maker().make().done()
`,
    'aliased.py': `import typing as t
from typing import Self as S


class Base:
    def copy(self) -> t.Self:
        return self

    def clone(self) -> S:
        return self

    def marker(self) -> bool:
        return True


class Child(Base):
    def marker(self) -> bool:
        return False


def use_aliased_module():
    Child().copy().marker()


def use_aliased_name():
    Child().clone().marker()
`,
    'aliased_control.py': `import shapes as t


class Factory:
    def make(self) -> t.Self:
        return t.Self()

    def done(self) -> bool:
        return False


def use_aliased_control():
    Factory().make().done()
`,
    'self_rebound.py': `from typing import Self


class Other:
    def marker(self) -> bool:
        return True


class Base:
    def copy(self) -> Self:
        return self

    def marker(self) -> bool:
        return True


class Child(Base):
    def marker(self) -> bool:
        return False


def use_eager_rebound():
    Child().copy().marker()


Self = Other
`,
    'inherit.py': `from typing import Self


class Base:
    def copy(self) -> Self:
        return self

    def marker(self) -> bool:
        return True


class Child(Base):
    def marker(self) -> bool:
        return False

    def child_only(self) -> bool:
        return True


def use_inherited():
    Child().copy().marker()
    Child().copy().child_only()


def use_inherited_assigned():
    copied = Child().copy()
    copied.marker()


def use_base():
    Base().copy().marker()
`,
    'spaced.py': `import typing
import typing as t


class Base:
    def copy(self) -> typing . Self:
        return self

    def clone(self) -> t .Self:
        return self

    def marker(self) -> bool:
        return True


class Child(Base):
    def marker(self) -> bool:
        return False


def use_spaced_module():
    Child().copy().marker()


def use_spaced_alias():
    Child().clone().marker()
`,
    'spaced_control.py': `import shapes as t


class Factory:
    def make(self) -> t . Self:
        return t.Self()

    def done(self) -> bool:
        return False


def use_spaced_control():
    Factory().make().done()
`,
    'nested.py': `from typing import Self


class Other:
    def marker(self) -> bool:
        return True


def rebinds():
    class RBase:
        def copy(self) -> Self:
            return self

        def marker(self) -> bool:
            return True

    class RChild(RBase):
        def marker(self) -> bool:
            return False

    def use_nested_rebound():
        RChild().copy().marker()

    Self = Other
    return use_nested_rebound


def keeps():
    class KBase:
        def copy(self) -> Self:
            return self

        def marker(self) -> bool:
            return True

    class KChild(KBase):
        def marker(self) -> bool:
            return False

    def use_nested():
        KChild().copy().marker()

    return use_nested
`,
  });

  const callsFrom = (source: string): string[] =>
    ordered([
      ...new Set(
        getRelationships(result(), 'CALLS')
          .filter((c) => c.source === source && c.rel.targetId.startsWith('Method:'))
          .map((c) => c.rel.targetId),
      ),
    ]);

  // A function that binds `Self` anywhere makes it local: unbound at the nested
  // class's `def` (NameError), so the module's typing `Self` is not read.
  it('does not read typing `Self` past a function that binds `Self` after a nested class', () => {
    assert.deepEqual(callsFrom('use_nested_rebound'), ['Method:nested.py:RBase.copy#0']);
  });
});
