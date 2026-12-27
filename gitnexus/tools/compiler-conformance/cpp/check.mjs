import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clangReport } from '../native/clang.mjs';
import { runNativeChecks } from '../native/runner.mjs';
import { compilerPath, compilerVersion } from '../toolchain.mjs';

const flags = ['-std=c++20'];

// The two compilers disagree about int{} as a null pointer constant. Check
// both constexpr results before asking GitNexus to decline this one call.
// If the compilers converge, the assertion forces a fresh policy decision.
function verifyOverloads(project, report) {
  const input = readFileSync(join(project.root, 'Disagreement.cpp'), 'utf8');
  assert.equal(report.sites.length, 1);
  assert.equal(report.sites[0].name, 'address');
  for (const [compiler, result] of [
    ['g++', 1],
    ['clang++', 2],
  ]) {
    execFileSync(compilerPath(compiler), [...flags, '-fsyntax-only', '-x', 'c++', '-'], {
      input: input + '\nstatic_assert(braced() == ' + result + ');\n',
    });
  }
  const { file, start, end, name } = report.sites[0];
  return {
    ...report,
    producer: 'GCC and Clang',
    sites: [{ file, start, end, name, status: 'rejected' }],
    edges: [],
  };
}

function cppReport(project) {
  // Size suffixes are standard in C++23. Keep the other oracles in C++20.
  const dialect = project.project === 'cpp-template-size-literals' ? ['-std=c++23'] : flags;
  const report = clangReport(project, 'clang++', dialect);
  return project.project === 'cpp-compiler-disagreement'
    ? verifyOverloads(project, report)
    : report;
}

for (const compiler of ['clang++', 'g++'])
  console.log(compilerVersion(compilerPath(compiler)).split('\n')[0]);
await runNativeChecks(import.meta.url, { extensions: ['.cpp', '.hpp'], report: cppReport });
