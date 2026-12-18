import { compilerPath } from '../../../toolchain.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { pythonProvider } from '../../../../../dist/core/ingestion/languages/python.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';

test('publishes the two global aliases in their module and evaluates the right-hand sides in their functions', () => {
  const source = readFileSync(
    new URL(
      '../../../../../test/fixtures/compiler-conformance/python-global-alias/aliases.py',
      import.meta.url,
    ),
    'utf8',
  );
  const parsed = extractParsedFile(pythonProvider, source, 'aliases.py');
  assert.ok(parsed);
  assert.equal(
    parsed.scopes.some((scope) => scope.typeBindings.has('number')),
    false,
  );
  for (const [name, type] of [
    ['assigned', 'Plain'],
    ['captured', 'Named'],
  ]) {
    const owners = parsed.scopes.filter((scope) => scope.typeBindings.has(name));
    assert.deepEqual(
      owners.map((scope) => [scope.kind, scope.typeBindings.get(name)?.rawName]),
      [['Module', type]],
    );
  }
});

// CPython decides whether calling the installer runs its body: a generator installer only
// creates the generator, and a yield in a nested frame does not make the installer one.
const installerRows: readonly (readonly [string, string])[] = [
  ['nested generator', '    def helper():\n        yield 1'],
  ['nested lambda', '    callback = lambda: (yield)'],
  ['nested class method', '    class Inner:\n        def generate(self):\n            yield'],
  ['nested function with a lambda default', '    def helper(value=lambda: (yield)):\n        pass'],
  ['own yield', '    yield'],
  ['own yield from', '    yield from ()'],
  ['default of a nested function', '    def helper(value=(yield)):\n        pass'],
  ['base class', '    class Inner((yield)):\n        pass'],
  ['decorator', '    @(yield)\n    def helper():\n        pass'],
  ['first iterable of a comprehension', '    values = [item for item in (yield)]'],
  ['lambda default', '    callback = lambda value=(yield): 0'],
];

// The expected claim is the one CPython makes: the global holds a Plain instance after the call.
function assertAliasClaimMatchesCPython(source: string): void {
  const program = `try:\n    exec(${JSON.stringify(source)})\nexcept Exception:\n    pass\nprint(isinstance(globals().get('alias'), Plain))`;
  const holdsPlain =
    execFileSync(compilerPath('python'), ['-I', '-c', program], {
      encoding: 'utf8',
    }).trim() === 'True';
  const parsed = extractParsedFile(pythonProvider, source, 'aliases.py');
  assert.ok(parsed);
  const owners = parsed.scopes.filter((scope) => scope.typeBindings.has('alias'));
  assert.deepEqual(
    owners.map((scope) => scope.kind),
    holdsPlain ? ['Module'] : [],
  );
}

for (const [name, statement] of installerRows) {
  test(`activates the global alias exactly when CPython runs the installer: ${name}`, () => {
    assertAliasClaimMatchesCPython(`class Plain:
    pass


def install(source: Plain):
    global alias
    alias = source
${statement}


install(Plain())
`);
  });
}

