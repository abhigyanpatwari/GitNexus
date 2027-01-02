import assert from 'node:assert/strict';
import { globSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compareCodeUnits } from './compare.mjs';
import { runFixtureOwnership, runTestFiles } from './test-runner.mjs';

export function runNativeTests(files, { parallel = false } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'gitnexus-resolution-'));
  const env = {
    ...process.env,
    GITNEXUS_HOME: home,
    GITNEXUS_EMBEDDING_RUNTIME_DIR: path.join(home, 'embedding-runtime'),
  };
  delete env.CODEX_HOME;
  delete env.GITNEXUS_STORAGE_PATH;
  delete env.GITNEXUS_STORAGE_ROOT;
  try {
    const nodeArgs = ['--import', 'tsx', '--experimental-test-module-mocks'];
    if (parallel) {
      const setup = new URL('./support/isolated-home.mjs', import.meta.url);
      nodeArgs.push('--import', setup.href, '--test-concurrency=2');
    }
    runTestFiles(files, { env, nodeArgs, serial: !parallel });
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Discover every resolution suite next to the provider's compiler checks. */
export function runResolutionChecks(providerUrl, options) {
  runFixtureOwnership(providerUrl);
  const directory = fileURLToPath(new URL('./test/resolution/', providerUrl));
  const names = globSync('*.test.ts', { cwd: directory }).sort(compareCodeUnits);
  assert.ok(names.length, 'Missing resolution suites in ' + directory);
  runNativeTests(
    names.map((name) => path.join(directory, name)),
    options,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv[2], '--platform');
  // Keep the native worker and storage regressions on Windows and macOS too.
  runNativeTests(
    [
      // Verify reuse of pubspec metadata across native parsing and resolution.
      'dart/test/resolution/dart.test.ts',
      'swift/test/resolution/swift-incremental-on-demand.test.ts',
      'javascript/test/resolution/class-expression-owners.test.ts',
      'javascript/test/resolution/function-local-identity.test.ts',
      'php/test/resolution/function-local-identity.test.ts',
      'typescript/test/resolution/class-expression-owners.test.ts',
      'typescript/test/resolution/dangling-owner-edges.test.ts',
      'typescript/test/resolution/function-local-identity.test.ts',
      'typescript/test/resolution/local-import-persistence.test.ts',
      'typescript/test/resolution/local-import-worker-parity.test.ts',
    ].map((name) => path.join(import.meta.dirname, name)),
  );
}
