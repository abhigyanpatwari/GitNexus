import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureUses } from './check-fixture-ownership.mjs';

const javaFixtureUses = (source, filename) => fixtureUses('java', source, filename);

test('detects Java filesystem reads and writes through imports, path variables, and templates', () => {
  const uses = javaFixtureUses(
    [
      "import * as files from 'node:fs/promises';",
      "import { readFileSync as readSource } from 'node:fs';",
      "import { join as joinPath } from 'node:path';",
      "const project = '/tmp/project';",
      "const source = joinPath(project, 'src', 'Main.java');",
      "await files.writeFile(source, 'class Main {}');",
      'readSource(`/tmp/${project}/Main.java`);',
    ].join('\n'),
  );
  assert.deepEqual(
    uses.map(({ method, line }) => [method, line]),
    [
      ['writeFile', 6],
      ['readFileSync', 7],
    ],
  );
});

test('detects a Java source map passed to the fixture helper, including spreads and local aliases', () => {
  const result = javaFixtureUses(`
    import { useFixture as analyzeFixture } from '../resolvers/helpers.js';
    const sources = { 'model/Entity.java': 'class Entity {}' };
    analyzeFixture('entity', { ...sources });
  `);
  assert.deepEqual(
    result.map(({ method, path }) => [method, path]),
    [['useFixture', 'model/Entity.java']],
  );
});

test('reads the path and project reader assigned before each use', () => {
  const uses = javaFixtureUses(`
    import { readFileSync } from 'node:fs';
    import { runPipelineFromRepo } from '../pipeline.js';
    let file = 'ordinary.txt';
    readFileSync(file);
    file = 'fixtures/java/First.java';
    const saved = file;
    readFileSync(file);
    file = 'ordinary.txt';
    readFileSync(file);
    readFileSync(saved);
    {
      let file;
      file = 'Second.java';
      readFileSync(file);
    }
    let run = () => {};
    run = runPipelineFromRepo;
    run('compiler-conformance/java-later');
    run = () => {};
    run('compiler-conformance/java-unused');
    let fromOuter = 'ordinary.txt';
    for (const name of names) {
      fromOuter = 'Each.java';
      readFileSync(fromOuter);
      fromOuter = name;
    }
  `);
  assert.deepEqual(
    uses.map(({ method, path }) => [method, path]),
    [
      ['readFileSync', 'fixtures/java/First.java'],
      ['readFileSync', 'fixtures/java/First.java'],
      ['readFileSync', 'Second.java'],
      ['runPipelineFromRepo', 'compiler-conformance/java-later'],
      ['readFileSync', 'Each.java'],
    ],
  );
});

test('follows CommonJS filesystem calls and respects locally defined require functions', () => {
  const uses = javaFixtureUses(
    `
    const fs = require('fs');
    const { readFile: read } = require('node:fs/promises');
    const save = require('fs').writeFileSync;
    fs.readFileSync('fixtures/java/Read.java');
    read('Aliased.java');
    require('fs').promises.rename('other', 'Renamed.java');
    save('Written.java', '');
    function write(path) { require('node:fs').writeFileSync(path, ''); }
    write('Wrapped.java');
    function inspect(require) { const local = require('fs'); local.readFileSync('Fake.java'); }
  `,
    'common.test.js',
  );
  assert.deepEqual(
    uses.map(({ path }) => path),
    ['fixtures/java/Read.java', 'Aliased.java', 'Renamed.java', 'Written.java', 'Wrapped.java'],
  );
});

test('recognizes both paths in a real filesystem rename', () => {
  const uses = javaFixtureUses(`
    import fs from 'node:fs';
    import { rename as move } from 'node:fs/promises';
    fs.renameSync('fixtures/java/Source.java', 'archive');
    move('temporary', 'Moved.java');
    move('Before.java', 'After.java');
    function example(fs) { fs.renameSync('Virtual.java', 'other'); }
  `);
  assert.deepEqual(
    uses.map(({ path }) => path),
    ['fixtures/java/Source.java', 'Moved.java', 'Before.java', 'After.java'],
  );
});

