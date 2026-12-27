import path from 'node:path';
import { runResolutionChecks } from '../check-resolution.mjs';
import { runNode, runTestFiles } from '../test-runner.mjs';

// Keep the controls and compiler API in separate processes. The audit needs
// a native test receipt for every control, including its exact case name.
const options = { cwd: process.cwd(), timeout: 120_000 };
runTestFiles([path.join(import.meta.dirname, 'controls.test.mjs')], { ...options, nodeArgs: [] });
runNode([path.join(import.meta.dirname, 'compiler-report.mjs')], options);
runResolutionChecks(import.meta.url);
