import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compareCodeUnits } from '../compare.mjs';

const directory = import.meta.dirname;
const platform = process.argv.includes('--platform');
const checks = platform
  ? ['product/import-paths.ts']
  : globSync(['product/*.ts', 'test/provider/*.ts'], { cwd: directory });
const files = checks.sort(compareCodeUnits).map((name) => path.join(directory, name));
assert.ok(files.length, 'No Python product conformance checks found');

function verifyStaticCoverage(receipts) {
  const manifest = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
  const expected = Object.entries(manifest).flatMap(([fixture, config]) =>
    (config.unexecuted ?? []).map((site) => `${fixture} ${site.file} ${site.start}..${site.end}`),
  );
  const checked = readdirSync(receipts).flatMap((file) =>
    JSON.parse(readFileSync(path.join(receipts, file), 'utf8')),
  );
  assert.deepEqual(
    checked.sort(compareCodeUnits),
    expected.sort(compareCodeUnits),
    'Every unreachable source range must pass its independent graph assertion',
  );
  console.log(`${checked.length} unreachable Python call sites checked against the graph`);
}

const receipts = platform ? '' : mkdtempSync(path.join(tmpdir(), 'gitnexus-python-static-sites-'));
try {
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--test',
      '--test-concurrency=1',
      '--test-reporter=' + new URL('../java/native-reporter.mjs', import.meta.url).href,
      ...files,
    ],
    {
      cwd: path.resolve(directory, '../../..'),
      stdio: 'inherit',
      env: {
        ...process.env,
        GITNEXUS_CONFORMANCE_TEST_FILES: JSON.stringify(files),
        GITNEXUS_PYTHON_PLATFORM_CHECK: platform ? '1' : '0',
        GITNEXUS_PYTHON_STATIC_RECEIPTS: receipts,
      },
    },
  );
  if (receipts) verifyStaticCoverage(receipts);
} finally {
  if (receipts) rmSync(receipts, { recursive: true, force: true });
}