test('recognizes a filesystem import only outside the scope of a parameter shadowing it', () => {
  const uses = javaFixtureUses(`
    import fs from 'node:fs';
    import { readFileSync as read } from 'node:fs';
    function inspect(fs) { fs.readFileSync('fixtures/java/Virtual.java'); }
    const inspectRead = ({ read }) => read('Virtual.java');
    function localWriter(fs, path) { fs.writeFileSync(path, ''); }
    localWriter(inMemory, 'Virtual.java');
    read('OnDisk.java');
  `);
  assert.deepEqual(
    uses.map(({ path }) => path),
    ['OnDisk.java'],
  );
});

test('detects compiler-fixture projects through a directory, URL, or imported fixture root', () => {
  for (const source of [
    "import path from 'node:path'; const p = path.join(root, 'compiler-conformance', 'java-arrays');",
    "const p = new URL('../fixtures/java-resolution/arrays', import.meta.url);",
    "import path from 'node:path'; import { FIXTURES } from '../helpers.js'; path.join(FIXTURES, 'java-calls');",
    "import path from 'node:path'; import { FIXTURES as root } from '../helpers.js'; path.join(root, 'java-calls');",
  ])
    assert.ok(javaFixtureUses(source).length, source);
  assert.deepEqual(
    javaFixtureUses(`
      import path from 'node:path';
      import { FIXTURES } from '../helpers.js';
      function inspect(FIXTURES) { return path.join(FIXTURES, 'java-calls'); }
    `),
    [],
  );
});

test('uses Node path rules to distinguish compiler fixtures from ordinary directories', () => {
  const uses = javaFixtureUses(`
    import path from 'node:path';
    import { resolve as absolute } from 'node:path/posix';
    import { win32 as windows } from 'path';
    const project = '/projects/compiler-conformance/java-fixture';
    absolute(project, '/work/ordinary');
    path.posix.join(project, '/work/ordinary');
    path.posix.resolve('/work', 'fixtures/java', '../go/Thing.go');
    windows.resolve('C:/fixtures/java', 'D:/ordinary');
    path.win32.resolve('C:/ordinary', 'D:/fixtures/java', 'input.txt');
    const read = require('fs').readFileSync;
    read(require('node:path/win32').join('D:/fixtures/java', '..', 'go/Thing.go'));
    read(custom.resolve(project, 'ordinary.txt'));
    const { resolve: fromWindows } = require('node:path').win32;
    const unix = path.posix;
    read(fromWindows('C:/ordinary', 'D:/src', 'Windows.java'));
    read(unix.join('/src', 'Unix.java'));
    function save(file) { require('node:fs').writeFileSync(file, 'data'); }
    save(windows.join('D:/fixtures/java', 'readme.txt'));
  `);
  assert.deepEqual(
    uses.map(({ method, path }) => [method, path]),
    [
      ['join', '/projects/compiler-conformance/java-fixture/work/ordinary'],
      ['resolve', 'D:/fixtures/java/input.txt'],
      ['readFileSync', 'D:/src/Windows.java'],
      ['readFileSync', '/src/Unix.java'],
      ['save', 'D:/fixtures/java/readme.txt'],
      ['join', 'D:/fixtures/java/readme.txt'],
    ],
  );
});

test('follows constant project reader aliases in their declaration scope', () => {
  const uses = javaFixtureUses(`
    import { runPipelineFromRepo as analyze } from '../pipeline.js';
    const first = analyze;
    const run = first;
    function visit(analyze) { run('compiler-conformance/java-project'); }
    function inspect(run) { run('compiler-conformance/java-virtual'); }
    let reassigned = analyze;
    reassigned = () => {};
    reassigned('compiler-conformance/java-unused');
  `);
  assert.deepEqual(
    uses.map(({ method, path }) => [method, path]),
    [['runPipelineFromRepo', 'compiler-conformance/java-project']],
  );
});

test('respects loop bindings and restores the filesystem import after each loop', () => {
  const uses = javaFixtureUses(`
    import fs from 'node:fs';
    for (const fs of clients) fs.readFileSync('Element.java');
    for (let { fs } = client; fs; ) fs.readFileSync('Binding.java');
    for (const fs in clients) fs.readFileSync('Key.java');
    for (const client of clients) fs.readFileSync('LoopDisk.java');
    fs.readFileSync('Disk.java');
  `);
  assert.deepEqual(
    uses.map(({ path }) => path),
    ['LoopDisk.java', 'Disk.java'],
  );
});

