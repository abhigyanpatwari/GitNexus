import { describe, expect, it } from 'vitest';
import { emitPythonScopeCaptures } from '../../../../src/core/ingestion/languages/python/captures.js';

/** `name@line type` for every type binding that a `cast(...)` call produced. */
function castBindings(source: string): string[] {
  return emitPythonScopeCaptures(source, 'app.py').flatMap((match) => {
    const name = match['@type-binding.name'];
    if (name === undefined || match['@_typing-cast'] === undefined) return [];
    return [`${name.text}@${name.range.startLine} ${match['@type-binding.type']?.text}`];
  });
}

describe('Python typing.cast type bindings', () => {
  it("types the target from cast's first argument when cast is typing's", () => {
    const source = `import typing
import typing as t
from typing import cast
from typing_extensions import cast as cast_ext
class Repo: pass
def use(value):
    a = cast(Repo, value)
    b = typing.cast(Repo, value)
    c = t.cast(Repo, value)
    d = cast_ext(Repo, value)
`;
    expect(castBindings(source)).toEqual(['a@7 Repo', 'b@8 Repo', 'c@9 Repo', 'd@10 Repo']);
  });

  it('keeps typing_extensions.cast too', () => {
    const source = `from typing_extensions import cast
import typing_extensions
class Repo: pass
def use(value):
    a = cast(Repo, value)
    b = typing_extensions.cast(Repo, value)
`;
    expect(castBindings(source)).toEqual(['a@5 Repo', 'b@6 Repo']);
  });

  it('does not type the target when cast is a project function or another object', () => {
    const source = `from tools import cast
import tools
class Repo: pass
def use(value, helper):
    a = cast(Repo, value)
    b = tools.cast(Repo, value)
    c = helper.cast(Repo, value)
`;
    expect(castBindings(source)).toEqual([]);
  });

  it('does not type the target when a local def shadows the typing import', () => {
    const source = `from typing import cast
class Repo: pass
def cast(kind, value):
    return value
def use(value):
    a = cast(Repo, value)
`;
    expect(castBindings(source)).toEqual([]);
  });

  it('follows a cast imported under another name, but not a project function of that name', () => {
    const source = `from typing import cast as narrow
from tools import narrowed
class Repo: pass
def use(value):
    a = narrow(Repo, value)
    b = narrowed(Repo, value)
`;
    expect(castBindings(source)).toEqual(['a@5 Repo']);
  });

  it('keeps a forward reference or a subscript as the cast type', () => {
    const source = `from typing import Optional, cast
class Repo: pass
def use(value):
    a = cast("Repo", value)
    b = cast(Optional[Repo], value)
`;
    expect(castBindings(source)).toEqual(['a@4 "Repo"', 'b@5 Optional[Repo]']);
  });

  it('reads cast where the call runs, not after a later rebinding', () => {
    const source = `from typing import cast
class Repo: pass
def use(value):
    a = cast(Repo, value)
    cast = None
cast = len
b = cast(Repo, value)
`;
    // Inside \`use\`, \`cast\` is local: the later assignment makes the call an
    // UnboundLocalError, so no binding. At module level the call at line 7
    // runs after \`cast = len\`, so no binding either.
    expect(castBindings(source)).toEqual([]);
  });

  it('keeps a cast that a later module rebinding does not reach yet', () => {
    const source = `from typing import cast
class Repo: pass
a = cast(Repo, 1)
cast = len
`;
    expect(castBindings(source)).toEqual(['a@3 Repo']);
  });

  it('does not keep a cast that a later line of the same loop rebinds', () => {
    const source = `from typing import cast
from tools import project_cast
class Repo: pass
def use(values):
    from typing import cast
    for value in values:
        a = cast(Repo, value)
        cast = project_cast
def keep(values):
    for value in values:
        b = cast(Repo, value)
    cast_after = 1
`;
    // In \`use\` the second iteration calls project_cast. In \`keep\` nothing in
    // the loop rebinds cast, so the module's typing cast holds.
    expect(castBindings(source)).toEqual(['b@11 Repo']);
  });

  it('follows global and nonlocal directives to the typing import', () => {
    const source = `from typing import cast
class Repo: pass
def use(value):
    global cast
    a = cast(Repo, value)
def outer(value):
    from typing import cast
    def inner():
        nonlocal cast
        b = cast(Repo, value)
`;
    expect(castBindings(source)).toEqual(['a@5 Repo', 'b@10 Repo']);
  });

  it('skips the class body when a method reads cast', () => {
    const source = `from typing import cast
from tools import cast as project_cast
class Repo: pass
class Service:
    cast = project_cast
    def run(self, value):
        a = cast(Repo, value)
class Other:
    from typing import cast
    def run(self, value):
        b = cast(Repo, value)
`;
    // \`Service.run\` reads the module's typing cast; \`Other.run\` cannot see the
    // class-body import, and the module's cast is typing's too.
    expect(castBindings(source)).toEqual(['a@7 Repo', 'b@11 Repo']);
  });

  it('does not use a class-body typing import from a method', () => {
    const source = `from tools import cast
class Repo: pass
class Service:
    from typing import cast
    def run(self, value):
        a = cast(Repo, value)
`;
    expect(castBindings(source)).toEqual([]);
  });

  it('keeps a union cast type and skips comments before it', () => {
    const source = `from typing import cast
class Repo: pass
def use(value):
    a = cast(Repo | None, value)
    b = cast(
        # expected type
        Repo,
        value,
    )
    c = cast((Repo | None), value)
`;
    expect(castBindings(source)).toEqual(['a@4 Repo | None', 'b@5 Repo', 'c@10 Repo | None']);
  });

  it('types a walrus target from cast, but not from a project cast', () => {
    const source = `import typing
from typing import cast
from tools import cast as project_cast
class Repo: pass
def use(value):
    if (a := cast(Repo, value)):
        pass
    if (b := typing.cast(Repo, value)):
        pass
    if (c := project_cast(Repo, value)):
        pass
`;
    expect(castBindings(source)).toEqual(['a@6 Repo', 'b@8 Repo']);
  });

  it('does not keep a cast in a class body that a later line of the loop rebinds', () => {
    const source = `from typing import cast
from tools import project_cast
class Repo: pass
for value in [1, 2]:
    class C:
        x = cast(Repo, value)
    cast = project_cast
`;
    // The class body runs on every iteration; the second one calls project_cast.
    expect(castBindings(source)).toEqual([]);
  });

  it('reads cast in a generator expression when it is advanced, not where it is written', () => {
    const rebound = `from typing import cast
from tools import project_cast
class Repo: pass
g = ((r := cast(Repo, x)) for x in [1])
cast = project_cast
l = [(s := cast(Repo, x)) for x in [1]]
next(g)
`;
    // next(g) calls project_cast. The list comprehension runs where it stands,
    // but by then cast is project_cast too.
    expect(castBindings(rebound)).toEqual([]);
    const imported = `class Repo: pass
g = ((r := cast(Repo, x)) for x in [1])
from typing import cast
next(g)
`;
    expect(castBindings(imported)).toEqual(['r@2 Repo']);
    const eager = `from typing import cast
from tools import project_cast
class Repo: pass
l = [(r := cast(Repo, x)) for x in [1]]
cast = project_cast
`;
    expect(castBindings(eager)).toEqual(['r@4 Repo']);
  });

  it('keeps a cast in a class body that a loop runs again, unless the class has its own loop', () => {
    const fresh = `from typing import cast
from tools import project_cast
class Repo: pass
for x in [1, 2]:
    class C:
        r = cast(Repo, x)
        cast = project_cast
`;
    // Each iteration runs a new class body, which starts without its own cast.
    expect(castBindings(fresh)).toEqual(['r@6 Repo']);
    const kept = `from typing import cast
from tools import project_cast
class Repo: pass
class C:
    for x in [1, 2]:
        r = cast(Repo, x)
        cast = project_cast
`;
    // One class body: the second iteration calls project_cast.
    expect(castBindings(kept)).toEqual([]);
  });

  it('keeps any cast type written in parentheses', () => {
    const source = `from typing import cast, Optional
class User: pass
def use(x):
    a = cast((User), x)
    b = cast(("User"), x)
    c = cast((Optional[User]), x)
    d = cast((User | None), x)
    if (e := cast((User), x)):
        pass
`;
    expect(castBindings(source)).toEqual([
      'a@4 User',
      'b@5 "User"',
      'c@6 Optional[User]',
      'd@7 User | None',
      'e@8 User',
    ]);
  });
});
