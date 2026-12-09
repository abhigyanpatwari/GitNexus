import assert from 'node:assert/strict';
import test from 'node:test';
import { pythonFixtureUses } from '../check-fixture-ownership.mjs';

test('finds both direct and aliased readers of a Python resolver project', () => {
  const issues = pythonFixtureUses(`
    import { readFileSync as read } from 'node:fs';
    import { join } from 'node:path';
    import { runPipelineFromRepo as analyze } from './helpers';
    const project = join('fixtures', 'cross-file-binding', 'py-cross-file');
    analyze(project);
    read(join(project, 'src', 'app.py'));
  `);
  assert.ok(issues.some((issue) => issue.method === 'runPipelineFromRepo'));
  assert.ok(issues.some((issue) => issue.method === 'readFileSync'));
});

test('leaves the independent Python parser golden available to Vitest', () => {
  assert.deepEqual(
    pythonFixtureUses(`import fs from 'node:fs';
    fs.readFileSync('test/fixtures/python-captures-golden/expected-captures.json');`),
    [],
  );
});

test('recognizes the former embedded project ID through a local fixture writer', () => {
  const issues = pythonFixtureUses(`import fs from 'node:fs';
    const run = (id, sources) => fs.writeFileSync(id, JSON.stringify(sources));
    run('python-implicit-self-return', {'app.py': 'x.member()'});`);
  assert.ok(issues.some((issue) => issue.path === 'python-implicit-self-return'));
});

test('catches a registered inline ID in any suite and permits an unrelated directory of the same name', () => {
  const issues = pythonFixtureUses(`import { useFixture } from './helpers';
    useFixture('inline/ctor-field', {});
    useFixture('some-other-provider/ctor-field', {});`);
  assert.deepEqual(
    issues.map((issue) => issue.path),
    ['inline/ctor-field'],
  );
});
