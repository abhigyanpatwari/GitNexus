import assert from 'node:assert/strict';
import { globSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ordered } from './support/ordered.mjs';
import { productFiles, runTestFiles } from '../test-runner.mjs';

const directory = import.meta.dirname;
const platform = process.argv.includes('--platform');
const checks = platform
  ? ['product/import-paths.ts']
  : globSync(['product/*.ts', 'test/provider/*.ts', 'test/support/*.ts'], { cwd: directory });
const files = productFiles(directory, checks);

function verifyStaticCoverage(receipts) {
  const manifest = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
  const expected = Object.entries(manifest).flatMap(([fixture, config]) =>
    (config.unexecuted ?? []).map((site) => `${fixture} ${site.file} ${site.start}..${site.end}`),
  );
  const checked = readdirSync(receipts).flatMap((file) =>
    JSON.parse(readFileSync(path.join(receipts, file), 'utf8')),
  );
  assert.deepEqual(
    ordered(checked),
    ordered(expected),
    'Every unreachable source range must pass its independent graph assertion',
  );
  console.log(`${checked.length} unreachable Python call sites checked against the graph`);
}

const receipts = platform ? '' : mkdtempSync(path.join(tmpdir(), 'gitnexus-python-static-sites-'));
try {
  runTestFiles(files, {
    nodeArgs: ['--import', 'tsx', '--experimental-test-module-mocks'],
    env: {
      ...process.env,
      GITNEXUS_PYTHON_PLATFORM_CHECK: platform ? '1' : '0',
      GITNEXUS_PYTHON_STATIC_RECEIPTS: receipts,
    },
  });
  if (receipts) verifyStaticCoverage(receipts);
} finally {
  if (receipts) rmSync(receipts, { recursive: true, force: true });
}
