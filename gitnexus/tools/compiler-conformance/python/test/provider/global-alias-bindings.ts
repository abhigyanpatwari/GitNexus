import assert from 'node:assert/strict';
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