test('resolves a fixture writer in the scope where it was defined', () => {
  const uses = javaFixtureUses(`
    import fs from 'node:fs';
    function write(name) { fs.writeFileSync(name, ''); }
    const save = (name) => write(name);
    for (const fs of clients) save('Loop.java');
    function run(fs) {
      write('Parameter.java');
      const fake = (name) => fs.writeFileSync(name, '');
      fake('Mock.java');
    }
  `);
  assert.deepEqual(
    uses.map(({ path }) => path),
    ['Loop.java', 'Parameter.java'],
  );
});

test('hoists var to its function without shadowing filesystem imports in other functions', () => {
  const uses = javaFixtureUses(`
    import fs from 'node:fs';
    function inspect() {
      function save(file) { fs.writeFileSync(file, ''); }
      save('Before.java');
      if (ready) { var { fs } = client; }
      fs.readFileSync('After.java');
    }
    function real() {
      const inner = () => { for (var fs of clients) fs.readFileSync('Loop.java'); };
      class Store { static { var fs = client; fs.readFileSync('Static.java'); } }
      fs.readFileSync('Disk.java');
    }
  `);
  assert.deepEqual(
    uses.map(({ path }) => path),
    ['Disk.java'],
  );
});

test('recognizes explicit filesystem stubs and keeps calls through a partial mock', () => {
  const read = "import { readFileSync } from 'node:fs'; readFileSync('File.java');";
  assert.deepEqual(
    javaFixtureUses(read + "vi.mock('node:fs', () => ({ readFileSync: vi.fn() }));"),
    [],
  );
  assert.deepEqual(
    javaFixtureUses(read + "vi.mock('node:fs', () => { return { readFileSync: vi.fn() }; });"),
    [],
  );
  const partial =
    "vi.mock('node:fs', async (original) => ({ ...await original(), writeFileSync: vi.fn() }));";
  assert.deepEqual(
    javaFixtureUses(read + partial).map(({ path }) => path),
    ['File.java'],
  );
});

test('allows graph metadata, mocked paths, and file-backed projects in other languages', () => {
  const source = `
    import fs from 'node:fs';
    import { useFixture } from '../helpers.js';
    const locations = ['src/Main.java', 'Class:Example.java:Example'];
    const virtual = { 'Example.java': { line: 1 } };
    checkGraphLocations(virtual, locations);
    expect(report.languageForPath('Empty.java')).toBe('java');
    fs.writeFileSync('real.rs', 'fn main() {}');
    useFixture('swift-module', { 'Model.swift': 'struct Model {}' });
  `;
  assert.deepEqual(javaFixtureUses(source), []);
  assert.deepEqual(
    javaFixtureUses("import fs from 'node:fs'; vi.mock('node:fs'); fs.readFileSync('Mock.java');"),
    [],
  );
});

test('recognizes a Rust fixture whose only declaration is a type alias', () => {
  const uses = fixtureUses(
    'rust',
    "const files = { 'src/lib.rs': 'type Alias = u8;' };",
    'test/integration/resolvers/rust-alias.test.ts',
  );
  assert.deepEqual(
    uses.map(({ path }) => path),
    ['src/lib.rs'],
  );
});

test('detects Java declarations in virtual file maps and language fixture tables', () => {
  const uses = javaFixtureUses(`
    const contents = { 'Example.java': 'package demo; class Example {}' };
    const fixtures = { java: ['java', 'class Sample {}'], csharp: ['cs', 'class Sample {}'] };
    const packages = { 'Example.java': 'demo', 'Else.java': 'org.example' };
  `);
  assert.deepEqual(
    uses.map(({ path }) => path),
    ['Example.java', 'java'],
  );
});

test('follows a local writer and rename fixture factory while leaving virtual map helpers alone', () => {
  const source = `
    import { writeFile } from 'node:fs/promises';
    import { createRenameFixtureHelpers } from '../helpers/rename-provider-fixture.js';
    const { expectRename: rename } = createRenameFixtureHelpers();
    async function writeFixture(root, name, contents) { await writeFile(root + '/' + name, contents); }
    const stage = (root, name) => writeFixture(root, name, 'class T {}');
    stage('/tmp/repo', 'T.java');
    rename({ 'Car.java': 'class Car {}' }, 'Car', 'Vehicle');
    const inMemory = (files) => Object.keys(files);
    inMemory({ 'Metadata.java': [] });
  `;
  assert.deepEqual(
    javaFixtureUses(source).map(({ method }) => method),
    ['stage', 'rename'],
  );
});

