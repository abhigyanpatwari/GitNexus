import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { checkProjects, checkReports, validateProject } from './projects.mjs';
import { compilerDiagnostics, diagnosticForCall, sourcePositions } from './positions.mjs';
import { compilerReport } from './report.mjs';
import { compilerPath } from './toolchain.mjs';

const project = { project: 'controls', names: new Set(['pick']), sites: 2, edges: 2 };
const from = 'Input#4:0';
const [first, second] = ['Input#1:0', 'Input#2:0'];
const report = {
  producer: 'control',
  diagnostics: [],
  declarations: [first, second].map((at) => ({ name: 'pick', at })),
  sites: [first, second].map((target, index) => ({
    name: 'pick',
    file: 'Input',
    start: '4:' + 10 * index,
    end: '4:' + (10 * index + 7),
    status: 'resolved',
    target,
  })),
  edges: [first, second].map((to) => ({ from, to })),
};

test('detects swapped overloads on the same line even when the graph pairs agree', () => {
  checkReports(project, report, structuredClone(report));
  const swapped = structuredClone(report);
  swapped.sites[0].target = second;
  swapped.sites[1].target = first;
  assert.throws(() => checkReports(project, report, swapped), /Input:4:0/);
});

test('detects omitted and extra calls, edges and declarations independently', () => {
  for (const field of ['sites', 'edges', 'declarations']) {
    const missing = structuredClone(report);
    missing[field].pop();
    assert.throws(() => checkReports(project, report, missing));
    const extra = structuredClone(report);
    extra[field].push({
      ...extra[field][0],
      start: '3:0',
      end: '3:7',
      from: 'Input#3:0',
      at: 'Input#3:0',
    });
    assert.throws(() => checkReports(project, report, extra));
  }
  assert.throws(
    () => checkReports(project, { ...report, diagnostics: ['CS0121'] }, report),
    /diagnostics/,
  );
});

test('keeps ambiguous and rejected outcomes distinct and requires zero published edges', () => {
  const negative = { ...project, edges: 0 };
  const expected = {
    ...report,
    edges: [],
    sites: report.sites.map(({ target, ...site }, i) => ({
      ...site,
      status: i ? 'ambiguous' : 'rejected',
    })),
  };
  checkReports(negative, expected, structuredClone(expected));
  const swapped = structuredClone(expected);
  swapped.sites.reverse();
  swapped.sites[0].status = 'rejected';
  assert.throws(() => checkReports(negative, expected, swapped), /ambiguous/);
  assert.throws(
    () => checkReports(negative, expected, { ...expected, edges: report.edges }),
    /edge/,
  );
  const fabricated = structuredClone(expected);
  fabricated.sites[0].target = first;
  assert.throws(() => checkReports(negative, expected, fabricated), /Unexpected target/);
});

test('rejects duplicate ranges, collapsed declarations and omitted families on both sides', () => {
  const duplicate = { ...report, sites: [report.sites[0], report.sites[0]] };
  assert.throws(() => checkReports(project, duplicate, duplicate), /Duplicate call/);
  const collapsed = { ...report, declarations: [report.declarations[0], report.declarations[0]] };
  assert.throws(() => checkReports(project, collapsed, collapsed), /Duplicate source/);
  assert.throws(
    () => checkReports({ ...project, names: new Set(['pick', 'read']) }, report, report),
    /selected families/,
  );
  assert.throws(() => checkReports({ ...project, sites: 3 }, report, report), /compiler sites/);
});

test('merges repeated compiler nodes only when the caller and target agree', () => {
  const definitions = new Map(report.declarations.map((definition, i) => [i, definition]));
  const call = { ...report.sites[0], from, id: 0 };
  const reference = compilerReport('compiler', definitions, [call, call]);
  assert.deepEqual(reference.sites, [report.sites[0]]);
  for (const change of [{ from: 'Different' }, { id: 1 }]) {
    assert.throws(
      () => compilerReport('compiler', definitions, [call, { ...call, ...change }]),
      /Conflicting calls/,
    );
  }
  assert.throws(
    () => compilerReport('compiler', definitions, [{ ...call, id: 5 }]),
    /no source definition/,
  );
});

