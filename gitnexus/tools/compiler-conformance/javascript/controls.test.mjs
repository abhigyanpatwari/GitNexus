import assert from 'node:assert/strict';
import { test } from 'node:test';
import { graphReport } from '../native/graph.mjs';
import { checkReports } from '../native/projects.mjs';
import { javascriptReport, projects } from './compiler-report.mjs';

const project = projects.find((row) => row.project === 'javascript-dispatch');
const reference = javascriptReport(project);
const actual = await graphReport(project.root, project.names);

test('keeps inherited, overridden and repeated calls distinct on one line', () => {
  checkReports(project, reference, actual);
  const prints = reference.sites.filter((site) => site.name === 'print');
  assert.deepEqual(
    prints.map(({ start, end, target }) => [start, end, target]),
    [
      ['8:21', '8:34', 'documents.js#2:2'],
      ['8:36', '8:51', 'documents.js#10:2'],
      ['8:53', '8:66', 'documents.js#2:2'],
    ],
  );
  // Leave both published caller/callee pairs intact. Only the site changes.
  const wrong = structuredClone(reference);
  const [inherited, override] = wrong.sites.filter((site) => site.name === 'print');
  inherited.target = override.target;
  assert.throws(() => checkReports(project, wrong, actual), /preview\.js:8:21\.\.8:34/);
});

test('detects a missing or unexpected JavaScript call even when the edge set is unchanged', () => {
  const missing = structuredClone(actual);
  missing.sites.pop();
  assert.throws(() => checkReports(project, reference, missing), /GitNexus sites/);
  const extra = structuredClone(actual);
  extra.sites.push({ ...extra.sites[0], start: '9:2', end: '9:11' });
  assert.throws(() => checkReports(project, reference, extra), /GitNexus sites/);
});
