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
`;
    expect(castBindings(source)).toEqual(['a@7 Repo', 'b@8 Repo', 'c@9 Repo']);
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
});
