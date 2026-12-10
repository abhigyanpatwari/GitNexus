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

for (const [name, statement] of installerRows) {
  test(`activates the global alias exactly when CPython runs the installer: ${name}`, () => {
    const source = `class Plain:
    pass


def install(source: Plain):
    global alias
    alias = source
${statement}


install(Plain())
`;
    const installed =
      execFileSync(
        process.env.PYTHON_BIN ?? 'python3',
        ['-I', '-c', `exec(${JSON.stringify(source)}); print('alias' in globals())`],
        { encoding: 'utf8' },
      ).trim() === 'True';
    const parsed = extractParsedFile(pythonProvider, source, 'aliases.py');
    assert.ok(parsed);
    const owners = parsed.scopes.filter((scope) => scope.typeBindings.has('alias'));
    assert.deepEqual(
      owners.map((scope) => scope.kind),
      installed ? ['Module'] : [],
    );
  });
}
