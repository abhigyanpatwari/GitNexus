import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compilerPath } from '../toolchain.mjs';
import { workerGraphReport } from './graph.mjs';
import { checkProjects, checkReports, readProjects } from './projects.mjs';
import { compilerReport } from './report.mjs';

function dispatchReport(project, trace, { runtime, file, declaration, invocation }) {
  const rows = trace.replace(/\r?\n$/, '').split(/\r?\n/);
  assert.equal(rows.length, project.sites, project.project + ' runtime observations');
  const lines = readFileSync(join(project.root, file), 'utf8').split(/\r?\n/);
  const definitions = new Map();
  const callers = new Map();
  for (const [index, text] of lines.entries()) {
    const match = text.match(declaration);
    if (!match) continue;
    const name = match[1];
    const line = index + 1;
    const at = file + '#' + line + ':' + text.search(/\S/);
    callers.set(line, at);
    if (project.names.has(name)) definitions.set(line, { name, at });
  }

  const calls = rows.map((row) => {
    assert.match(row, /^\w+\t\d+\t\d+\t\d+$/, 'Invalid ' + runtime + ' trace row');
    const [name, line, caller, target] = row.split('\t');
    const text = lines[Number(line) - 1];
    assert.equal(text?.match(invocation)?.[1], name, 'Unexpected call at ' + file + ':' + line);
    return {
      file,
      name,
      start: line + ':' + text.search(/\S/),
      end: line + ':' + text.length,
      from: callers.get(Number(caller)),
      id: Number(target),
    };
  });
  return compilerReport(runtime, definitions, calls);
}

function verifyDispatchControls(project, reference) {
  const unused = reference.declarations.find(
    (d) => !reference.sites.some((s) => s.target === d.at),
  );
  assert.ok(unused, 'Expected an uncalled declaration');
  assert.ok(project.sites > project.edges, 'Expected repeated calls to the same target');
  const swapped = structuredClone(reference);
  const first = swapped.sites.find((s) => s.name === unused.name);
  assert.ok(first, 'Expected a call to ' + unused.name);
  const other = swapped.sites.find((s) => s.name === first.name && s.target !== first.target);
  assert.ok(other, 'Expected dispatch to two declarations named ' + first.name);
  [first.target, other.target] = [other.target, first.target];
  assert.throws(() => checkReports(project, reference, swapped), /Missing from .*dispatch\./);

  const missing = { ...reference, sites: reference.sites.slice(1) };
  assert.throws(() => checkReports(project, missing, missing), /compiler sites/);
  const extra = { ...reference, sites: [...reference.sites, reference.sites[0]] };
  assert.throws(() => checkReports(project, reference, extra), /GitNexus sites/);

  const [edge] = reference.edges;
  const dropped = reference.edges.filter((e) => e.from !== edge.from || e.to !== edge.to);
  assert.throws(
    () => checkReports(project, reference, { ...reference, edges: dropped }),
    /Missing from .*edge/,
  );
  const wrongCaller = structuredClone(reference);
  const [one] = wrongCaller.edges;
  const two = wrongCaller.edges.find((e) => e.from !== one.from && e.to !== one.to);
  assert.ok(two, 'Expected multiple callers');
  [one.from, two.from] = [two.from, one.from];
  assert.throws(() => checkReports(project, reference, wrongCaller), /Missing from .*edge/);
}

export async function compareRuntimeProjects(providerUrl, config) {
  const { runtime, file, flags, reporter } = config;
  const executable = compilerPath(runtime);
  const projects = readProjects(new URL('./fixtures.json', providerUrl), [extname(file)]);
  await checkProjects(
    projects,
    (project) => {
      assert.equal(project.project, runtime + '-dispatch');
      assert.deepEqual(project.files, [file]);
      const script = fileURLToPath(new URL(reporter, providerUrl));
      const trace = execFileSync(executable, [...flags, script], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        timeout: 5_000,
      });
      const reference = dispatchReport(project, trace, config);
      assert.throws(() => dispatchReport(project, trace.repeat(2), config), /runtime observations/);
      const invalidLine = trace.replace(/\t\d+\t/, '\t0\t');
      assert.throws(() => dispatchReport(project, invalidLine, config), /Unexpected call at/);
      verifyDispatchControls(project, reference);
      return reference;
    },
    workerGraphReport,
  );
}
