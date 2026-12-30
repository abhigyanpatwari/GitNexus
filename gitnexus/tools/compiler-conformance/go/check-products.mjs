import { globSync } from 'node:fs';
import { productFiles, runTestFiles } from '../test-runner.mjs';

const directory = import.meta.dirname;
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

function runProducts(names, env) {
  runTestFiles(productFiles(directory, names), { env });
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
