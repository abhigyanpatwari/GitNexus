import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareReports } from '../compare.mjs';
import { goCallReport, runGoOracle } from './go-report.mjs';

const GO_DIR = path.dirname(fileURLToPath(import.meta.url));
const GO_REPORT_MJS = path.join(GO_DIR, 'go-report.mjs');

function makeTempProject(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-go-conformance-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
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
    'mod-a/lib/lib.go': 'package lib\n\nfunc Helper() int { return 7 }\n',
    'mod-b/go.mod': 'module example.com/modb\n\ngo 1.21\n',
    'mod-b/main.go': [
      'package main',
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
  const wsReport = runGoOracle(workspaceDir);
  assert.deepEqual(wsReport.diagnostics, []);
  assert.equal(wsReport.sites.length, 1);
  assert.equal(wsReport.sites[0].target, 'mod-a/lib/lib.go#3:0');
  assert.deepEqual(wsReport.imports, [{ from: 'mod-b/main.go', to: 'mod-a/lib/lib.go' }]);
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

test('prevents invalid-type conflation across distinct unresolved external packages', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.com/ext\n\ngo 1.21\n',
    'a/a.go': [
      'package a',
      'import "example.com/vendor-a/cfg"',
      'type Iface interface { Configure(c cfg.Opts) error }',
      '',
    ].join('\n'),
    'b/b.go': [
      'package b',
      'import "example.com/vendor-b/cfg"',
      'type ImplB struct{}',
      'func (x *ImplB) Configure(c cfg.Opts) error { return nil }',
      '',
    ].join('\n'),
    'c/c.go': [
      'package c',
      'import "example.com/vendor-a/cfg"',
      'type ImplA struct{}',
      'func (x *ImplA) Configure(c cfg.Opts) error { return nil }',
      '',
    ].join('\n'),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const report = runGoOracle(dir);
  const pairs = new Set(
    report.heritage.filter((h) => h.kind === 'IMPLEMENTS').map((h) => `${h.from}->${h.to}`),
  );
  assert.equal(pairs.has('b/b.go#3:5->a/a.go#3:5'), false);
  assert.equal(pairs.has('c/c.go#3:5->a/a.go#3:5'), true);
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
  const callTargets = report.sites.map((s) => `${s.file}:${s.start}->${s.target}`);
  assert.ok(callTargets.includes('main.go:13:9->main.go#3:5'));
  assert.ok(callTargets.includes('main.go:14:5->main.go#10:0'));
  assert.ok(callTargets.includes('main.go:14:13->main.go#5:0'));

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

test('go-report.mjs CLI outputs compare.mjs-compatible JSON on stdout', (t) => {
  const dir = makeTempProject({
    'go.mod': 'module example.com/cli\n\ngo 1.21\n',
    'main.go': 'package main\nfunc a() {}\nfunc main() { a() }\n',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const raw = execFileSync(process.execPath, [GO_REPORT_MJS, dir], { encoding: 'utf8' });
  const parsed = JSON.parse(raw);
  assert.ok(parsed.producer.startsWith('Go compiler'));
  assert.equal(parsed.sites.length, 1);
  assert.equal(parsed.edges.length, 1);
  compareReports(parsed, parsed);
});