test('prevents empty selections and unrecognized or malformed fixture settings', () => {
  const row = { project: 'c-controls', sites: 2, edges: 1, families: ['pick'] };
  assert.deepEqual(validateProject(row, 'c'), project.names);
  for (const invalid of [
    { sites: 0 },
    { edges: 3 },
    { families: [] },
    { families: ['pick', 'pick'] },
    { diagnostics: 'ambiguous' },
    { modules: ['Use'] },
    { diagnostic: [] },
  ]) {
    assert.throws(() => validateProject({ ...row, ...invalid }, 'c'));
  }
});

test('translates UTF-8 token offsets to UTF-16 columns without expanding tabs', () => {
  const bytes = Buffer.from('π\r\n\t🦉.go()');
  const position = sourcePositions(bytes);
  assert.equal(position(bytes.indexOf('go')), '2:4');
  assert.equal(position(bytes.length), '2:8');
  assert.throws(() => position(1), /UTF-8/);
  assert.throws(() => position(bytes.length + 1), /offset/);
});

test('requires one compiler error inside each rejected call', () => {
  const bytes = Buffer.from('func f() {\n  /*π*/ value.pick()\n}');
  const file = 'Input.swift';
  const error = 'Input.swift:2:16: error: cannot call pick [invalid_call]';
  const errors = compilerDiagnostics(error, file, bytes, () => 'invalid_call');
  const start = bytes.indexOf('value');
  const end = bytes.indexOf(')', start) + 1;
  assert.equal(errors[0].offset, bytes.indexOf('pick'));
  assert.throws(() => diagnosticForCall(errors, 0, start, file), /one error/);
  assert.throws(() => diagnosticForCall([...errors, ...errors], start, end, file), /one error/);
  assert.equal(diagnosticForCall(errors, start, end, file), 'invalid_call');
  assert.throws(() => diagnosticForCall(errors, start, end, file), /shared/);
  assert.throws(() => compilerDiagnostics(error, file, bytes, () => undefined));
  assert.throws(() => compilerDiagnostics(error, 'Other.swift', bytes, () => 'invalid_call'));
});

test(
  'resolves external compiler drivers without losing their symlink names',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'compiler-path-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const local = join(root, 'node_modules', '.bin');
    const unsafe = join(root, 'shared');
    const tools = join(root, 'install');
    const driver = join(root, 'swift-driver');
    writeFileSync(driver, '', { mode: 0o755 });
    for (const dir of [local, unsafe, tools]) {
      mkdirSync(dir, { recursive: true });
      symlinkSync(driver, join(dir, 'swiftc'));
    }
    chmodSync(unsafe, 0o777);
    const skipped = ['', '.', 'bin', local, unsafe].join(delimiter);
    const search = skipped + delimiter + tools;
    const executable = join(tools, 'swiftc');
    assert.throws(() => compilerPath('swiftc', { search: skipped }), /No executable/);
    assert.equal(compilerPath('swiftc', { search }), executable);
    assert.throws(() => compilerPath('../swiftc', { search }), /Unsupported/);

    // The hosted runner stores the actual driver under a writable /usr/share.
    chmodSync(driver, 0o777);
    assert.throws(() => compilerPath('swiftc', { search }), /No executable/);
    assert.equal(compilerPath('swiftc', { executable }), executable);
    for (const invalid of ['swiftc', driver, join(local, 'swiftc'), join(root, 'swiftc')]) {
      assert.throws(() => compilerPath('swiftc', { executable: invalid }), /Invalid/);
    }
    const packageDriver = join(local, 'dotnet');
    writeFileSync(packageDriver, '', { mode: 0o755 });
    const link = join(tools, 'dotnet');
    symlinkSync(packageDriver, link);
    assert.throws(() => compilerPath('dotnet', { executable: link }), /Invalid/);
    assert.throws(() => compilerPath('dotnet', { search }), /No executable/);
  },
);

test('finishes each compiler project before the next and reports all failures', async () => {
  const events = [];
  const rows = [{ project: 'one' }, { project: 'two' }];
  await assert.rejects(
    checkProjects(rows, async (row) => {
      events.push('start ' + row.project);
      await Promise.resolve();
      events.push('end ' + row.project);
      throw new Error('no compiler output');
    }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(
        error.errors.map((e) => e.message),
        ['one failed', 'two failed'],
      );
      return true;
    },
  );
  assert.deepEqual(events, ['start one', 'end one', 'start two', 'end two']);
});
