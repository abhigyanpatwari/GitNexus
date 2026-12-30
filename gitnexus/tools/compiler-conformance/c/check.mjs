import { clangReport } from '../native/clang.mjs';
import { runNativeChecks } from '../native/runner.mjs';
import { compilerPath, compilerVersion } from '../toolchain.mjs';

console.log(compilerVersion(compilerPath('clang')).split('\n')[0]);
await runNativeChecks(import.meta.url, {
  extensions: ['.c', '.h'],
  report: (project) => clangReport(project, 'clang', ['-std=c17']),
});
