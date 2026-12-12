import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync } from 'node:fs';
import path from 'node:path';
import { compareCodeUnits } from '../compare.mjs';

const directory = import.meta.dirname;
const checks = [
  ...globSync('product/*.ts', { cwd: directory }),
  ...globSync('test/provider/*.ts', { cwd: directory }),
].sort(compareCodeUnits);
const files = checks.map((name) => path.join(directory, name));
assert.ok(files.length, 'No Rust product conformance checks found');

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
    },
  },
);
