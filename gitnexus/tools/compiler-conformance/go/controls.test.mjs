import { compilerPath } from '../toolchain.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareCodeUnits, compareReports } from '../compare.mjs';
import { ensureGoOracleBinary, goCallReport, runGoOracle } from './go-report.mjs';
import { compareGoSnapshot, readGoSnapshot } from './check.mjs';

const GO_DIR = path.dirname(fileURLToPath(import.meta.url));
const GO_REPORT_MJS = path.join(GO_DIR, 'go-report.mjs');

function writeSources(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}

function makeTempProject(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-go-conformance-'));
  writeSources(dir, files);
  return dir;
}

function goCommand(dir, ...args) {
  const result = spawnSync(compilerPath('go'), args, {
    cwd: dir,
    env: {
      ...process.env,
      GOPROXY: 'off',
      GONOPROXY: 'none',
      GOSUMDB: 'off',
      GOTOOLCHAIN: 'local',
    },
    encoding: 'utf8',
    timeout: 90_000,
  });
  assert.ifError(result.error);
  return result;
}

test('converts UTF-16 code units accurately for surrogate pairs before call sites', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.com/utf16\n\ngo 1.21\n',
    'main.go': [
      'package main',
      '',
      'func greet() int { return 1 }',
      '',
      'func run() int {',
      '\t_ = "𝄞"; return greet()',
      '}',
      '',
    ].join('\n'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const report = runGoOracle(dir);
  assert.deepEqual(report.diagnostics, []);
  const callReport = goCallReport(report);
  assert.equal(callReport.sites.length, 1);
  // Line 6: \t (1) + `_ = "` (5) + `𝄞` (2 UTF-16 units) + `"; return ` (10) = col 18
  // `greet()` has length 7 => end col 25
  assert.equal(callReport.sites[0].start, '6:18');
  assert.equal(callReport.sites[0].end, '6:25');
  assert.equal(callReport.sites[0].target, 'main.go#3:0');
});

test('distinguishes value vs pointer receiver method sets and shadowed embedded methods', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.com/mset\n\ngo 1.21\n',
    'types.go': [
      'package mset',
      '',
      'type Runner interface { Run() }',
      '',
      'type ValImpl struct{}',
      'func (v ValImpl) Run() {}',
      '',
      'type PtrImpl struct{}',
      'func (p *PtrImpl) Run() {}',
      '',
      'type Base struct{}',
      'func (b Base) Run() {}',
      '',
      'type GoodChild struct{ Base }',
      '',
      'type ShadowChild struct{ Base }',
      'func (s ShadowChild) Run(extra int) {}',
      '',
      'type WrapImpl struct{ Runner }',
      '',
    ].join('\n'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const report = runGoOracle(dir);
  assert.deepEqual(report.diagnostics, []);

  const implMap = new Map(
    report.heritage.filter((h) => h.kind === 'IMPLEMENTS').map((h) => [`${h.from}->${h.to}`, h]),
  );

  const valEdge = implMap.get('types.go#5:5->types.go#3:5');
  assert.ok(valEdge);
  assert.equal(valEdge.implementsValue, true);
  assert.equal(valEdge.implementsPointer, true);

  const ptrEdge = implMap.get('types.go#8:5->types.go#3:5');
  assert.ok(ptrEdge);
  assert.equal(ptrEdge.implementsValue, false);
  assert.equal(ptrEdge.implementsPointer, true);

  const goodChildEdge = implMap.get('types.go#14:5->types.go#3:5');
  assert.ok(goodChildEdge);
  assert.equal(goodChildEdge.implementsValue, true);

  const wrapEdge = implMap.get('types.go#19:5->types.go#3:5');
  assert.ok(wrapEdge);
  assert.equal(wrapEdge.implementsValue, true);
  assert.equal(wrapEdge.implementsPointer, true);

  assert.equal(implMap.has('types.go#16:5->types.go#3:5'), false);

  const runnerMethod = report.declarations.find(
    (d) => d.kind === 'Method' && d.ownerName === 'Runner' && d.name === 'Run',
  );
  assert.ok(runnerMethod);
  const runnerImplStructs = new Set(
    report.methodImpls.filter((m) => m.to === runnerMethod.id).map((m) => m.structId),
  );
  assert.equal(runnerImplStructs.has('types.go#11:5'), true);
  assert.equal(runnerImplStructs.has('types.go#14:5'), true);
  assert.equal(runnerImplStructs.has('types.go#19:5'), true);
});

