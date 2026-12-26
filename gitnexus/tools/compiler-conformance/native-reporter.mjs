import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { tap } from 'node:test/reporters';

function checkCompletedTest(data, location, plans, failures) {
  if ('skip' in data || 'todo' in data)
    failures.push({ file: data.file, message: 'Skipped or todo: ' + data.name });
  if (data.details?.type === 'suite' && !plans.delete(location))
    failures.push({ file: data.file, message: 'Empty suite: ' + data.name });
}

function receiptPath(file) {
  return path
    .relative(import.meta.dirname, file)
    .split(path.sep)
    .join('/');
}

// Node reports a successful file even if it contains no tests. Require a real
// test summary for every requested file and a nonempty plan for every suite.
export default async function* report(events) {
  const missing = new Set(JSON.parse(process.env.GITNEXUS_CONFORMANCE_TEST_FILES));
  const output = process.env.GITNEXUS_CONFORMANCE_RESULTS;
  const results = [];
  const plans = new Set();
  const failures = [];
  const failedTests = [];
  // A file's leaf events precede its summary. Some tests are registered
  // by helpers, so their event locations can point to a different file.
  const cases = [];
  function recordSummary({ file, counts, success }) {
    const source = path.resolve(file);
    if (counts.passed + counts.failed > 0) missing.delete(source);
    if (output)
      results.push({ test: receiptPath(source), success, counts, cases: cases.splice(0) });
  }
  function recordFailure(data) {
    // A worker can fail after its summary or exit before emitting one.
    // Keep the failure and never attribute its pending passes to the next file.
    failedTests.push({ file: data.file, message: 'Test failed: ' + data.name });
    if (data.details?.error?.exitCode !== undefined) cases.length = 0;
  }
  async function* checked() {
    for await (const event of events) {
      const { type, data } = event;
      const location = JSON.stringify([data.file, data.line, data.column]);
      if (type === 'test:plan' && data.count > 0) plans.add(location);
      if (type === 'test:pass' || type === 'test:fail')
        checkCompletedTest(data, location, plans, failures);
      if (output && type === 'test:fail') recordFailure(data);
      if (output && type === 'test:pass' && data.details?.type === 'test') cases.push(data.name);
      if (type === 'test:summary' && data.file) recordSummary(data);
      yield event;
    }
  }
  yield* tap(checked());
  for (const file of missing) failures.push({ file, message: 'No tests executed: ' + file });
  if (output) {
    // Node can omit a summary for an empty file. Preserve its failure
    // without inventing a test count or blaming a sibling in the batch.
    if (missing.size) {
      const reported = new Set(results.map(({ test }) => test));
      for (const file of missing) {
        const test = receiptPath(file);
        if (!reported.has(test)) results.push({ test, success: false });
      }
    }
    const diagnostics = failures.concat(failedTests);
    const failureFiles = diagnostics.map(({ file }) => (file ? receiptPath(file) : null));
    const batch = { results, failures: diagnostics.map(({ message }) => message), failureFiles };
    appendFileSync(output, JSON.stringify(batch) + '\n');
  }
  if (failures.length) throw new Error(failures.map(({ message }) => message).join('\n'));
}
