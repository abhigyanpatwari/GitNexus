import path from 'node:path';
import { productFiles, runNode, runTestFiles } from '../test-runner.mjs';

const directory = import.meta.dirname;
const platform = process.argv.includes('--platform');
const platformChecks = [
  'product/rename.ts',
  'product/managed-rename.ts',
  'product/lombok-worker-cache.ts',
  'product/overload-impact-persistence.ts',
  'test/provider/parser-loader-abi.ts',
];

runTestFiles(productFiles(directory, platform ? platformChecks : undefined), {
  cwd: process.cwd(),
  nodeArgs: ['--experimental-test-module-mocks', '--import', 'tsx'],
  env: { ...process.env, GITNEXUS_E2E_CLI: 'dist' },
});
if (platform) {
  runNode([path.join(directory, 'check-resolution.mjs'), 'r5-non-ascii-identifiers'], {
    cwd: process.cwd(),
  });
}