// Whatever the installer binds to the global last decides its value. The rows rebind the
// parameter before the assignment, or the global after it, in every way CPython allows.
const rebindingRows: readonly (readonly [string, string, string])[] = [
  ['NFKC assignment target', '    ſource = None\n', ''],
  ['NFKC walrus target', '    (ſource := None)\n', ''],
  ['NFKC unpacking target', '    (ſource,) = (None,)\n', ''],
  ['named expression', '    (source := None)\n', ''],
  ['named expression nested in a call', '    str(source := None)\n', ''],
  [
    'named expression in a comprehension condition',
    '    [1 for _ in range(1) if (source := None)]\n',
    '',
  ],
  [
    'named expression in a nested default',
    '    def helper(value=(source := None)):\n        pass\n',
    '',
  ],
  ['augmented assignment', '    source += 1\n', ''],
  ['assignment', '    source = None\n', ''],
  ['assignment to a tuple', '    source, other = None, 1\n', ''],
  ['chained assignment', '    other = source = None\n', ''],
  ['annotated assignment', '    source: object = None\n', ''],
  ['for target', '    for source in [None]:\n        pass\n', ''],
  ['with target', '    with contextlib.nullcontext(None) as source:\n        pass\n', ''],
  [
    'except target',
    '    try:\n        raise ValueError\n    except ValueError as source:\n        pass\n',
    '',
  ],
  ['import as', '    import os as source\n', ''],
  ['nested function name', '    def source():\n        pass\n', ''],
  ['nested class name', '    class source:\n        pass\n', ''],
  ['deletion', '    del source\n', ''],
  ['match capture', '    match None:\n        case source:\n            pass\n', ''],
  ['global assigned again', '', '    alias = None\n'],
  ['global deleted', '', '    del alias\n'],
  ['global augmented', '', '    alias += 1\n'],
  ['global rebound by a named expression', '', '    (alias := None)\n'],
  ['docstring and call before the assignment', '    "installs the alias"\n    str(1)\n', ''],
  ['annotation without a value', '    source: Plain\n', ''],
  ['named expression in a lambda body', '    callback = lambda: (source := None)\n', ''],
  ['comprehension target of the same name', '    [source for source in range(1)]\n', ''],
  ['parameter rebound after the assignment', '', '    source = None\n'],
];

for (const [name, before, after] of rebindingRows) {
  test(`claims the global alias exactly when CPython leaves a Plain in it: ${name}`, () => {
    assertAliasClaimMatchesCPython(`import contextlib


class Plain:
    def __iadd__(self, other):
        return None


def install(source: Plain):
    global alias
${before}    alias = source
${after}

install(Plain())
`);
  });
}

for (const [name, beforeCall] of [
  ['stable constructor', ''],
  ['unrelated local shadow', 'def elsewhere():\n    Constructor = Other'],
  ['rebound constructor', 'Constructor = Other'],
  [
    'rebound through a global write',
    'def replace():\n    global Constructor\n    Constructor = Other\nreplace()',
  ],
]) {
  test(`compares the installed instance to the originally annotated class: ${name}`, () => {
    assertAliasClaimMatchesCPython(`class Plain:
    pass
class Other:
    pass
Constructor = Plain
def install(source: Constructor):
    global alias
    alias = source

${beforeCall}
install(Constructor())
`);
  });
}

for (const [name, before, after] of [
  ['one constructor assignment', '    value = Plain()', ''],
  ['local rebound before publication', '    value = Plain()\n    value = None', ''],
  ['local rebound after publication', '    value = Plain()', '    value = None'],
  ['wrong value despite annotation', '    value: Plain = None', ''],
  ['stable module source', '', ''],
]) {
  test(`checks the installed non-parameter value against CPython: ${name}`, () => {
    assertAliasClaimMatchesCPython(`class Plain:
    pass
value = Plain()
def install():
    global alias
${before}
    alias = value
${after}
install()
`);
  });
}

for (const invocation of [
  'install(Other(), source=Plain())',
  'install(Plain(), 1, tag=2)',
  'install(source=Plain(), extra=1)',
  'install(Plain(), 1, 2)',
  'install(tag=2)',
  'install(source=Plain())',
  'install(Plain(), tag=2)',
  'install(tag=2, source=Plain())',
]) {
  test(`matches CPython argument binding for ${invocation}`, () => {
    assertAliasClaimMatchesCPython(`class Plain: pass
class Other: pass
def install(source: Plain, tag=0):
    global alias
    alias = source
${invocation}
`);
  });
}