test('enforces module isolation without go.work and resolves cross-module imports with go.work', (t) => {
  const files = {
    'mod-a/go.mod': 'module example.com/moda\n\ngo 1.21\n',
    // The local call resolves from source, while math/bits requires the workspace export data.
    'mod-a/lib/lib.go':
      'package lib\nimport "math/bits"\nfunc Helper() int { return bits.Len(127) }\n',
    'mod-b/go.mod': 'module example.com/modb\n\ngo 1.21\n',
    'mod-b/main.go': [
      'package caller',
      '',
      'import "example.com/moda/lib"',
      '',
      'func Run() int {',
      '\treturn lib.Helper()',
      '}',
      '',
    ].join('\n'),
  };

  const isolated = makeTempProject(files);
  t.after(() => rmSync(isolated, { recursive: true, force: true }));
  const rejected = goCommand(path.join(isolated, 'mod-b'), 'build', './...');
  assert.equal(rejected.status, 1, rejected.stderr);
  const missingImport = rejected.stderr.split(/[\s;"']+/u).includes('example.com/moda/lib');
  assert.ok(missingImport, rejected.stderr);
  const isolatedReport = runGoOracle(isolated);
  assert.ok(
    isolatedReport.diagnostics.some((d) => d.message.includes('example.com/moda/lib')),
    'Expected missing import diagnostic without go.work',
  );
  assert.equal(isolatedReport.sites.length, 0);

  const workspaceDir = makeTempProject({
    ...files,
    'go.work': 'go 1.21\n\nuse (\n\t./mod-a\n\t./mod-b\n)\n',
  });
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  const built = goCommand(workspaceDir, 'build', './mod-a/...', './mod-b/...');
  assert.equal(built.status, 0, built.stderr);
  const wsReport = runGoOracle(workspaceDir);
  assert.deepEqual(wsReport.diagnostics, []);
  assert.equal(wsReport.sites.length, 1);
  assert.equal(wsReport.sites[0].target, 'mod-a/lib/lib.go#3:0');
  assert.deepEqual(wsReport.imports, [
    { from: 'mod-b/main.go', to: 'mod-a/lib/lib.go', start: '3:7', end: '3:29' },
  ]);
});

test('refuses partial reports when an active source disappears after discovery', () => {
  const result = goCommand(
    path.join(GO_DIR, 'oracle'),
    'test',
    '-count=1',
    '-run',
    '^TestRemovedSourceAbortsReport$',
    '.',
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

for (const filename of ['a.go', 'z.go', 'bad_test.go']) {
  test(`compares a malformed package clause in ${filename} without losing valid siblings`, (t) => {
    const dir = makeTempProject({
      'go.mod': 'module example.org/clause\ngo 1.21\n',
      'valid.go': 'package valid\nfunc Ground() {}\nfunc Caller() { Ground() }\n',
      [filename]: 'func Broken() {}\n',
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const command = filename.endsWith('_test.go') ? 'test' : 'build';
    const rejected = goCommand(dir, command, '.');
    const message = "expected 'package', found 'func'";
    assert.equal(rejected.status, 1);
    assert.ok((rejected.stdout + rejected.stderr).includes(`${filename}:1:1: ${message}`));
    assert.equal(goCommand(dir, 'build', 'valid.go').status, 0);

    const report = runGoOracle(dir);
    assert.deepEqual(report.diagnostics, [
      { file: filename, line: 1, column: 0, code: 'parse', message, category: 'error' },
    ]);
    assert.deepEqual(
      report.sites.map((site) => site.target),
      ['valid.go#2:0'],
    );
  });
}

test('requires a root importer to be listed in go.work', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.org/root\ngo 1.21\n',
    'go.work': 'go 1.21\nuse ./dep\n',
    'root.go': 'package root\nimport "example.org/dep"\nfunc call() { dep.F() }\n',
    'dep/go.mod': 'module example.org/dep\ngo 1.21\n',
    'dep/f.go': 'package dep\nfunc F() {}\n',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const command of ['build', 'list']) {
    const rejected = goCommand(dir, command, '.');
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.match(rejected.stderr, /not one of the workspace modules|not listed in go.work/);
  }
  const rejected = runGoOracle(dir);
  assert.ok(rejected.diagnostics.length);
  assert.deepEqual(rejected.imports, []);
  assert.deepEqual(rejected.sites, []);
  assert.deepEqual(rejected.edges, []);

  writeSources(dir, { 'go.work': 'go 1.21\nuse (\n .\n ./dep\n)\n' });
  assert.equal(goCommand(dir, 'build', '.').status, 0);
  assert.equal(goCommand(dir, 'list', '.').stdout.trim(), 'example.org/root');
  const accepted = runGoOracle(dir);
  assert.deepEqual(accepted.diagnostics, []);
  assert.equal(accepted.sites[0]?.target, 'dep/f.go#2:0');
});

test('declines guessed default import names when an external package is unavailable', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.org/test\ngo 1.21\n',
    'a/a.go': 'package a\nimport "example.org/leaf"\ntype I interface{ Run(leaf.X) }\n',
    'b/b.go': 'package b\nimport "example.org/leaf"\ntype B struct{}\nfunc (B) Run(leaf.X) {}\n',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(runGoOracle(dir).heritage, []);
  writeSources(dir, {
    'go.mod':
      'module example.org/test\ngo 1.21\nrequire example.org/leaf v0.0.0\nreplace example.org/leaf => ./dep\n',
    'dep/go.mod': 'module example.org/leaf\ngo 1.21\n',
    'dep/dep.go': 'package declared\ntype X struct{}\n',
  });
  const wrongName = goCommand(dir, 'build', './...');
  assert.equal(wrongName.status, 1, wrongName.stderr);
  assert.match(wrongName.stderr, /undefined: leaf/);
  assert.deepEqual(runGoOracle(dir).heritage, []);
});

test('shares the identity of standard types with locally replaced dependencies', (t) => {
  const dir = makeTempProject({
    'go.mod':
      'module example.org/root\ngo 1.21\nrequire example.org/dep v0.0.0\nreplace example.org/dep => ./dep\n',
    'root.go':
      'package root\nimport ("time"; "example.org/dep")\nfunc Use() time.Time { return dep.Read() }\n',
    'dep/go.mod': 'module example.org/dep\ngo 1.21\n',
    'dep/dep.go': 'package dep\nimport "time"\nfunc Read() time.Time { return time.Time{} }\n',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const built = goCommand(dir, 'build', '.');
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(runGoOracle(dir).diagnostics, []);
  writeSources(dir, { 'go.work': 'go 1.21\nuse (\n .\n ./dep\n)\n' });
  assert.equal(goCommand(dir, 'build', '.').status, 0);
  assert.deepEqual(runGoOracle(dir).diagnostics, []);
});

test('loads a GOPATH dependency outside a module-free fixture', (t) => {
  const root = makeTempProject({
    'src/example.org/client/main.go':
      'package client\nimport "example.org/lib"\nfunc Accept(v lib.Value) {}\n',
    'src/example.org/lib/lib.go': 'package lib\ntype Value int\n',
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const report = JSON.parse(
    execFileSync(ensureGoOracleBinary(), [path.join(root, 'src/example.org/client')], {
      env: { ...process.env, GOPATH: root, GO111MODULE: 'on' },
      encoding: 'utf8',
    }),
  );
  assert.deepEqual(report.diagnostics, []);
  assert.ok(report.declarations.some((d) => d.file === 'main.go' && d.name === 'Accept'));
});

test('honors the module language version when deciding range over a function', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.org/rangeiter\ngo 1.22\n',
    'iter.go':
      'package iter\nfunc seq(yield func(int) bool) { yield(7) }\nfunc run(){ for range seq {} }\n',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(goCommand(dir, 'build', '.').status, 1);
  assert.match(runGoOracle(dir).diagnostics[0]?.message, /range.*go1.23/);
  writeSources(dir, { 'go.mod': 'module example.org/rangeiter\ngo 1.23\n' });
  assert.equal(goCommand(dir, 'build', '.').status, 0);
  assert.deepEqual(runGoOracle(dir).diagnostics, []);
});

test('discards compiler recovery selectors without suppressing a valid sibling call', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.org/recovery\ngo 1.21\n',
    'lib/lib.go':
      'package lib\ntype T struct{}\nfunc private() T {return T{}}\nfunc (T) Pub() {}\nfunc Maker() T {return T{}}\n',
    'calls.go':
      'package calls\nimport "example.org/recovery/lib"\nfunc Run() { lib.private().Pub(); lib.Maker().Pub() }\n',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const built = goCommand(dir, 'build', '.');
  assert.equal(built.status, 1, built.stderr);
  assert.match(built.stderr, /private/);
  const report = runGoOracle(dir);
  const sites = report.sites.filter((s) => s.file === 'calls.go');
  assert.deepEqual(
    sites.map((s) => [s.start, s.end, s.target]),
    [
      ['3:34', '3:45', 'lib/lib.go#5:0'],
      ['3:34', '3:51', 'lib/lib.go#4:0'],
    ],
  );
});

test('handles internal *_test.go and external _test packages via Origin and cross-parse lookup', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.com/calc\n\ngo 1.21\n',
    'pkg/calc.go': [
      'package pkg',
      '',
      'func Exported(n int) int { return helper(n) }',
      'func helper(n int) int { return n + 1 }',
      '',
    ].join('\n'),
    'pkg/calc_internal_test.go': [
      'package pkg',
      '',
      'func InternalTest() int { return helper(1) }',
      '',
    ].join('\n'),
    'pkg/calc_external_test.go': [
      'package pkg_test',
      '',
      'import "example.com/calc/pkg"',
      '',
      'func ExternalTest() int { return pkg.Exported(2) }',
      '',
    ].join('\n'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const report = runGoOracle(dir, { includeTests: true });
  assert.deepEqual(report.diagnostics, []);
  const targetsBySite = new Map(report.sites.map((s) => [`${s.file}:${s.start}`, s.target]));
  assert.equal(targetsBySite.get('pkg/calc.go:3:34'), 'pkg/calc.go#4:0');
  assert.equal(targetsBySite.get('pkg/calc_internal_test.go:3:33'), 'pkg/calc.go#4:0');
  assert.equal(targetsBySite.get('pkg/calc_external_test.go:5:33'), 'pkg/calc.go#3:0');

  const noTestReport = runGoOracle(dir, { includeTests: false });
  assert.equal(
    noTestReport.declarations.some((d) => d.isTest),
    false,
  );
});

function implementationPairs(report) {
  return new Set(
    report.heritage.filter((h) => h.kind === 'IMPLEMENTS').map((h) => `${h.from}->${h.to}`),
  );
}

test('prevents invalid-type conflation across distinct unresolved external packages', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.com/ext\n\ngo 1.21\n',
    'a/a.go': [
      'package a',
      'import cfg "example.com/vendor-a/cfg"',
      'type Iface interface { Configure(c cfg.Opts) error }',
      '',
    ].join('\n'),
    'b/b.go': [
      'package b',
      'import cfg "example.com/vendor-b/cfg"',
      'type ImplB struct{}',
      'func (x *ImplB) Configure(c cfg.Opts) error { return nil }',
      '',
    ].join('\n'),
    'c/c.go': [
      'package c',
      'import cfg "example.com/vendor-a/cfg"',
      'type ImplA struct{}',
      'func (x *ImplA) Configure(c cfg.Opts) error { return nil }',
      '',
    ].join('\n'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pairs = implementationPairs(runGoOracle(dir));
  assert.equal(pairs.has('b/b.go#3:5->a/a.go#3:5'), false);
  assert.equal(pairs.has('c/c.go#3:5->a/a.go#3:5'), true);
});

function sortedImplementationPairKeys(pairs) {
  const keys = pairs.map((pair) => pair.join('.'));
  keys.sort(compareCodeUnits);
  return keys;
}

function goInterfaceAssignments(pairs) {
  return pairs.map(([owner, name]) => `var _ ${name} = ${owner}{}\n`).join('');
}

test('preserves imported type identity when a method signature is only partly known', (t) => {
  const module = 'example.org/identity';
  const missing = 'example.org/unavailable';
  const signatures = {
    Direct: 'shared.T, api.Missing',
    Slice: '[]shared.T, api.Missing',
    Nested: 'api.Box[shared.T]',
  };
  const header = (pkg) => `package checks\nimport ("${module}/${pkg}"; api "${missing}")\n`;
  const implementation = (name, pkg) =>
    header(pkg) +
    `type ${name} struct{}\n` +
    Object.entries(signatures)
      .map(([method, params]) => `func (${name}) ${method}(${params}) {}\n`)
      .join('');
  const dir = makeTempProject({
    'go.mod': `module ${module}\ngo 1.21\n`,
    'a/t.go': 'package shared\ntype T struct{}\n',
    'b/t.go': 'package shared\ntype T struct{}\n',
    'bridge/t.go': `package shared\nimport a "${module}/a"\ntype T = a.T\n`,
    'checks/spec.go':
      header('a') +
      Object.entries(signatures)
        .map(([name, params]) => `type ${name} interface{ ${name}(${params}) }\n`)
        .join(''),
    'checks/same.go': implementation('Same', 'a'),
    'checks/distinct.go': implementation('Distinct', 'b'),
    'checks/alias.go': implementation('Alias', 'bridge'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const report = runGoOracle(dir);
  assert.ok(report.diagnostics.some((d) => d.code === 'go-list' && d.message.includes(missing)));
  const declarations = new Map(report.declarations.map((d) => [d.id, d]));
  const methods = Object.keys(signatures);
  const accepted = ['Alias', 'Same'].flatMap((owner) => methods.map((name) => [owner, name]));
  const expected = sortedImplementationPairKeys(accepted);
  const edges = report.heritage.filter((e) => e.kind === 'IMPLEMENTS');
  assert.deepEqual(
    sortedImplementationPairKeys(
      edges.map((e) => [declarations.get(e.from).name, declarations.get(e.to).name]),
    ),
    expected,
  );
  const methodPairs = report.methodImpls.map((e) => {
    const from = declarations.get(e.from);
    const to = declarations.get(e.to);
    assert.equal(from.ownerId, e.structId);
    assert.equal(to.ownerId, e.interfaceId);
    assert.equal(from.name, to.name);
    return [from.ownerName, to.ownerName];
  });
  assert.deepEqual(sortedImplementationPairKeys(methodPairs), expected);

  writeSources(dir, {
    'go.mod': `module ${module}\ngo 1.21\nrequire ${missing} v0.0.0\nreplace ${missing} => ./dep\n`,
    'dep/go.mod': `module ${missing}\ngo 1.21\n`,
    'dep/api.go': 'package api\ntype Missing struct{}\ntype Box[T any] struct{ V T }\n',
    'checks/proof.go': 'package checks\n' + goInterfaceAssignments(accepted),
  });
  const positive = goCommand(dir, 'build', './checks');
  assert.equal(positive.status, 0, positive.stderr);
  writeSources(dir, {
    'checks/reject.go':
      'package checks\n' + goInterfaceAssignments(methods.map((name) => ['Distinct', name])),
  });
  const negative = goCommand(dir, 'build', './checks');
  assert.equal(negative.status, 1, negative.stderr);
  for (const name of methods) {
    assert.ok(negative.stderr.includes(`wrong type for method ${name}`), negative.stderr);
  }
});

test('recovers instantiated method signatures when external types are unavailable', (t) => {
  const dependency = 'example.org/api';
  const module = 'example.org/substitution';
  const header = `package checks\nimport api "${dependency}"\n`;
  const signature = (param, box, token = 'Token') =>
    `Use(${param}, struct{ Key ${param}; Tag api.${token} }, ...${param}) api.Box[[]${box}]`;
  const method = (receiver, sig) => `func (${receiver}) ${sig} { panic(0) }\n`;
  const dir = makeTempProject({
    'go.mod': `module ${module}\ngo 1.21\n`,
    'checks.go':
      header +
      `type Item int\ntype Sink[T any] interface { ${signature('T', 'T')} }\nvar _ Sink[Item]\n` +
      'type Plain struct{}\n' +
      method('Plain', signature('Item', 'Item')) +
      'type Reader[R any] struct{}\n' +
      method('*Reader[S]', signature('S', 'S')) +
      'type Promoted struct{ *Reader[Item] }\n' +
      'type WrongBox struct{}\n' +
      method('WrongBox', signature('Item', 'int')) +
      'type WrongTag struct{}\n' +
      method('WrongTag', signature('Item', 'Item', 'Other')),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const report = runGoOracle(dir);
  assert.ok(report.diagnostics.some((d) => d.code === 'go-list' && d.message.includes(dependency)));
  const declarations = new Map(report.declarations.map((d) => [d.id, d]));
  const edges = report.heritage.filter((e) => e.kind === 'IMPLEMENTS');
  assert.deepEqual(
    sortedImplementationPairKeys(
      edges.map((e) => [declarations.get(e.from).name, declarations.get(e.to).name]),
    ),
    ['Plain.Sink', 'Promoted.Sink'],
  );
  const methodPairs = report.methodImpls.map((e) => {
    const from = declarations.get(e.from);
    const to = declarations.get(e.to);
    assert.equal(to.ownerId, e.interfaceId);
    assert.equal(from.name, 'Use');
    assert.equal(to.name, 'Use');
    return [declarations.get(e.structId).name, from.ownerName, to.ownerName];
  });
  assert.deepEqual(sortedImplementationPairKeys(methodPairs), [
    'Plain.Plain.Sink',
    'Promoted.Reader.Sink',
  ]);

  writeSources(dir, {
    'go.mod': `module ${module}\ngo 1.21\nrequire ${dependency} v0.0.0\nreplace ${dependency} => ./dep\n`,
    'dep/go.mod': `module ${dependency}\ngo 1.21\n`,
    'dep/api.go':
      'package api\ntype Token struct{}\ntype Other struct{}\ntype Box[T any] struct{}\n',
    'proof.go': 'package checks\nvar _ Sink[Item] = Plain{}\nvar _ Sink[Item] = Promoted{}\n',
  });
  const accepted = goCommand(dir, 'build', '.');
  assert.equal(accepted.status, 0, accepted.stderr);
  writeSources(dir, {
    'reject.go': 'package checks\nvar _ Sink[Item] = WrongBox{}\nvar _ Sink[Item] = WrongTag{}\n',
  });
  const rejected = goCommand(dir, 'build', '.');
  assert.equal(rejected.status, 1, rejected.stderr);
  for (const owner of ['WrongBox', 'WrongTag']) {
    assert.match(
      rejected.stderr,
      new RegExp(`cannot use ${owner}\\{\\}.*wrong type for method Use`),
    );
  }
});

test('distinguishes array lengths and nested anonymous structs/interfaces with invalid external types', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.com/extnested\n\ngo 1.21\n',
    'a/a.go': [
      'package a',
      'import cfg "example.com/vendor-a/cfg"',
      'type ArrIface interface { Apply(xs [2]cfg.Opts) error }',
      'type StructIface interface { Configure(c struct{ Opts cfg.Opts }) error }',
      'type IfaceIface interface { Wrap(w interface{ Run(cfg.Opts) }) error }',
      '',
    ].join('\n'),
    'b/b.go': [
      'package b',
      'import cfg "example.com/vendor-a/cfg"',
      'type SameArr struct{}',
      'func (x *SameArr) Apply(xs [2]cfg.Opts) error { return nil }',
      'type DiffArr struct{}',
      'func (x *DiffArr) Apply(xs [3]cfg.Opts) error { return nil }',
      'type SameStruct struct{}',
      'func (*SameStruct) Configure(v struct{ Opts cfg.Opts }) error { return nil }',
      'type SameIface struct{}',
      'func (*SameIface) Wrap(v interface{ Run(arg cfg.Opts) }) error { return nil }',
      '',
    ].join('\n'),
    'c/c.go': [
      'package c',
      'import cfg "example.com/vendor-b/cfg"',
      'type OtherStruct struct{}',
      'func (x *OtherStruct) Configure(c struct{ Opts cfg.Opts }) error { return nil }',
      'type OtherIface struct{}',
      'func (x *OtherIface) Wrap(w interface{ Run(cfg.Opts) }) error { return nil }',
      '',
    ].join('\n'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pairs = implementationPairs(runGoOracle(dir));
  assert.equal(pairs.has('b/b.go#3:5->a/a.go#3:5'), true);
  assert.equal(pairs.has('b/b.go#5:5->a/a.go#3:5'), false);
  assert.equal(pairs.has('c/c.go#3:5->a/a.go#4:5'), false);
  assert.equal(pairs.has('c/c.go#5:5->a/a.go#5:5'), false);
  assert.ok(pairs.has('b/b.go#7:5->a/a.go#4:5'));
  assert.ok(pairs.has('b/b.go#9:5->a/a.go#5:5'));

  // Supply the two offline dependencies only after testing recovery. The same
  // programs are now fully typed, so go build can adjudicate the assignments.
  const requires = ['a', 'b'].map(
    (v) =>
      `require example.com/vendor-${v}/cfg v0.0.0\nreplace example.com/vendor-${v}/cfg => ./deps/${v}\n`,
  );
  writeSources(dir, {
    'go.mod': ['module example.com/extnested\ngo 1.21\n', ...requires].join('\n'),
    'deps/a/go.mod': 'module example.com/vendor-a/cfg\ngo 1.21\n',
    'deps/a/config.go': 'package cfg\ntype Opts struct{}\n',
    'deps/b/go.mod': 'module example.com/vendor-b/cfg\ngo 1.21\n',
    'deps/b/config.go': 'package cfg\ntype Opts struct{}\n',
    'proof/match.go':
      'package proof\nimport ("example.com/extnested/a"; "example.com/extnested/b")\nvar _ a.StructIface = (*b.SameStruct)(nil)\nvar _ a.IfaceIface = (*b.SameIface)(nil)\n',
  });
  const matching = goCommand(dir, 'build', './...');
  assert.equal(matching.status, 0, matching.stderr);
  writeSources(dir, {
    'proof/reject.go':
      'package proof\nimport ("example.com/extnested/a"; "example.com/extnested/c")\nvar _ a.StructIface = (*c.OtherStruct)(nil)\nvar _ a.IfaceIface = (*c.OtherIface)(nil)\n',
  });
  const rejected = goCommand(dir, 'build', './...');
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /wrong type for method Configure/);
  assert.match(rejected.stderr, /wrong type for method Wrap/);
});

test('preserves package identity of anonymous members inside unavailable generic types', (t) => {
  // With the external Box missing, go/types can discard the entire type argument.
  const cases = [
    { name: 'Field', arg: 'struct{Public, private int}' },
    // Go 1.23 reports two distinct package paths for _ in the build proof below.
    { name: 'Blank', arg: 'struct{_ int}', shared: false },
    { name: 'Embedded', arg: 'struct{*int}' },
    { name: 'Method', arg: 'interface{seal()}' },
    { name: 'Public', arg: 'struct{Public int}', shared: true },
    { name: 'PublicMethod', arg: 'interface{Read()}', shared: true },
    { name: 'PublicEmbed', arg: 'struct{*api.Cell[int,string]}', shared: true },
  ];
  const module = 'example.org/members';
  const dependency = 'example.org/api';
  // A package import path distinguishes private names even when package clauses agree.
  const header = `package model\nimport api "${dependency}"\n`;
  const implementation = (owner) =>
    header +
    `type ${owner} struct{}\n` +
    cases.map(({ name, arg }) => `func (${owner}) Use${name}(api.Box[${arg}]) {}\n`).join('');
  const dir = makeTempProject({
    'go.mod': `module ${module}\ngo 1.21\n`,
    'a/spec.go':
      header +
      cases
        .map(({ name, arg }) => `type ${name} interface{ Use${name}(api.Box[${arg}]) }\n`)
        .join(''),
    'a/impl.go': implementation('Local'),
    'b/impl.go': implementation('Foreign'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const report = runGoOracle(dir);
  assert.ok(report.diagnostics.some((d) => d.code === 'go-list' && d.message.includes(dependency)));
  const declarations = new Map(report.declarations.map((d) => [d.id, d]));
  for (const { name, shared } of cases) {
    const expected = shared ? ['Foreign', 'Local'] : ['Local'];
    const edges = report.heritage.filter(
      (e) => e.kind === 'IMPLEMENTS' && declarations.get(e.to).name === name,
    );
    const implementors = edges.map((e) => declarations.get(e.from).name);
    implementors.sort(compareCodeUnits);
    assert.deepEqual(implementors, expected, name);
    const methods = report.methodImpls.filter((e) => declarations.get(e.interfaceId).name === name);
    const methodOwners = methods.map((e) => {
      const from = declarations.get(e.from);
      const to = declarations.get(e.to);
      assert.equal(from.ownerId, e.structId);
      assert.equal(to.ownerId, e.interfaceId);
      assert.equal(from.name, `Use${name}`);
      assert.equal(to.name, from.name);
      return from.ownerName;
    });
    methodOwners.sort(compareCodeUnits);
    assert.deepEqual(methodOwners, expected, name);
  }

  writeSources(dir, {
    'go.mod': `module ${module}\ngo 1.21\nrequire ${dependency} v0.0.0\nreplace ${dependency} => ./dep\n`,
    'dep/go.mod': `module ${dependency}\ngo 1.21\n`,
    'dep/api.go': 'package api\ntype Box[T any] struct{ V T }\ntype Cell[A,B any] struct{}\n',
    'proof/accept.go':
      `package proof\nimport (a "${module}/a"; b "${module}/b")\n` +
      cases.map(({ name }) => `var _ a.${name} = a.Local{}\n`).join('') +
      cases
        .filter((c) => c.shared)
        .map(({ name }) => `var _ a.${name} = b.Foreign{}\n`)
        .join(''),
  });
  const accepted = goCommand(dir, 'build', './proof');
  assert.equal(accepted.status, 0, accepted.stderr);
  const privateCases = cases.filter((c) => !c.shared);
  writeSources(dir, {
    'proof/reject.go':
      `package proof\nimport (a "${module}/a"; b "${module}/b")\n` +
      privateCases.map(({ name }) => `var _ a.${name} = b.Foreign{}\n`).join(''),
  });
  const rejected = goCommand(dir, 'build', './proof');
  assert.equal(rejected.status, 1, rejected.stderr);
  for (const { name } of privateCases) {
    assert.ok(rejected.stderr.includes(`wrong type for method Use${name}`), rejected.stderr);
  }
});

test('canonicalizes single- and multi-arg generic external types without cross-package conflation', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.com/extgen\n\ngo 1.21\n',
    'a/a.go': [
      'package a',
      'import api "example.com/vendor-a/api"',
      'type BoxIface interface { Load(b api.Box[int]) api.Pair[string, api.Opts] }',
      '',
    ].join('\n'),
    'b/b.go': [
      'package b',
      'import api "example.com/vendor-a/api"',
      'type SamePkg struct{}',
      'func (x *SamePkg) Load(b api.Box[int]) api.Pair[string, api.Opts] { return nil }',
      'type DiffTypeArg struct{}',
      'func (x *DiffTypeArg) Load(b api.Box[string]) api.Pair[string, api.Opts] { return nil }',
      '',
    ].join('\n'),
    'c/c.go': [
      'package c',
      'import api "example.com/vendor-b/api"',
      'type OtherPkg struct{}',
      'func (x *OtherPkg) Load(b api.Box[int]) api.Pair[string, api.Opts] { return nil }',
      '',
    ].join('\n'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pairs = implementationPairs(runGoOracle(dir));
  assert.equal(pairs.has('b/b.go#3:5->a/a.go#3:5'), true);
  assert.equal(pairs.has('b/b.go#5:5->a/a.go#3:5'), false);
  assert.equal(pairs.has('c/c.go#3:5->a/a.go#3:5'), false);
});

test('maps generic calls/methods via Origin and records write vs read field accesses', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.com/gen\n\ngo 1.21\n',
    'main.go': [
      'package main',
      '',
      'type Box[T any] struct { Value int }',
      '',
      'func (b *Box[T]) Inc() int {',
      '\tb.Value++',
      '\treturn b.Value',
      '}',
      '',
      'func Id[T any](v T) T { return v }',
      '',
      'func main() {',
      '\tbox := &Box[string]{Value: 1}',
      '\t_ = Id[int](box.Inc())',
      '}',
      '',
    ].join('\n'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const report = runGoOracle(dir);
  assert.deepEqual(report.diagnostics, []);
  const callTargets = new Set(report.sites.map((s) => `${s.file}:${s.start}->${s.target}`));
  assert.ok(callTargets.has('main.go:13:9->main.go#3:5'));
  assert.ok(callTargets.has('main.go:14:5->main.go#10:0'));
  assert.ok(callTargets.has('main.go:14:13->main.go#5:0'));

  const writes = report.accesses.filter((a) => a.accessKind === 'write');
  const reads = report.accesses.filter((a) => a.accessKind === 'read');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].fieldName, 'Value');
  assert.equal(reads.length, 1);
  assert.equal(reads[0].fieldName, 'Value');
});

test('negative control detects swapped call targets via compareReports', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.com/neg\n\ngo 1.21\n',
    'main.go': [
      'package main',
      '',
      'func first() {}',
      'func second() {}',
      '',
      'func caller() {',
      '\tfirst()',
      '}',
      '',
    ].join('\n'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const expected = goCallReport(runGoOracle(dir));
  const mutated = {
    producer: 'Mutated analyzer',
    sites: expected.sites.map((s) => ({ ...s, target: 'main.go#4:0' })),
    edges: expected.edges.map((e) => ({ ...e, to: 'main.go#4:0' })),
  };
  assert.throws(() => compareReports(expected, mutated), /mismatch|Missing|Unexpected/i);
});

const resolutionFixtures = path.resolve(GO_DIR, '../../../test/fixtures/lang-resolution');

function assertMismatch(oracle, actual, mutate, fragments) {
  const copy = structuredClone(actual);
  mutate(copy);
  assert.throws(
    () => compareGoSnapshot(oracle, copy),
    (error) => {
      for (const fragment of fragments) assert.ok(error.message.includes(fragment), error.message);
      return true;
    },
  );
}

test('detects changed or missing direct calls and compiler declarations in a migrated project', async () => {
  const dir = path.join(resolutionFixtures, 'go-grouped-type-decl');
  const oracle = runGoOracle(dir);
  const actual = await readGoSnapshot(dir);
  compareGoSnapshot(oracle, actual);
  const [site] = oracle.sites;
  const source = `${site.file}:${site.start}..${site.end}`;
  const different = oracle.declarations.find((d) => d.kind === 'Method' && d.id !== site.target);
  const matches = (s) => s.file === site.file && s.start === site.start && s.end === site.end;
  assertMismatch(
    oracle,
    actual,
    (copy) => {
      copy.callReport.sites.find(matches).target = different.id;
    },
    [source, site.target, different.id, 'Missing', 'Unexpected'],
  );
  assertMismatch(
    oracle,
    actual,
    (copy) => {
      copy.callReport.sites = copy.callReport.sites.filter((s) => !matches(s));
      copy.callReport.edges = copy.callReport.edges.filter(
        (e) => e.from !== site.caller || e.to !== site.target,
      );
    },
    [source, `edge ${site.caller} -> ${site.target}`, 'Missing'],
  );
  assertMismatch(
    oracle,
    actual,
    (copy) => {
      const declaration = copy.declarations.get(site.target);
      declaration.isExported = !declaration.isExported;
    },
    ['Declarations mismatch', site.target, 'exported=true', 'exported=false'],
  );
});

test('detects missing file imports and structural and method implementations in a migrated project', async () => {
  const dir = path.join(resolutionFixtures, 'go-grouped-type-decl');
  const oracle = runGoOracle(dir);
  const actual = await readGoSnapshot(dir);
  compareGoSnapshot(oracle, actual);
  const [fileImport] = oracle.imports;
  assertMismatch(
    oracle,
    actual,
    (copy) => {
      copy.imports = copy.imports.filter(
        (edge) => edge !== `${fileImport.from} -> ${fileImport.to}`,
      );
    },
    [
      'Imports mismatch',
      `${fileImport.from}:${fileImport.start}..${fileImport.end} -> ${fileImport.to}`,
    ],
  );
  const implementation = oracle.heritage.find((edge) => edge.kind === 'IMPLEMENTS');
  const heritageKey = `IMPLEMENTS: ${implementation.from} -> ${implementation.to}`;
  assertMismatch(
    oracle,
    actual,
    (copy) => {
      copy.heritage = copy.heritage.filter((edge) => edge.key !== heritageKey);
    },
    ['Heritage mismatch', heritageKey],
  );
  const [method] = oracle.methodImpls;
  const methodKey = `${method.from} -> ${method.to}`;
  assertMismatch(
    oracle,
    actual,
    (copy) => {
      copy.methodImpls = copy.methodImpls.filter((edge) => edge !== methodKey);
    },
    ['METHOD_IMPLEMENTS mismatch', methodKey],
  );
});

test('fails on extra direct sites and published edges in a compiler-rejected file', async () => {
  const dir = path.join(resolutionFixtures, 'go-qualified-declared-types');
  const oracle = runGoOracle(dir);
  const actual = await readGoSnapshot(dir);
  compareGoSnapshot(oracle, actual);
  const file = 'services/foreign.go';
  assert.ok(oracle.diagnostics.some((d) => d.file === file));
  const caller = oracle.declarations.find((d) => d.file === file && d.name === 'SpinGadget');
  const wrong = oracle.declarations.find((d) => d.name === 'Spin' && d.kind === 'Method');
  const extra = { file, start: '16:8', end: '16:16', status: 'resolved', target: wrong.id };
  assertMismatch(
    oracle,
    actual,
    (copy) => {
      copy.callReport.sites.push(extra);
    },
    ['Unexpected', `${file}:16:8..16:16 resolved ${wrong.id}`],
  );
  assertMismatch(
    oracle,
    actual,
    (copy) => {
      copy.callReport.edges.push({ from: caller.id, to: wrong.id });
    },
    ['Unexpected', `edge ${caller.id} -> ${wrong.id}`],
  );
});

test('the compiled oracle stays private to one process', () => {
  const binary = ensureGoOracleBinary();
  assert.equal(ensureGoOracleBinary(), binary);
  if (process.platform !== 'win32') {
    assert.equal(statSync(path.dirname(binary)).mode & 0o077, 0);
  }
});

test('go-report.mjs CLI outputs compare.mjs-compatible JSON and cleans up its oracle', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.com/cli\n\ngo 1.21\n',
    'main.go': 'package main\nfunc a() {}\nfunc main() { a() }\n',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const temp = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-oracle-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  // A pre-existing entry at the legacy shared location must never be used.
  writeFileSync(path.join(temp, 'gitnexus-go-conformance'), 'unrelated');
  const raw = execFileSync(process.execPath, [GO_REPORT_MJS, dir], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
  });
  assert.deepEqual(readdirSync(temp), ['gitnexus-go-conformance']);
  const parsed = JSON.parse(raw);
  assert.ok(parsed.producer.startsWith('Go compiler'));
  assert.equal(parsed.sites.length, 1);
  assert.equal(parsed.edges.length, 1);
  compareReports(parsed, parsed);
});
