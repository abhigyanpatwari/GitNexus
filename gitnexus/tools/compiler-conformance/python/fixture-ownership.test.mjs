import { compilerPath } from '../toolchain.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fixtureUses } from '../check-fixture-ownership.mjs';

const pythonFixtureUses = (source, filename) => fixtureUses('python', source, filename);

test('reserves the union receiver directory and each migrated virtual project in mixed suites', () => {
  const projects = [
    'lang-resolution/python-union-receiver',
    'inline/local-typing',
    'inline/union-rebound',
    'inline/union-bare-reassignment',
    'inline/union-shadows',
    'inline/union-write-above-import',
    'inline/union-stored-field-position',
    'inline/union-bracket-whitespace',
  ];
  for (const project of projects) {
    const source = `import { useFixture } from './helpers'; useFixture('${project}', {});`;
    const issues = pythonFixtureUses(
      source,
      'integration/resolvers/local-import-persistence.test.ts',
    );
    assert.deepEqual(
      issues.map((issue) => issue.path),
      [project],
    );
  }
});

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
    useFixture('inline/ctor-field/../ordinary.json', {});
    useFixture('inline/other/../ctor-field', {});
    useFixture('some-other-provider/ctor-field', {});`);
  assert.deepEqual(
    issues.map((issue) => issue.path),
    ['inline/ctor-field', 'inline/other/../ctor-field'],
  );
});

test('owns new inline resolver projects while independent scope units keep their own programs', () => {
  const program = 'def lookup(): return 42\nassert lookup() == 42';
  execFileSync(compilerPath('python'), ['-E', '-S', '-B', '-c', program]);
  const source = `import { writeFixtureRepo } from './helpers';\nwriteFixtureRepo(dir, { 'service.py': ${JSON.stringify(program)} });`;
  assert.deepEqual(
    pythonFixtureUses(source, 'integration/resolvers/new-case.test.ts').map((item) => item.path),
    ['service.py'],
  );
  assert.deepEqual(pythonFixtureUses(source, 'unit/scope-resolution/scope.test.ts'), []);
  const registered = `import { useFixture } from './helpers'; useFixture('inline/ctor-field', {});`;
  assert.deepEqual(
    pythonFixtureUses(registered, 'integration/resolvers/local-import-persistence.test.ts').map(
      (item) => item.path,
    ),
    ['inline/ctor-field'],
  );
  assert.deepEqual(
    pythonFixtureUses(source, 'integration/resolvers/local-import-persistence.test.ts'),
    [],
  );
});

test('recognises inline source whose identifier starts with an XID_Start character outside Unicode letters', () => {
  const python = compilerPath('python');
  const rows = [
    ['def ⅷ(): pass', true],
    ['def ℘(): pass', true],
    ['class ℘: pass', true],
    ['from ⅷ import x', true],
    ['import ℘', true],
    ['def ٣(): pass', false],
  ];
  for (const [program, valid] of rows) {
    let accepted = true;
    try {
      execFileSync(
        python,
        ['-E', '-S', '-B', '-c', `compile(${JSON.stringify(program)}, 'x', 'exec')`],
        {
          stdio: 'pipe',
        },
      );
    } catch {
      accepted = false;
    }
    assert.equal(accepted, valid, `CPython compile of ${program}`);
    // A bare source map reaches only the source predicate, not the project-writing call rules.
    const source = `const files = { 'service.py': ${JSON.stringify(program)} }; // python`;
    const uses = pythonFixtureUses(source, 'integration/resolvers/new-case.test.ts');
    assert.deepEqual(
      uses.map((item) => item.path),
      valid ? ['service.py'] : [],
      program,
    );
  }
});