test('finds Go compiler projects through aliased resolver roots and path operations', () => {
  const source = `
    import { join } from 'node:path';
    import { FIXTURES as roots, CROSS_FILE_FIXTURES as cross } from './resolvers/helpers.js';
    import { runPipelineFromRepo as analyze } from '../pipeline.js';
    analyze(join(roots, 'go-qualified-base'));
    analyze(join(cross, 'go-cross-file'));
  `;
  const calls = fixtureUses('go', source, 'integration/shared.test.ts');
  assert.deepEqual(
    calls.filter(({ method }) => method !== 'join').map(({ method, path }) => [method, path]),
    [
      ['runPipelineFromRepo', 'fixtures/lang-resolution/go-qualified-base'],
      ['runPipelineFromRepo', 'fixtures/cross-file-binding/go-cross-file'],
    ],
  );
});

test('checks Go source reads in resolver suites and project paths in every suite', () => {
  const source = `
    import { readFile as read } from 'node:fs/promises';
    read('fixtures/compiler-conformance/go-promoted-methods/main.go');
    read('scratch/main.go');
  `;
  const paths = (suite) => fixtureUses('go', source, suite).map(({ path }) => path);
  const project = 'fixtures/compiler-conformance/go-promoted-methods/main.go';
  assert.deepEqual(paths('integration/resolvers/client.test.ts'), [project, 'scratch/main.go']);
  // ownsProject matches even when inline source detection is disabled.
  assert.deepEqual(paths('integration/shared.test.ts'), [project]);
});

test('requires Go resolver source maps and local fixture writers to live in conformance', () => {
  const source = `
    import fs from 'node:fs';
    import { writeFixtureRepo as write } from './helpers.js';
    const files = { 'api/api.go': ['package api', 'func Lookup() {}'].join('\\n') };
    write(dir, { ...files });
    function stage(name) { fs.writeFileSync(name, 'package main'); }
    stage('main.go');
  `;
  const uses = fixtureUses('go', source, 'integration/resolvers/selector.test.ts');
  assert.deepEqual(
    uses.map(({ method, path }) => [method, path]),
    [
      ['writeFixtureRepo', 'api/api.go'],
      ['stage', 'main.go'],
    ],
  );
  const outsideResolver = fixtureUses('go', source, 'unit/scope-resolution/go/captures.test.ts');
  assert.deepEqual(
    outsideResolver.map(({ method, path }) => [method, path]),
    [['writeFixtureRepo', 'api/api.go']],
  );
});

test('reserves callable fixture sources without claiming unrelated runSource functions', () => {
  const filename = 'integration/resolvers/callable-value-flow.test.ts';
  // These are literal tokens in a test source file, including their quotes.
  for (const [provider, extension, code] of [
    ['python', 'py', "'def target(): pass'"],
    ['ruby', 'rb', "'def target; end'"],
    ['r', 'R', "'target <- function() 1'"],
    ['rust', 'rs', "'fn target() {}'"],
  ]) {
    const snippet = `
      const { runSource: run } = createCallableFixtures(runPipelineFromRepo);
      const copy = run;
      copy('${extension}', ${code});
      function unrelated(runSource) { runSource('${extension}', ${code}); }
      run('vue', ${code});
      run('${extension}', 'graph metadata');
    `;
    const paths = (text) => fixtureUses(provider, text, filename).map((use) => use.path);
    const expected = ['main.' + extension];
    assert.deepEqual(paths(snippet), expected, provider);
    const aliased = `
      import { createCallableFixtures as create } from '../../helpers/callable-value-flow.js';
      const { runSource: run } = create(runPipelineFromRepo);
      const fixtures = create(runPipelineFromRepo);
      run('${extension}', ${code});
      fixtures.runSource('${extension}', ${code});
    `;
    assert.deepEqual(paths(aliased), [...expected, ...expected], provider);
    assert.deepEqual(
      paths(`function unrelated(createCallableFixtures) { ${snippet} }`),
      [],
      provider,
    );
    assert.deepEqual(
      paths(`const rows = [{ extension: '${extension}', source: ${code} }];`),
      expected,
      provider,
    );
  }
});

