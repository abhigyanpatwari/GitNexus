import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runResolutionChecks } from '../check-resolution.mjs';
import { checkProjects, readProjects } from './projects.mjs';

export async function compareNativeProjects(providerUrl, { extensions, report, build, observe }) {
  assert.notEqual(Boolean(report), Boolean(build), 'Supply either report or build');
  const projects = readProjects(new URL('./fixtures.json', providerUrl), extensions);
  const directory = build && mkdtempSync(join(tmpdir(), 'gitnexus-reporter-'));
  try {
    const produce = build ? await build(directory) : report;
    assert.equal(typeof produce, 'function', 'Expected a project reporter');
    await checkProjects(projects, produce, observe);
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

export async function runNativeChecks(providerUrl, config) {
  await compareNativeProjects(providerUrl, config);
  runResolutionChecks(providerUrl);
}
