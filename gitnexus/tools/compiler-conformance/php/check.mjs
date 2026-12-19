import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { runResolutionChecks } from '../check-resolution.mjs';
import { checkReports, verifyReportCompleteness } from '../native/projects.mjs';
import { compareNativeProjects } from '../native/runner.mjs';
import { compilerPath } from '../toolchain.mjs';
import { phpReport } from './compiler-report.mjs';
import { phpGraphReport } from './graph.mjs';

function verifyControls(project, reference) {
  // Swap the self and parent calls while preserving their names and both graph edges.
  const swapped = structuredClone(reference);
  const [self, parent] = swapped.sites.filter((site) => site.name === 'send');
  assert.notEqual(self.target, parent.target);
  [self.target, parent.target] = [parent.target, self.target];
  assert.throws(() => checkReports(project, reference, swapped), /Missing from .*Dispatch\.php:/);

  verifyReportCompleteness(project, reference, self);
}

export async function comparePhpProjects(php) {
  await compareNativeProjects(import.meta.url, {
    extensions: ['.php'],
    observe: phpGraphReport,
    report(project) {
      const reference = phpReport(php, project);
      verifyControls(project, reference);
      return reference;
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await comparePhpProjects(compilerPath('php'));
  runResolutionChecks(import.meta.url);
}
