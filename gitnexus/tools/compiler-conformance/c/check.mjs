import { runResolutionChecks } from '../check-resolution.mjs';
import { execFileSync } from 'node:child_process';
import { clangReport } from '../native/clang.mjs';
import { checkProjects, readProjects } from '../native/projects.mjs';
import { compilerPath } from '../toolchain.mjs';

console.log(
  execFileSync(compilerPath('clang'), ['--version'], { encoding: 'utf8' }).split('\n')[0],
);
const projects = readProjects(new URL('./fixtures.json', import.meta.url), ['.c', '.h']);
await checkProjects(projects, (project) => clangReport(project, 'clang', ['-std=c17']));
runResolutionChecks(import.meta.url);
