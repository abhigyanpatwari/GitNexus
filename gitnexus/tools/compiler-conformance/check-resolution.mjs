import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compareCodeUnits } from './compare.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const reporter = new URL('./java/native-reporter.mjs', import.meta.url);

function runNativeTests(files) {
  assert.ok(files.length > 0, 'No resolution checks found');
  const home = mkdtempSync(path.join(tmpdir(), 'gitnexus-resolution-'));
  const env = {
    ...process.env,
    GITNEXUS_HOME: home,
    GITNEXUS_EMBEDDING_RUNTIME_DIR: path.join(home, 'embedding-runtime'),
    GITNEXUS_CONFORMANCE_TEST_FILES: JSON.stringify(files),
  };
  delete env.CODEX_HOME;
  delete env.GITNEXUS_STORAGE_PATH;
  delete env.GITNEXUS_STORAGE_ROOT;
  try {
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--experimental-test-module-mocks',
        '--test',
        '--test-concurrency=1',
        '--test-reporter=' + reporter.href,
        ...files,
      ],
      { cwd: root, stdio: 'inherit', env },
    );
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Discover every resolution suite next to the provider's compiler checks. */
export function runResolutionChecks(providerUrl) {
  const provider = path.basename(fileURLToPath(new URL('.', providerUrl)));
  execFileSync(
    process.execPath,
    [path.join(import.meta.dirname, 'check-fixture-ownership.mjs'), provider],
    {
      cwd: root,
      stdio: 'inherit',
    },
  );
  const directory = fileURLToPath(new URL('./test/resolution/', providerUrl));
  const names = globSync('*.test.ts', { cwd: directory }).sort(compareCodeUnits);
  assert.ok(names.length, 'Missing resolution suites in ' + directory);
  runNativeTests(names.map((name) => path.join(directory, name)));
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
