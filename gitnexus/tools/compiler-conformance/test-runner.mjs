import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareCodeUnits } from './compare.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const reporter = new URL('./native-reporter.mjs', import.meta.url);

export function runNode(args, { cwd = root, env = process.env, timeout } = {}) {
  execFileSync(process.execPath, args, { cwd, env, stdio: 'inherit', timeout });
}

export function runFixtureOwnership(providerUrl, env = process.env) {
  const provider = path.basename(fileURLToPath(new URL('.', providerUrl)));
  runNode([path.join(import.meta.dirname, 'check-fixture-ownership.mjs'), provider], { env });
}

export function productFiles(
  directory,
  names = globSync(['product/*.ts', 'test/provider/*.ts'], { cwd: directory }),
) {
  assert.ok(names.length, 'No product checks found in ' + directory);
  return names.toSorted(compareCodeUnits).map((name) => path.join(directory, name));
}

export function runTestFiles(
  files,
  { cwd = root, env = process.env, nodeArgs = ['--import', 'tsx'], serial = true, timeout } = {},
) {
  assert.ok(files.length, 'No conformance tests selected');
  runNode(
    [
      ...nodeArgs,
      '--test',
      ...(serial ? ['--test-concurrency=1'] : []),
      '--test-reporter=' + reporter.href,
      ...files,
    ],
    {
      cwd,
      timeout,
      env: { ...env, GITNEXUS_CONFORMANCE_TEST_FILES: JSON.stringify(files) },
    },
  );
}
