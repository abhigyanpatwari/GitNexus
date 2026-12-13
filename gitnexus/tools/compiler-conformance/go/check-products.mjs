import { execFileSync } from 'node:child_process';
import { globSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareCodeUnits } from '../compare.mjs';

const directory = fileURLToPath(new URL('.', import.meta.url));
const root = path.resolve(directory, '../../..');
const platformChecks = [
  'product/build-variant-owners.ts',
  'product/cross-file-struct-owner.ts',
  'product/incremental-method-owners.ts',
  'product/multi-name-worker-metadata.ts',
  'product/wrapped-gin-route-pipeline.ts',
];
const selected = process.argv.includes('--platform')
  ? platformChecks
  : globSync(['product/*.mjs', 'product/*.ts'], { cwd: directory });
if (selected.length === 0) throw new Error('No Go product checks found');
function runProducts(names, env) {
  const orderedNames = [...names];
  orderedNames.sort(compareCodeUnits);
  const files = orderedNames.map((file) => path.join(directory, file));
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
      cwd: root,
      stdio: 'inherit',
      env: { ...env, GITNEXUS_CONFORMANCE_TEST_FILES: JSON.stringify(files) },
    },
  );
}

const timingFile = 'product/pipeline-benchmark.ts';
if (
  selected.includes(timingFile) &&
  process.env.GITNEXUS_BENCH === '1' &&
  process.env.NODE_V8_COVERAGE
) {
  const correctness = { ...process.env };
  delete correctness.GITNEXUS_BENCH;
  runProducts(selected, correctness);
  const timing = { ...process.env };
  delete timing.NODE_V8_COVERAGE;
  runProducts([timingFile], timing);
} else {
  runProducts(selected, process.env);
}