for (const [label, early, later] of [
  ['constructor call before the class', 'install(Later())', ''],
  ['constructor call after the class', '', 'install(Later())'],
  ['default evaluated before the class', '', 'install()'],
]) {
  test(`matches CPython constructor availability: ${label}`, () => {
    const fallback = label.startsWith('default') ? ' = Later()' : '';
    assertAliasClaimMatchesCPython(`from __future__ import annotations
class Plain: pass
def install(source: Later${fallback}):
    global alias
    alias = source
${early}
class Later(Plain): pass
${later}
`);
  });
}

for (const [label, body] of [
  [
    'annotated argument',
    'def install(value: Decorated):\n    global alias\n    alias = value\ninstall(Decorated())',
  ],
  [
    'alias of the decorated class',
    'Ctor = Decorated\ndef install(value: Ctor):\n    global alias\n    alias = value\ninstall(Ctor())',
  ],
  [
    'local construction',
    'def install():\n    global alias\n    value = Decorated()\n    alias = value\ninstall()',
  ],
  [
    'module construction',
    'value = Decorated()\ndef install():\n    global alias\n    alias = value\ninstall()',
  ],
]) {
  test(`withholds a decorated constructor from the global alias: ${label}`, () => {
    assertAliasClaimMatchesCPython(`class Plain: pass

def replace(cls): return int
@replace
class Decorated(Plain): pass
${body}
`);
  });
}

for (const constructor of ['factory', 'Alias']) {
  test(`withholds a factory call as constructor evidence: ${constructor}`, () => {
    assertAliasClaimMatchesCPython(`class Plain: pass
def factory(): return 1
Alias = factory
def install(source: ${constructor}):
    global alias
    alias = source
install(${constructor}())
`);
  });
}

for (const [label, invocation] of [
  ['installer name', 'ｉｎｓｔａｌｌ(Plain())'],
  ['constructor name', 'install(Ｐlain())'],
  ['keyword name', 'install(ｓource=Plain())'],
]) {
  test(`matches CPython for a compatibility-spelled ${label}`, () => {
    assertAliasClaimMatchesCPython(`class Plain: pass
def install(source: Plain):
    global alias
    alias = source
${invocation}
`);
  });
}

for (const [label, invocation] of [
  ['literal', 'getattr(module, "install")(Other())'],
  ['escaped literal', 'getattr(module, "inst\\x61ll")(Other())'],
  ['computed key', 'name = "install"\ngetattr(module, name)(Other())'],
  ['unrelated key', 'getattr(module, "Plain")()'],
  ['unbound attribute reader', 'object.__getattribute__(module, "install")(Other())'],
  ['bound attribute reader', 'module.__getattribute__("install")(Other())'],
  ['saved attribute reader', 'read = object.__getattribute__\nread(module, "install")(Other())'],
  ['computed descriptor key', 'key = "install"\nmodule.__getattribute__(key)(Other())'],
  ['unrelated descriptor key', 'object.__getattribute__(module, "Plain")()'],
  ['unrelated bound descriptor key', 'module.__getattribute__("Plain")()'],
  ['global namespace', 'globals()["install"](Other())'],
  ['local namespace at module scope', 'locals()["install"](Other())'],
  ['module dictionary', 'module.__dict__["install"](Other())'],
  ['vars dictionary', 'vars(module)["install"](Other())'],
  ['escaped dictionary', 'ns = globals()\nns["install"](Other())'],
  ['saved namespace builtin', 'get_ns = globals\nget_ns()["install"](Other())'],
  ['computed dictionary key', 'name = "install"\nglobals()[name](Other())'],
  ['unrelated dictionary key', 'globals()["Plain"]()'],
  ['distinct runtime spelling', 'getattr(module, "ｉｎｓｔａｌｌ", Plain)()'],
]) {
  test(`compares reflective installer access with CPython: ${label}`, () => {
    assertAliasClaimMatchesCPython(`import sys
module = sys.modules[__name__]
class Plain: pass
class Other: pass
def install(source: Plain):
    global alias
    alias = source
install(Plain())
${invocation}
`);
  });
}