test('owns resolution fixtures embedded as matrix rows, file maps and worker inputs', () => {
  for (const [provider, file, code] of [
    ['java', 'A.java', 'class A {}'],
    ['go', 'a.go', 'package main'],
    ['javascript', 'main.js', 'export function main() {}'],
    ['javascript', 'module.cjs', 'module.exports = { name: 1 };'],
    ['javascript', 'entry.mjs', "import './side-effect.js';"],
    ['javascript', 'app.jsx', 'const App = () => <hello/>;'],
    ['php', 'User.php', '<?php class User {}'],
    ['ruby', 'app.rb', 'def dispatch; send_now(); end'],
    ['ruby', 'mail.rb', 'class Mail; end'],
    ['r', 'main.R', 'deliver <- function() 1'],
    ['r', 'main.r', 'library(methods)'],
    ['typescript', 'a.cts', 'const obj = { key() {} };'],
    ['typescript', 'effects.ts', "import './polyfill';"],
    ['typescript', 'compact.mts', 'import"./polyfill";'],
    ['typescript', 'a.mts', 'export function f() {}'],
    ['typescript', 'a.tsx', 'const App = () => <div/>;'],
    ['c', 'a.c', 'int main(void) {}'],
    ['cpp', 'value.h', '#define SIZE 4'],
    ['c', 'helpers.c', '#  define DOUBLE(x) ((x) * 2)'],
    ['cpp', 'value.hpp', '#define SIZE 4'],
    ['cpp', 'a.hpp', 'struct Box {};'],
    ['cpp', 'a.cpp', '#include "a.hpp"'],
    ['csharp', 'A.cs', 'namespace App; class A {}'],
    ['swift', 'A.swift', 'struct Box {}'],
    ['kotlin', 'A.kt', 'fun read() = 1'],
    ['kotlin', 'build.kts', 'val greeting = "hello"'],
    ['dart', 'a.dart', 'void main() {}'],
    ['dart', 'count.dart', 'int count() { return 1; }'],
    ['dart', 'answer.dart', 'int get answer => 42;'],
    ['dart', 'block.dart', 'String? get title { return null; }'],
    ['dart', 'model.dart', 'User? find() => null;'],
    ['dart', 'async.dart', 'Future<List<data.User>> fetch<T>() async => [];'],
    ['dart', 'library.dart', 'data.User read(int id) => data.User(id);'],
    ['objective-c', 'A.m', '@implementation A\n@end'],
    ['objective-c', 'B.mm', '#import "B.h"'],
    ['objective-c', 'Helper.m', 'id helper(void) { return (id)0; }'],
    ['objective-c', 'Value.mm', 'static double value() { return 1.5; }'],
    ['objective-c', 'Read.m', 'NSString *readTitle(void) { return @"title"; }'],
    ['rust', 'a.rs', 'fn main() {}'],
  ]) {
    const snippet = `const src = ${JSON.stringify(code)}; const name = '${file}';`;
    for (const row of [
      `createCallableFixtures(run).runSource('${file.split('.')[1]}', src)`,
      '{ file: name, source: src }',
      '{ path: name, content: src }',
      '{ [name]: src }',
      `{ extension: '${file.split('.')[1]}', source: src }`,
    ]) {
      const uses = fixtureUses(
        provider,
        snippet + 'const cases = [' + row + '];',
        'integration/resolvers/mixed.test.ts',
      );
      assert.equal(uses.length, 1, provider + ' ' + row);
      assert.ok(uses[0].path.endsWith(file.slice(file.indexOf('.'))));
    }
  }
});

test('owns worker fixtures and named projects in split resolver suites', () => {
  const source = `
    const { labelsFor: labels, callEdges } = createWorkerFixtures(run, worker);
    labels('Handler.kt', 'val handler = { x: Int -> x }', 'handler');
    callEdges('main.dart', 'void run() {}');
    labels('app.rb', 'handler = ->(x) { x }', 'handler');
    callEdges('types.R', 'setClass("Mail")');
    const analyze = runFixture;
    analyze('kotlin-callable-alternatives');
    analyze('dart-callable-alternatives');
    analyze('objective-c-messages');
    analyze('ruby-callable-alternatives');
    analyze('r-qualified-exports');
  `;
  const paths = (provider) =>
    fixtureUses(provider, source, 'integration/resolvers/providers.test.ts').map(
      (issue) => issue.path,
    );
  assert.deepEqual(paths('kotlin'), ['Handler.kt', 'kotlin-callable-alternatives']);
  assert.deepEqual(paths('dart'), ['main.dart', 'dart-callable-alternatives']);
  assert.deepEqual(paths('objective-c'), ['objective-c-messages']);
  assert.deepEqual(paths('ruby'), ['app.rb', 'ruby-callable-alternatives']);
  assert.deepEqual(paths('r'), ['types.R', 'r-qualified-exports']);
});

