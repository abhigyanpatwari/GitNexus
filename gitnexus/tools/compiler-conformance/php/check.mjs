import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { runResolutionChecks } from '../check-resolution.mjs';
import { checkProjects, checkReports, readProjects } from '../native/projects.mjs';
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

  const missing = { ...reference, sites: reference.sites.slice(1) };
  assert.throws(() => checkReports(project, missing, missing), /compiler sites/);
  const extra = { ...reference, sites: [...reference.sites, self] };
  assert.throws(() => checkReports(project, reference, extra), /GitNexus sites/);
  const dropped = { ...reference, edges: reference.edges.slice(1) };
  assert.throws(() => checkReports(project, reference, dropped), /Missing from .*edge/);
}

export async function comparePhpProjects(php) {
  const projects = readProjects(new URL('./fixtures.json', import.meta.url), ['.php']);
  await checkProjects(
    projects,
    (project) => {
      const reference = phpReport(php, project);
      verifyControls(project, reference);
      return reference;
    },
    phpGraphReport,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await comparePhpProjects(compilerPath('php'));
  runResolutionChecks(import.meta.url);
}
