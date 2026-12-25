import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { productFiles, runTestFiles } from './test-runner.mjs';

test('discovers product and provider tests in order and preserves explicit platform lists', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gitnexus-products-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => productFiles(dir), /No product checks/);
  assert.throws(() => runTestFiles([]), /No conformance tests/);
  const files = ['product/check.ts', 'test/provider/parse.ts'];
  for (const file of [...files, 'test/support/helper.ts']) {
    const full = path.join(dir, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, '');
  }
  assert.deepEqual(
    productFiles(dir),
    files.map((file) => path.join(dir, file)),
  );
  const platform = Object.freeze(['test/provider/parse.ts', 'product/missing.ts']);
  assert.deepEqual(productFiles(dir, platform), [
    path.join(dir, 'product/missing.ts'),
    path.join(dir, 'test/provider/parse.ts'),
  ]);
});

test('native conformance fails on skipped cases, todos, and empty suites or files', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gitnexus-conformance-reporter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cases = path.join(dir, 'cases.mjs');
  const empty = path.join(dir, 'empty.mjs');
  const passing = path.join(dir, 'passing.mjs');
  const failing = path.join(dir, 'failing.mjs');
  const files = [cases, empty, passing, failing];
  writeFileSync(empty, '');
  const source = "import { it } from 'node:test'; it('ran', () => {});";
  writeFileSync(passing, source);
  writeFileSync(failing, source + ' process.exitCode = 1;');
  writeFileSync(
    cases,
    [
      "import { describe, it } from 'node:test';",
      "it('executed', () => {});",
      "it.skip('skipped case', () => {});",
      "it.todo('pending case');",
      "describe('empty suite', () => {});",
      "describe('populated suite', () => { it('child', () => {}); });",
    ].join('\n'),
  );
  const output = path.join(dir, 'receipts.jsonl');
  const env = {
    ...process.env,
    GITNEXUS_CONFORMANCE_TEST_FILES: JSON.stringify(files),
    GITNEXUS_CONFORMANCE_RESULTS: output,
  };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-concurrency=1',
      '--test-reporter=' + new URL('./native-reporter.mjs', import.meta.url).href,
      ...files,
    ],
    { env, encoding: 'utf8' },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  const { results, failures, failureFiles } = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(results.find(({ test }) => test.endsWith('/cases.mjs')).counts.skipped, 1);
  assert.equal(results.find(({ test }) => test.endsWith('/passing.mjs')).counts.passed, 1);
  const lateFailure = results.find(({ test }) => test.endsWith('/failing.mjs'));
  assert.equal(lateFailure.counts.passed, 1);
  assert.ok(failureFiles.includes(lateFailure.test));
  const missing = results.find(({ test }) => test.endsWith('/empty.mjs'));
  assert.ok(missing && (!missing.success || missing.counts?.tests === 0));
  assert.ok(failures.includes('No tests executed: ' + empty));
  assert.equal(failureFiles.length, failures.length);
  for (const [i, failure] of failures.entries()) {
    if (failureFiles[i] === lateFailure.test) {
      assert.match(failure, /^Test failed: /);
      continue;
    }
    const expected = failure === 'No tests executed: ' + empty ? empty : cases;
    assert.equal(
      failureFiles[i],
      path
        .relative(import.meta.dirname, expected)
        .split(path.sep)
        .join('/'),
    );
  }
  assert.doesNotMatch(result.stderr, /Empty suite: populated suite/);
  for (const failure of [
    'Skipped or todo: skipped case',
    'Skipped or todo: pending case',
    'Empty suite: empty suite',
    'No tests executed: ' + empty,
  ])
    assert.ok(result.stderr.includes(failure), result.stderr);
});
