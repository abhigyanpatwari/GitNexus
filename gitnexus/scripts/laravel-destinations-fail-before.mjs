#!/usr/bin/env node
/**
 * Out-of-tree fail-before: merge-base checkout + copied ingress must fail the
 * persisted Laravel destinations analyze test solely due to the missing
 * Laravel queue/event graph edges (not syntax/runtime/setup/collection errors).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const gitBin = process.env.GIT_BIN ?? 'git';
const gitnexusRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = execFileSync(gitBin, ['rev-parse', '--show-toplevel'], {
  cwd: gitnexusRoot,
  encoding: 'utf8',
}).trim();

const base =
  process.argv[2] ||
  process.env.GITNEXUS_LARAVEL_FAIL_BEFORE_BASE ||
  execFileSync(gitBin, ['merge-base', 'HEAD', 'origin/main'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();

const EXPECTED_FAILING_TESTS = new Set([
  'Laravel queue destinations — persisted analyze materializes queue publish and handle consumer without vendor/',
]);

const RUNTIME_ERROR_RE =
  /\b(SyntaxError|TypeError|ReferenceError|RangeError|Cannot find module|ERR_[A-Z0-9_]+|timed out)\b/;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gnx-laravel-fail-before-'));
let status = 1;
let stdout = '';
let stderr = '';
let report = null;
let buildFailed = false;

try {
  const archive = execFileSync(
    gitBin,
    [
      'archive',
      base,
      'gitnexus',
      'gitnexus-shared',
      'gitnexus-claude-plugin/hooks/gitnexus-hook.js',
    ],
    {
      cwd: repoRoot,
      maxBuffer: 512 * 1024 * 1024,
    },
  );
  execFileSync('tar', ['-x', '-C', tmp], { input: archive });
  const baseGitnexus = path.join(tmp, 'gitnexus');
  const copies = [
    'test/integration/laravel-destinations-analyze.test.ts',
    'test/fixtures/laravel-queue-mini',
  ];
  for (const rel of copies) {
    fs.cpSync(path.join(gitnexusRoot, rel), path.join(baseGitnexus, rel), { recursive: true });
  }
  fs.symlinkSync(path.join(gitnexusRoot, 'node_modules'), path.join(baseGitnexus, 'node_modules'));

  const build = spawnSync(process.execPath, [path.join(baseGitnexus, 'scripts', 'build.js')], {
    cwd: baseGitnexus,
    encoding: 'utf8',
  });
  if ((build.status ?? 1) !== 0) {
    console.error('fail-before: failed to build base checkout dist');
    console.error(build.stdout);
    console.error(build.stderr);
    buildFailed = true;
  } else {
    const reportPath = path.join(tmp, 'vitest-report.json');
    const vitest = path.join(gitnexusRoot, 'node_modules', 'vitest', 'vitest.mjs');
    const runPath = path.isAbsolute(gitBin)
      ? `${path.dirname(gitBin)}${path.delimiter}${process.env.PATH ?? ''}`
      : process.env.PATH;

    const run = spawnSync(
      process.execPath,
      [
        vitest,
        'run',
        'test/integration/laravel-destinations-analyze.test.ts',
        '-t',
        'materializes queue publish',
        '--reporter=json',
        `--outputFile=${reportPath}`,
      ],
      {
        cwd: baseGitnexus,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: runPath,
          GITNEXUS_LBUG_EXTENSION_INSTALL: 'load-only',
        },
      },
    );
    status = run.status ?? 1;
    stdout = run.stdout ?? '';
    stderr = run.stderr ?? '';
    if (fs.existsSync(reportPath)) {
      report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (buildFailed) {
  process.exit(1);
}

if (status === 0) {
  console.error('fail-before: expected analyze test to fail on base without Laravel modules');
  process.exit(1);
}

if (!report || !Array.isArray(report.testResults) || report.testResults.length !== 1) {
  console.error('fail-before: missing or malformed Vitest JSON report');
  console.error(stdout.slice(-4000));
  console.error(stderr.slice(-4000));
  process.exit(1);
}

if ((report.numRuntimeErrorTestSuites ?? 0) > 0) {
  console.error('fail-before: Vitest reported runtime/collection errors');
  console.error(JSON.stringify(report.testResults, null, 2).slice(-4000));
  process.exit(1);
}

const suite = report.testResults[0];
const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
const failed = assertions.filter((a) => a.status === 'failed');
const passed = assertions.filter((a) => a.status === 'passed');

if (passed.length > 0 || failed.length === 0) {
  console.error(
    `fail-before: expected only missing-edge failures (passed=${passed.length}, failed=${failed.length})`,
  );
  if (suite.message) console.error(suite.message);
  process.exit(1);
}

const failedNames = new Set(failed.map((a) => a.fullName));
if (
  failedNames.size !== EXPECTED_FAILING_TESTS.size ||
  [...EXPECTED_FAILING_TESTS].some((name) => !failedNames.has(name))
) {
  console.error(
    `fail-before: failing test set mismatch. Expected=${JSON.stringify([...EXPECTED_FAILING_TESTS])}, got=${JSON.stringify([...failedNames])}`,
  );
  process.exit(1);
}

for (const failure of failed) {
  const messages = Array.isArray(failure.failureMessages) ? failure.failureMessages : [];
  const headerLine = (messages[0] ?? '').split('\n')[0] ?? '';
  const allMessages = messages.join('\n');
  if (RUNTIME_ERROR_RE.test(allMessages)) {
    console.error(
      `fail-before: runtime/syntax/timeout error in ${failure.fullName}: ${headerLine}`,
    );
    process.exit(1);
  }
  const isExpectedMissingEdgeAssertion =
    headerLine.startsWith(
      'AssertionError: missing laravel-queue:publish:App.Jobs.SendEmail edge:',
    ) &&
    !headerLine.includes('got undefined') &&
    headerLine.includes('expected [] to have a length of 1');
  if (!isExpectedMissingEdgeAssertion) {
    console.error(
      `fail-before: failure in ${failure.fullName} is not the expected missing-edge assertion: ${headerLine}`,
    );
    process.exit(1);
  }
}

console.log(
  `laravel-destinations fail-before: base ${base} failed strictly on expected missing Laravel destination edges`,
);
process.exit(0);
