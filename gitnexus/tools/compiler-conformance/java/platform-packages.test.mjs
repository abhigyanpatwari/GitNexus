import { compilerPath } from '../toolchain.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { javaPlatformTypeInventory } from '../../../dist/core/ingestion/languages/java/platform-packages.js';

test('wildcard import lookup covers the public top-level types exported by JDK 21', () => {
  const java = compilerPath('java');
  const source = fileURLToPath(
    new URL('./org/gitnexus/conformance/PlatformTypes.java', import.meta.url),
  );
  const generated = execFileSync(java, [source], { encoding: 'utf8' });
  assert.deepEqual(javaPlatformTypeInventory.split('\n'), generated.trimEnd().split(/\r?\n/));
});