test('recognizes R projects selected by helpers or worker tables under the fixture root', () => {
  const suite = 'integration/worker.test.ts';
  const dynamic = `
    import path from 'node:path';
    const use = (fixture) => path.join(FIXTURES, fixture);
  `;
  for (const [row, project] of [
    ["use('r-package-layout');", 'r-package-layout'],
    [
      "const cases = { 'r-call-attribution': 10 }; Object.keys(cases).map(use);",
      'r-call-attribution',
    ],
  ]) {
    const uses = fixtureUses('r', dynamic + row, suite);
    assert.ok(
      uses.some((issue) => issue.path.endsWith('/' + project)),
      project,
    );
    assert.deepEqual(fixtureUses('r', row, suite), []);
  }
  assert.deepEqual(fixtureUses('r', dynamic + "use('rust-methods');", suite), []);
  assert.deepEqual(fixtureUses('r', dynamic + "use('r-no-such-project');", suite), []);
});

test('ties R projects to the parameter used by a dynamic fixture path', () => {
  const suite = 'integration/r-worker-owner-absence.test.ts';
  const source = `
    import path from 'node:path';
    const metadata = { 'r-packages': 1 };
    function other(name) { return path.join(FIXTURES, name); }
    other('go-calls');
    expect('r-package-layout').toBe(label);
  `;
  assert.deepEqual(fixtureUses('r', source, suite), []);
  const worker = `
    const load = (fixture) => path.join(FIXTURES, fixture);
    const counts = {
      'r-namespace-imports': 2,
      'rust-methods': 1,
      'r-no-such-project': 4,
      'r-package-layout': 3,
    };
  `;
  const shadowed = 'function check(Object) { Object.keys(counts).map(load); }';
  assert.deepEqual(fixtureUses('r', source + worker + shadowed, suite), []);
  for (const selection of [
    "it.each(Object.entries(counts))('worker', (fixture, count) => path.join(FIXTURES, fixture));",
    'Object.keys(counts).map(load);',
    "const selected = { ...counts, 'r-package-layout': 1 } as const; Object.keys(selected).map(load);",
    "it.each(Object.entries({ ...counts }))('inline', (fixture) => path.join(FIXTURES, fixture));",
    "load('r-namespace-imports'); load('r-package-layout'); load('r-namespace-imports');",
  ]) {
    assert.deepEqual(
      fixtureUses('r', source + worker + selection, suite).map(({ path }) => path),
      ['fixtures/lang-resolution/r-namespace-imports', 'fixtures/lang-resolution/r-package-layout'],
      selection,
    );
  }
});

test('guards direct Ruby capture input and leaves the performance tripwire independent', () => {
  const source = "emitRubyScopeCaptures('class Foo::Bar; end', 'test.rb');";
  const uses = fixtureUses('ruby', source, 'integration/resolvers/ruby-namespaced.test.ts');
  assert.deepEqual(
    uses.map(({ path }) => path),
    ['test.rb'],
  );
  assert.deepEqual(
    fixtureUses('ruby', source, 'integration/ruby-scope-capture-tripwire.test.ts'),
    [],
  );
});

test('prevents Ruby accessors returning to the TypeScript worker metadata suite', () => {
  const suite = 'integration/field-info-worker-metadata.test.ts';
  const source = `
    pool.dispatch([
      { path: 'reader.rb', content: 'class Reader; attr_reader :foo; end' },
      { path: 'fields.ts', content: 'class Holder { static p = new Target() }' },
    ]);
  `;
  assert.deepEqual(
    fixtureUses('ruby', source, suite).map(({ path }) => path),
    ['reader.rb'],
  );
  assert.deepEqual(fixtureUses('typescript', source, suite), []);
});

test('distinguishes Ruby lambdas from graph edge arrows in resolver tuples', () => {
  const source = `
    const rows = [
      ['a.rb', 'rel:CALLS:Function:a.rb:handler->Method:a.rb:target#1'],
      ['block.rb', '-> { 1 }'],
      ['params.rb', '->(x) { x }'],
      ['bare.rb', '-> x do x end'],
      ['default.rb', '-> x = 1 { x }'],
      ['keyword.rb', '-> x: do x end'],
    ];
  `;
  const uses = fixtureUses('ruby', source, 'integration/resolvers/mixed.test.ts');
  assert.deepEqual(
    uses.map(({ path }) => path),
    ['block.rb', 'params.rb', 'bare.rb', 'default.rb', 'keyword.rb'],
  );
});

