import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareReports } from '../compare.mjs';
import { fixtureEntries } from './check.mjs';

const pythonReportScript = fileURLToPath(new URL('./python-report.py', import.meta.url));
const pythonBin = process.env.PYTHON_BIN ?? 'python3';

function runReport(dir, entry, names) {
  const stdout = execFileSync(pythonBin, ['-B', pythonReportScript, dir, entry, ...names], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return JSON.parse(stdout);
}

test('python-report handles stdout prints, decorators, and UTF-16 column offsets', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gitnexus-py-conformance-'));
  try {
    writeFileSync(
      path.join(dir, 'sample.py'),
      [
        'class Greeter:',
        '    @staticmethod',
        '    def greet(msg):',
        '        print("noisy stdout", msg)',
        '        return msg',
        '',
        '    def entry(self):',
        '        _ = "🚀"; return self.greet("ok")',
        '',
      ].join('\n'),
      'utf8',
    );

    const report = runReport(dir, 'from sample import Greeter; Greeter().entry()', ['greet']);
    assert.equal(report.producer, 'CPython');
    assert.equal(report.edges.length, 1);
    assert.deepEqual(report.edges[0], {
      from: 'sample.py#7:4',
      to: 'sample.py#3:4',
    });
    assert.equal(report.sites.length, 1);
    // "🚀" is 4 UTF-8 bytes but 2 UTF-16 code units, so `self.greet("ok")` starts at col 25.
    assert.deepEqual(report.sites[0], {
      file: 'sample.py',
      start: '8:25',
      end: '8:41',
      status: 'resolved',
      target: 'sample.py#3:4',
    });

    // Negative check: mismatching target must be rejected by compareReports.
    assert.throws(() =>
      compareReports(report, {
        ...report,
        sites: [{ ...report.sites[0], target: 'sample.py#99:0' }],
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeFixture(t, source, encoding = 'utf8') {
  const dir = mkdtempSync(path.join(tmpdir(), 'gitnexus-py-conformance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'sample.py'), source, encoding);
  return dir;
}

function assertReportFailure(dir, entry, names, message) {
  const result = spawnSync(pythonBin, ['-B', pythonReportScript, dir, entry, ...names], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, message);
}

test('module code on line one and recursion have distinct callers', (t) => {
  const dir = writeFixture(
    t,
    ['def target(depth):', '    if depth:', '        target(depth=0)', 'target(*(1,))'].join('\n'),
  );
  const report = runReport(dir, 'import sample', ['target']);
  assert.deepEqual(report.edges, [
    { from: 'sample.py', to: 'sample.py#1:0' },
    { from: 'sample.py#1:0', to: 'sample.py#1:0' },
  ]);
  assert.deepEqual(
    report.sites.map(({ start, end }) => [start, end]),
    [
      ['4:0', '4:13'],
      ['3:8', '3:23'],
    ],
  );
});

test('a selected call from a lambda requires a supported caller', (t) => {
  const dir = writeFixture(
    t,
    [
      'def target():',
      '    pass',
      'def entry():',
      '    target()',
      '    callback = lambda: target()',
      '    callback()',
    ].join('\n'),
  );
  assertReportFailure(dir, 'from sample import entry; entry()', ['target'], /caller <lambda>/);
});

test('a property callback cannot inherit an enclosing call span', (t) => {
  const dir = writeFixture(
    t,
    [
      'class Model:',
      '    @property',
      '    def value(self):',
      '        return 1',
      'def outer(value):',
      '    return value',
      'def entry():',
      '    return outer(Model().value)',
    ].join('\n'),
  );
  const entry = 'from sample import entry; entry()';
  assertReportFailure(dir, entry, ['value', 'outer'], /explicit call site for 'value'/);
  assert.deepEqual(runReport(dir, entry, ['outer']).sites, [
    { file: 'sample.py', start: '8:11', end: '8:31', status: 'resolved', target: 'sample.py#5:0' },
  ]);
});

test('a callback invoked by a builtin call is not its explicit target', (t) => {
  const dir = writeFixture(
    t,
    [
      'def target(value):',
      '    return value',
      'def entry():',
      '    return list(map(target, [1]))',
    ].join('\n'),
  );
  assertReportFailure(
    dir,
    'from sample import entry; entry()',
    ['target'],
    /explicit call site for 'target'/,
  );
});

test('resuming a selected generator cannot inherit the consumer call span', (t) => {
  const dir = writeFixture(
    t,
    [
      'def selected():',
      '    yield 1',
      'def entry():',
      '    generator = selected()',
      '    return list(generator)',
    ].join('\n'),
  );
  assertReportFailure(
    dir,
    'from sample import entry; entry()',
    ['selected'],
    /generator or coroutine 'selected'/,
  );
});

test('source positions count physical lines and UTF-16 code units', (t) => {
  const callLine = '    _ = "🚀"; return target()';
  const dir = writeFixture(
    t,
    ['def target():', '    pass', 'def entry():', '    _ = "before\u2028after"', callLine].join(
      '\r\n',
    ),
  );
  const report = runReport(dir, 'from sample import entry; entry()', ['target']);
  assert.deepEqual(report.sites, [
    {
      file: 'sample.py',
      start: `5:${callLine.indexOf('target')}`,
      end: `5:${callLine.length}`,
      status: 'resolved',
      target: 'sample.py#1:0',
    },
  ]);
});

test('source encoding honors a UTF-8 BOM and a Python encoding cookie', (t) => {
  const bom = writeFixture(t, '\uFEFFdef target():\n    pass\ntarget()');
  const latin1 = writeFixture(
    t,
    '# coding: latin-1\ndef target():\n    pass\n_ = "café"; target()',
    'latin1',
  );
  const bomReport = runReport(bom, 'import sample', ['target']);
  const latin1Report = runReport(latin1, 'import sample', ['target']);
  assert.deepEqual(bomReport.sites, [
    { file: 'sample.py', start: '3:0', end: '3:8', status: 'resolved', target: 'sample.py#1:0' },
  ]);
  assert.deepEqual(latin1Report.sites, [
    { file: 'sample.py', start: '4:12', end: '4:20', status: 'resolved', target: 'sample.py#2:0' },
  ]);
});

test('every selected name requires a recorded in-fixture call site', (t) => {
  const dir = writeFixture(
    t,
    [
      'def target():',
      '    pass',
      'def missing():',
      '    pass',
      'def entry():',
      '    target()',
    ].join('\n'),
  );
  assertReportFailure(
    dir,
    'from sample import entry, missing; entry(); missing()',
    ['target', 'missing'],
    /No in-fixture call sites for selected names: missing/,
  );
});

test('the manifest requires fixtures with nonempty name selectors', () => {
  assert.throws(() => fixtureEntries({}), /at least one fixture/);
  for (const names of [[], ['target', '']]) {
    assert.throws(
      () => fixtureEntries({ sample: { entry: 'import sample', names } }),
      /selected name/,
    );
  }
});

test('a joined fixture-created thread fails even after an observed call', (t) => {
  const dir = writeFixture(
    t,
    [
      'from threading import Thread',
      'def target():',
      '    pass',
      'def worker():',
      '    target()',
      'def entry():',
      '    target()',
      '    thread = Thread(target=worker)',
      '    thread.start()',
      '    thread.join()',
    ].join('\n'),
  );
  assertReportFailure(
    dir,
    'from sample import entry; entry()',
    ['target'],
    /Fixture-created threads are unsupported/,
  );
});

test('multiline method instructions report the full AST call ranges', (t) => {
  const dir = writeFixture(
    t,
    [
      'class User:',
      '    def sávé(self):',
      '        return True',
      'class Repo:',
      '    def get_user(self):',
      '        return User()',
      '',
      'def entry():',
      '    return (Repo()',
      '            .get_user()',
      '            .sávé())',
    ].join('\n'),
  );
  const report = runReport(dir, 'from sample import entry; entry()', ['get_user', 'sávé']);
  assert.deepEqual(report.sites, [
    { file: 'sample.py', start: '9:12', end: '10:23', status: 'resolved', target: 'sample.py#5:4' },
    { file: 'sample.py', start: '9:12', end: '11:19', status: 'resolved', target: 'sample.py#2:4' },
  ]);
});

test('the synthetic entry remains outside the fixture when it is the working directory', (t) => {
  const dir = writeFixture(t, 'def target():\n    pass\n\ndef entry():\n    target()');
  const entry = 'from sample import target, entry; target(); entry()';
  const result = spawnSync(pythonBin, ['-B', pythonReportScript, dir, entry, 'target'], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).edges, [
    { from: 'sample.py#4:0', to: 'sample.py#1:0' },
  ]);
});

test('the low-level thread launch alias also fails the report', (t) => {
  const dir = writeFixture(
    t,
    [
      'from _thread import start_new',
      'from threading import Event',
      'done = Event()',
      'def target():',
      '    pass',
      'def worker():',
      '    target()',
      '    done.set()',
      'def entry():',
      '    target()',
      '    start_new(worker, ())',
      '    if not done.wait(2):',
      '        raise RuntimeError("worker did not finish")',
    ].join('\n'),
  );
  assertReportFailure(
    dir,
    'from sample import entry; entry()',
    ['target'],
    /Fixture-created threads are unsupported/,
  );
});

test('an unfiltered reporter run also requires a site', (t) => {
  const dir = writeFixture(t, 'def target():\n    pass');
  assertReportFailure(dir, 'import sample', [], /No in-fixture call sites found/);
});
