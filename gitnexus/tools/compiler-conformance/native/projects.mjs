import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareCodeUnits, compareReports } from '../compare.mjs';
import { fixturesRoot } from '../fixture-projects.mjs';
import { graphReport } from './graph.mjs';

const fixtures = path.join(fixturesRoot, 'compiler-conformance');

function namesOf(values, label) {
  assert.ok(
    Array.isArray(values) &&
      values.length &&
      values.every((s) => typeof s === 'string' && s.trim()),
    label,
  );
  const names = new Set(values);
  assert.equal(names.size, values.length, label + ' must be distinct');
  return names;
}

export function validateProject(row, provider) {
  const fields = ['project', 'families', 'sites', 'edges', 'diagnostics'];
  if (provider === 'swift') fields.push('modules');
  assert.ok(
    Object.keys(row).every((key) => fields.includes(key)),
    'Unexpected field in ' + row.project,
  );
  assert.ok(
    Number.isSafeInteger(row.sites) && row.sites > 0,
    row.project + ' needs a positive site count',
  );
  assert.ok(
    Number.isSafeInteger(row.edges) && row.edges >= 0 && row.edges <= row.sites,
    row.project + ' edge count',
  );
  if (Object.hasOwn(row, 'modules')) namesOf(row.modules, 'Swift modules');
  if (Object.hasOwn(row, 'diagnostics')) {
    assert.ok(
      Array.isArray(row.diagnostics) &&
        row.diagnostics.every((s) => typeof s === 'string' && s.trim()),
      row.project + ' compiler diagnostics',
    );
  }
  return namesOf(row.families, row.project + ' method names');
}

export function readProjects(manifest, extensions) {
  const id = path.basename(path.dirname(fileURLToPath(manifest)));
  const rows = JSON.parse(readFileSync(manifest, 'utf8'));
  const folders = readdirSync(fixtures, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(id + '-'))
    .map((entry) => entry.name)
    .toSorted(compareCodeUnits);
  assert.ok(folders.length > 0, 'No compiler projects for ' + id);
  assert.deepEqual(
    rows.map((row) => row.project).toSorted(compareCodeUnits),
    folders,
    'Fixture registration for ' + id,
  );
  return rows.map((row) => {
    const root = path.join(fixtures, row.project);
    const files = readdirSync(root, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'),
      )
      .toSorted(compareCodeUnits);
    assert.ok(files.length && files.every((file) => extensions.includes(path.extname(file))), root);
    const names = validateProject(row, id);
    return { ...row, root, files, names };
  });
}

function inventory(report) {
  return report.declarations.map(({ name, at }) => name + ' ' + at).toSorted(compareCodeUnits);
}

function edgeCount(edges) {
  return new Set(edges.map(({ from, to }) => JSON.stringify([from, to]))).size;
}

// All selected calls in these suites have one static outcome, even when the
// same pair of declarations is linked more than once.
function validateOutcomes(report) {
  const declarations = new Map(report.declarations.map(({ at, name }) => [at, name]));
  assert.equal(declarations.size, report.declarations.length, 'Duplicate source declaration');
  const seen = new Set();
  for (const { file, start, end, name, status, target } of report.sites) {
    const range = JSON.stringify([file, start, end]);
    assert.ok(!seen.has(range), 'Duplicate call site ' + range);
    seen.add(range);
    if (status === 'resolved') {
      assert.equal(
        declarations.get(target),
        name,
        'Wrong declaration for ' + name + ' at ' + range,
      );
    } else {
      assert.ok(status === 'ambiguous' || status === 'rejected', 'Unknown outcome ' + status);
      assert.equal(target, undefined, 'Unexpected target at ' + range);
    }
  }
}

// The compiler and GitNexus independently enumerate the selected families.
// A missing declaration or call must not shrink both sides of the comparison.
export function checkReports(project, reference, actual) {
  const label = project.project;
  assert.deepEqual(
    reference.diagnostics.toSorted(compareCodeUnits),
    (project.diagnostics ?? []).toSorted(compareCodeUnits),
    label + ' compiler diagnostics',
  );
  assert.equal(reference.sites.length, project.sites, label + ' compiler sites');
  assert.equal(actual.sites.length, project.sites, label + ' GitNexus sites');
  assert.equal(edgeCount(reference.edges), project.edges, label + ' compiler edges');
  assert.deepEqual(
    new Set(reference.sites.map((site) => site.name)),
    project.names,
    label + ' selected families',
  );
  validateOutcomes(reference);
  validateOutcomes(actual);
  assert.deepEqual(inventory(actual), inventory(reference), label + ' callable declarations');
  compareReports(reference, actual);
  const locations = (report) =>
    report.sites
      .map(({ name, file, start, end }) => JSON.stringify([name, file, start, end]))
      .toSorted(compareCodeUnits);
  assert.deepEqual(locations(actual), locations(reference), label + ' call names and ranges');
}

export async function checkProjects(
  projects,
  produce,
  observe = graphReport,
  verifyPublications = null,
) {
  let hits = 0;
  let edges = 0;
  const failures = [];
  // Array.fromAsync waits for each mapping operation. Each pipeline owns
  // process-wide parser caches and must finish before the next one starts.
  await Array.fromAsync(projects, async (project) => {
    try {
      const reference = await produce(project);
      const actual = await observe(project.root, project.names, project.files);
      checkReports(project, reference, actual);
      await verifyPublications?.(reference, actual);
      hits += reference.sites.length;
      edges += project.edges;
      console.log('PASS', project.project, project.sites, 'sites,', project.edges, 'edges');
    } catch (error) {
      failures.push(new Error(project.project + ' failed', { cause: error }));
    }
  });
  if (failures.length)
    throw new AggregateError(failures, failures.length + ' conformance failures');
  assert.ok(hits > 0 && edges > 0, 'Expected both call sites and published edges');
  console.log(projects.length, 'projects,', hits, 'sites,', edges, 'edges');
}

export function verifyReportCompleteness(project, reference, duplicate = reference.sites[0]) {
  const missing = { ...reference, sites: reference.sites.slice(1) };
  assert.throws(() => checkReports(project, missing, missing), /compiler sites/);
  const extra = { ...reference, sites: [...reference.sites, duplicate] };
  assert.throws(() => checkReports(project, reference, extra), /GitNexus sites/);
  const [edge] = reference.edges;
  const dropped = reference.edges.filter((e) => e.from !== edge.from || e.to !== edge.to);
  assert.throws(
    () => checkReports(project, reference, { ...reference, edges: dropped }),
    /Missing from .*edge/,
  );
}