test('keeps Ruby and R fixture ownership distinct from graph metadata and other languages', () => {
  const source = `
    import { join } from 'node:path';
    const root = 'test/fixtures';
    const projects = [
      join(root, 'cross-file-binding', 'rb-cross-file'),
      join(root, 'lang-resolution', 'ruby-calls'),
      join(root, 'lang-resolution', 'r-warm-cache'),
      join(root, 'lang-resolution', 'rust-methods'),
    ];
    for (const project of projects) runPipelineFromRepo(project);
    const rows = [
      ['app.rb', 'require_relative "mail"'],
      ['app.r', 'mail::deliver()'],
      ['metadata.rb', 'Method:app.rb:send_now'],
      ['metadata.R', 'Function:app.R:deliver'],
    ];
  `;
  const suite = 'integration/resolvers/mixed.test.ts';
  const paths = (provider) => fixtureUses(provider, source, suite).map(({ path }) => path);
  assert.deepEqual(paths('ruby'), [
    'test/fixtures/cross-file-binding/rb-cross-file',
    'test/fixtures/lang-resolution/ruby-calls',
    'app.rb',
  ]);
  assert.deepEqual(paths('r'), ['test/fixtures/lang-resolution/r-warm-cache', 'app.r']);
});

test('reports a shared .h header under exactly one compiler owner', () => {
  for (const [suite, file, owner] of [
    ['mixed', 'value.h', 'cpp'],
    ['cpp-overloads', 'value.h', 'cpp'],
    ['c-coverage', 'value.h', 'c'],
    ['mixed', 'lang-resolution/c-macro/value.h', 'c'],
    ['objc-overloads', 'value.h', 'objective-c'],
    ['objective-c-provider', 'value.h', 'objective-c'],
    ['mixed', 'compiler-conformance/objective-c-methods/value.h', 'objective-c'],
    ['objective-c-provider', 'lang-resolution/c-macro/value.h', 'c'],
    ['c-coverage', 'lang-resolution/cpp-box/value.h', 'cpp'],
  ]) {
    const filename = 'integration/resolvers/' + suite + '.test.ts';
    const code = '#include "dep.h"\nstruct Box {};';
    for (const row of [{ file, source: code }, { path: file, content: code }, { [file]: code }]) {
      const source = 'const inputs = [' + JSON.stringify(row) + '];';
      const owners = ['c', 'cpp', 'objective-c'].filter(
        (candidate) => fixtureUses(candidate, source, filename).length,
      );
      assert.deepEqual(owners, [owner], filename + ' ' + file);
    }
  }
});

test('recognizes Objective-C function prototypes only in headers owned by that provider', () => {
  const source = 'const inputs = [{ "Helper.h": "id helper(void);" }];';
  assert.equal(
    fixtureUses('objective-c', source, 'integration/resolvers/objc-api.test.ts').length,
    1,
  );
  for (const suite of ['cpp-api', 'c-api', 'mixed']) {
    assert.equal(
      fixtureUses('objective-c', source, 'integration/resolvers/' + suite + '.test.ts').length,
      0,
    );
  }
});

test('guards shared resolution suites without claiming unrelated products or metadata', () => {
  const row = "const cases = [{ path: 'example.ts', content: 'export class Example {}' }];";
  for (const filename of [
    'integration/closure-binding-labels.test.ts',
    'test\\integration\\resolvers\\receiver.test.ts',
  ]) {
    assert.equal(fixtureUses('typescript', row, filename).length, 1);
  }
  for (const filename of [
    'unit/fts.test.ts',
    'integration/resolvers/express-routes.test.ts',
    'integration/embedding.test.ts',
  ]) {
    assert.deepEqual(fixtureUses('typescript', row, filename), []);
  }
  const workerInput =
    "const rows = [{ path: 'after.mjs', content: 'export function after() {}' }];";
  assert.deepEqual(
    fixtureUses('javascript', workerInput, 'integration/dangling-owner-edges.test.ts'),
    [],
  );
  assert.equal(
    fixtureUses('javascript', workerInput, 'integration/resolvers/receiver.test.ts').length,
    1,
  );
  const metadata = "const edges = [{ file: 'src/main.go', source: 'Function:src/main.go:call' }];";
  assert.deepEqual(fixtureUses('go', metadata, 'integration/resolvers/matrix.test.ts'), []);
  assert.deepEqual(
    fixtureUses(
      'python',
      "const cases = [{ file: 'a.py', source: 'class Example: pass' }];",
      'integration/resolvers/matrix.test.ts',
    ),
    [],
  );
});

