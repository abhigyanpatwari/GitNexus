import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { runResolutionChecks } from '../check-resolution.mjs';

// Bound the synchronous compiler API and its controls in separate processes.
for (const script of ['controls.test.mjs', 'compiler-report.mjs']) {
  execFileSync(process.execPath, [path.join(import.meta.dirname, script)], {
    stdio: 'inherit',
    timeout: 120_000,
  });
}
runResolutionChecks(import.meta.url);
