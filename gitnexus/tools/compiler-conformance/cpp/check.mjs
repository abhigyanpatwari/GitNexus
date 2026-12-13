import { runResolutionChecks } from '../check-resolution.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clangReport } from '../native/clang.mjs';
import { checkProjects, readProjects } from '../native/projects.mjs';
import { compilerPath } from '../toolchain.mjs';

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
  const report = clangReport(project, 'clang++', flags);
  return project.project === 'cpp-compiler-disagreement'
    ? verifyOverloads(project, report)
    : report;
}

for (const compiler of ['clang++', 'g++'])
  console.log(
    execFileSync(compilerPath(compiler), ['--version'], { encoding: 'utf8' }).split('\n')[0],
  );
const projects = readProjects(new URL('./fixtures.json', import.meta.url), ['.cpp', '.hpp']);
await checkProjects(projects, cppReport);
runResolutionChecks(import.meta.url);
