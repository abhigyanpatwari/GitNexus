import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compilerDiagnostics } from './positions.mjs';

// Clang and swiftc emit a JSON tree even on an expected type error. An exit
// code of 1 is only valid with a recognized diagnostic in the selected file.
export function readCompilerTree(executable, args, { root, file, identify }) {
  const output = spawnSync(executable, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    // The tree of <variant> alone takes 38 MB.
    maxBuffer: 64 * 1024 * 1024,
  });
  if (output.error) throw output.error;
  const bytes = readFileSync(join(root, file));
  const diagnostics = compilerDiagnostics(output.stderr, file, bytes, identify);
  assert.equal(output.status, diagnostics.length ? 1 : 0, output.stderr);
  return { file, tree: JSON.parse(output.stdout), bytes, diagnostics };
}
