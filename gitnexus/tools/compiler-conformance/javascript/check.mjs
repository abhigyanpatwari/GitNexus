import path from 'node:path';
import { runResolutionChecks } from '../check-resolution.mjs';
import { runNode } from '../test-runner.mjs';

// Bound the synchronous compiler API and its controls in separate processes.
for (const script of ['controls.test.mjs', 'compiler-report.mjs']) {
  runNode([path.join(import.meta.dirname, script)], {
    cwd: process.cwd(),
    timeout: 120_000,
  });
}
runResolutionChecks(import.meta.url);