test('checks filename and source pairs in table-driven resolver fixtures', () => {
  const source = `
    const legacy = 'const obj = { [077]() {} };';
    const cases = [
      ['process import', 'main.js', "import runtime from 'process';", 'env', true],
      ['controller', 'User.php', '<?php class User {}'],
      ['metadata', 'other.js', 'Function:other.js:read'],
    ] as const;
    it.each(cases)('%s', (label, file, content) => writeFixtureRepo(root, { [file]: content }));
    it.each([['component.jsx', legacy]])('%s', (file, source) => run(file, source));
  `;
  const suite = 'integration/resolvers/receiver-origin-provider-review.test.ts';
  const paths = (provider) => fixtureUses(provider, source, suite).map((issue) => issue.path);
  assert.deepEqual(paths('javascript'), ['main.js', 'component.jsx']);
  assert.deepEqual(paths('php'), ['User.php']);
  assert.deepEqual(fixtureUses('javascript', source, 'integration/embedding.test.ts'), []);
});

test('checks the importing file in conformance suites that exercise resolver adapters', () => {
  const source = `
    const from = 'app/Main.php';
    const { resolveImportTarget } = phpScopeResolver;
    resolveImportTarget('User', from, files, config);
  `;
  const uses = fixtureUses('php', source, 'integration/php-import-index-reuse.test.ts');
  assert.deepEqual(
    uses.map((issue) => issue.path),
    ['app/Main.php'],
  );
  assert.deepEqual(fixtureUses('php', source, 'unit/php-import-target-parity.test.ts'), []);
});

test('checks the source and file passed to the method extraction helper', () => {
  const source = `
    const code = 'class Example { #private() {} }';
    parseAndExtractMethods(parser, code, SupportedLanguages.JavaScript, 'src/example.js');
  `;
  const uses = fixtureUses('javascript', source, 'integration/has-method.test.ts');
  assert.deepEqual(
    uses.map((issue) => issue.path),
    ['src/example.js'],
  );
});

test('detects migrated Kotlin and Dart fixtures outside the Vitest resolver directory', () => {
  const examples = [
    ['kotlin', 'inheritance-source-visibility-review', 'Child.kt', 'class Child : Base()'],
    ['dart', 'dart-import-index-reuse', 'lib/main.dart', "import 'models.dart';"],
    ['dart', 'dart-shared-line-calls', 'calls.dart', 'int first() => bound();'],
  ];
  for (const [provider, suite, file, content] of examples) {
    const source = `writeFixtureRepo(root, ${JSON.stringify({ [file]: content })});`;
    const uses = fixtureUses(provider, source, `integration/${suite}.test.ts`);
    assert.deepEqual(
      uses.map((use) => use.path),
      [file],
      suite,
    );
  }
});

test('reserves provider project paths even when a suite is outside the resolver directory', () => {
  for (const [owner, folder] of [
    ['python', 'python-yet-to-register'],
    ['rust', 'rust-yet-to-register'],
    ['javascript', 'js-consumer-before-provider'],
    ['javascript', 'javascript-array-method-callback'],
    ['javascript', 'member-call-producer'],
    ['javascript', 'parameter-producer'],
    ['php', 'php-calls'],
    ['typescript', 'ts-references'],
    ['typescript', 'nuxt-auto-imports'],
    ['c', 'c-simple'],
    ['cpp', 'cpp-overloads'],
    ['csharp', 'csharp-global-using'],
    ['swift', 'swift-extension-access'],
    ['kotlin', 'kotlin-calls'],
    ['dart', 'dart-coverage'],
    ['objective-c', 'objective-c-selectors'],
  ]) {
    const source = `import path from 'node:path'; runPipelineFromRepo(path.join(FIXTURES, '${folder}'));`;
    const uses = fixtureUses(owner, source, 'integration/shared.test.ts');
    assert.ok(
      uses.some((issue) => issue.path.endsWith(folder)),
      owner,
    );
  }
});
