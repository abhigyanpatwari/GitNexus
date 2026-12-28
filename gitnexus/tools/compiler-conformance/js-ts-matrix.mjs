import assert from 'node:assert/strict';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createParserForLanguage } from '../../dist/core/tree-sitter/parser-loader.js';
import { createTreeReleaser } from '../../dist/core/tree-sitter/native-tree-release.js';
import { compareCodeUnits } from './compare.mjs';
import { observeProgram, recordSyntax, syntaxInventory } from './native/syntax.mjs';
import { fixturesRoot } from './fixture-projects.mjs';
import { runNode } from './test-runner.mjs';
import {
  checkJavaScriptPublications,
  javascriptGraphReport,
  javascriptReport,
  projects,
} from './javascript/compiler-report.mjs';
import { checkReports } from './native/projects.mjs';
import { compareProject, registeredTypeScriptProjects } from './typescript/check.mjs';
import { relations } from './typescript/compiler-report.mjs';

const inventory = JSON.parse(readFileSync(new URL('./js-ts-matrix.json', import.meta.url), 'utf8'));
const diagnostics = JSON.parse(
  readFileSync(new URL('./typescript/diagnostics.json', import.meta.url), 'utf8'),
);

const contracts = new Map(Object.entries(inventory.projects));
for (const { projects: names, ...contract } of inventory.groups) {
  for (const [name, checks] of Object.entries(names)) {
    assert.ok(!contracts.has(name), 'Duplicate matrix contract ' + name);
    contracts.set(name, { ...contract, checks });
  }
}

function registeredProjects() {
  const keys = [
    ...projects.map(({ root }) => path.relative(fixturesRoot, root).split(path.sep).join('/')),
    ...registeredTypeScriptProjects(),
  ];
  const registered = new Set(keys);
  assert.equal(registered.size, keys.length, 'Duplicate compiler fixture');
  for (const key of contracts.keys()) {
    assert.ok(registered.has(key), 'Unregistered matrix fixture ' + key);
  }
  return keys.sort(compareCodeUnits);
}

async function syntax(root, project, grammars) {
  const files = globSync('**/*.{js,jsx,cjs,mjs,ts,tsx,mts,cts}', { cwd: root }).sort();
  assert.ok(files.length, 'No fixture sources in ' + root);
  const sources = {};
  const release = createTreeReleaser();
  for (const filename of files) {
    const file = filename.split(path.sep).join('/');
    const language = /\.[mc]?jsx?$/.test(file) ? 'javascript' : 'typescript';
    const parser = await createParserForLanguage(language, filename);
    const text = readFileSync(path.join(root, filename), 'utf8');
    const name = file.endsWith('.tsx') ? 'tsx' : language;
    const labels = grammars && (grammars[name] ??= syntaxInventory(parser));
    const observed = observeProgram(parser, text, filename, 0, (program, reparsed) => {
      if (labels) recordSyntax(labels, program, { project, file, reparsed });
    });
    sources[file] = { text, ...observed };
    await release();
  }
  return sources;
}

async function compare(root, row) {
  const js = projects.find((project) => project.root === root);
  if (js) {
    row.oracle = 'TypeScript checkJs';
    const reference = javascriptReport(js);
    const { publishedCalls, ...expected } = reference;
    row.expected = { CALLS: expected, publishedCalls };
    row.diagnostics = expected.diagnostics;
    const actual = await javascriptGraphReport(root, js.names, js.files);
    const { freeCallSites, ...observed } = actual;
    row.actual = { CALLS: observed };
    row.publishedCalls = observed.edges;
    row.freeCallSites = freeCallSites;
    checkReports(js, expected, observed);
    checkJavaScriptPublications(reference, actual);
    return;
  }
  row.oracle = 'TypeScript';
  row.expectedDiagnostics = diagnostics[row.project] ?? [];
  const options = {
    onCompilerReport(reference) {
      row.expected = reference;
      // The compiler checks diagnostics before publishing the reference.
      row.diagnostics = row.expectedDiagnostics;
    },
  };
  const verification = await compareProject(root, options, row.expectedDiagnostics, (reports) => {
    row.actual = reports.observed;
    row.publishedCalls = reports.publishedCalls;
    row.freeCallSites = reports.freeCallSites;
    if (reports.reference.callableChoices) row.callableOrigins = reports.callableOrigins;
    if (reports.callbackEvidence) row.callbackEvidence = reports.callbackEvidence;
    if (reports.declaredEvidence)
      row.declaredEvidence = {
        ...reports.declaredEvidence,
        owners: Object.fromEntries(reports.declaredEvidence.owners),
      };
  });
  // Keep the checker-selected signatures in expected. One call can have
  // several independently verified executable declarations.
  if (verification.executableCalls) row.executableCalls = verification.executableCalls;
  if (verification.callbackProperties) row.callbackProperties = verification.callbackProperties;
}

export function assertEvidence(expected, checks) {
  assert.ok(Array.isArray(checks) && checks.length, 'No compiler observations');
  for (const relation of checks) {
    assert.ok(relations.includes(relation), 'Unknown relation ' + relation);
    const evidence = expected[relation];
    assert.ok(evidence?.sites.length || evidence?.edges.length, 'Empty oracle for ' + relation);
  }
}

function projectContract(project) {
  const entry = contracts.get(project);
  return {
    project,
    contract: entry?.contract,
    reference: inventory.references[entry?.reference],
    checks: entry?.checks,
  };
}

export function projectContracts() {
  return registeredProjects().map(projectContract);
}

// A graph agreement can coexist with a malformed tree. Keep both outcomes,
// including the raw reports when a comparator rejects a relationship.
export async function auditProject(project, grammars) {
  const root = path.join(fixturesRoot, project);
  const row = {
    ...projectContract(project),
    parserStatus: 'FAIL',
    providerStatus: 'FAIL',
    graphStatus: 'FAIL',
  };
  try {
    row.sources = await syntax(root, project, grammars);
    const issues = Object.entries(row.sources).filter(([, entry]) => entry.providerRecovery);
    if (issues.length)
      row.providerError = 'Provider recovery in ' + issues.map(([file]) => file).join(', ');
    else row.providerStatus = 'PASS';
    const recoveries = Object.keys(row.sources).filter(
      (file) => row.sources[file].recovery || row.sources[file].root !== 'program',
    );
    assert.equal(recoveries.length, 0, 'Parser recovery in ' + recoveries.join(', '));
    row.parserStatus = 'PASS';
  } catch (error) {
    row.parserError = error.message;
  }
  try {
    assert.ok(row.contract && row.reference, 'Incomplete matrix entry');
    await compare(root, row);
    assertEvidence(row.expected, row.checks);
    row.graphStatus = 'PASS';
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error];
    row.graphErrors = errors.map((failure) =>
      [failure.message, failure.cause?.message].filter(Boolean).join(' - '),
    );
    row.graphError = row.graphErrors.join('\n');
  }
  row.status = [row.parserStatus, row.providerStatus, row.graphStatus].every(
    (check) => check === 'PASS',
  )
    ? 'PASS'
    : 'FAIL';
  return row;
}

// Run the full comparison even for projects registered only for diagnostics
// in the normal gate. One pipeline owns the process-wide parser caches at a time.
export function auditCompilerProjects(grammars) {
  return Array.fromAsync(registeredProjects(), (project) => auditProject(project, grammars));
}

// Match each diagnostic to a receipt from this batch. An unknown file or
// incomplete attribution leaves the whole batch unverified.
function fileEvidence({ results, failures, failureFiles }, issues) {
  const failed = new Set();
  if (!failures.length) return failed;
  const reported = new Set(results.map(({ test }) => test));
  const complete = Array.isArray(failureFiles) && failureFiles.length === failures.length;
  for (const [i, message] of failures.entries()) {
    const origin = complete ? failureFiles[i] : null;
    const test = reported.has(origin) ? origin : null;
    failed.add(test);
    issues.push({ test, message });
  }
  return failed;
}

// A passing suite can still lack the specific case needed for this contract.
function suiteEvidence(files, entry) {
  const { test, cases: required = [] } = typeof entry === 'string' ? { test: entry } : entry;
  const file = files.get(test);
  const observed = Array.isArray(file?.cases) ? file.cases : [];
  const missing = required.filter((name) => !observed.includes(name));
  let status = file?.status ?? 'BLOCKED';
  if (status === 'PASS' && missing.length) status = 'BLOCKED';
  return { test, counts: file?.counts, required, missing, status };
}

// The native reporter refuses skipped, empty and pending tests. Keep its
// per-file summaries separate from the exact compiler project comparison.
export function productEvidence(batches) {
  const files = new Map();
  const failures = [];
  for (const batch of batches) {
    const failed = fileEvidence(batch, failures);
    for (const { test, success, counts, cases } of batch.results) {
      assert.ok(!files.has(test), 'Duplicate product receipt ' + test);
      const complete =
        success === true &&
        !failed.has(null) &&
        !failed.has(test) &&
        Number.isSafeInteger(counts?.passed) &&
        counts.passed > 0 &&
        counts.tests === counts.passed &&
        (cases === undefined || (Array.isArray(cases) && cases.length === counts.passed)) &&
        ['failed', 'cancelled', 'skipped', 'todo'].every(
          (key) => counts[key] === undefined || counts[key] === 0,
        );
      files.set(test, { test, counts, cases, status: complete ? 'PASS' : 'FAIL' });
    }
  }
  const contracts = inventory.productChecks.map(({ feature, reference, contract, tests }) => {
    assert.ok(inventory.references[reference] && tests.length, 'Empty contract ' + feature);
    const evidence = tests.map((entry) => suiteEvidence(files, entry));
    assert.ok(
      evidence.some(({ required }) => required.length),
      'No required case for ' + feature,
    );
    let status = 'BLOCKED';
    if (evidence.some((item) => item.status === 'FAIL')) status = 'FAIL';
    else if (evidence.every((item) => item.status === 'PASS')) status = 'PASS';
    return { feature, reference: inventory.references[reference], contract, evidence, status };
  });
  return { contracts, files: [...files.values()], failures };
}

// The two existing runners are the only producers. A fresh directory prevents
// an older successful run from filling a gap after a compiler or worker failure.
function auditProducts() {
  const temp = mkdtempSync(path.join(tmpdir(), 'gitnexus-js-ts-receipts-'));
  const output = path.join(temp, 'native.jsonl');
  const runners = {};
  try {
    writeFileSync(output, '');
    for (const language of ['javascript', 'typescript']) {
      try {
        runNode([path.join(import.meta.dirname, language, 'check.mjs')], {
          env: { ...process.env, GITNEXUS_CONFORMANCE_RESULTS: output },
        });
        runners[language] = 'PASS';
      } catch (error) {
        console.error(error.message);
        runners[language] = 'FAIL';
      }
    }
    const batches = readFileSync(output, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { runners, ...productEvidence(batches) };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , output, products, syntaxPath] = process.argv;
  assert.ok(output, 'Usage: node js-ts-matrix.mjs OUTPUT.json [PRODUCTS.json] [SYNTAX.json]');
  const paths = [output, products, syntaxPath].filter(Boolean).map((file) => path.resolve(file));
  assert.equal(new Set(paths).size, paths.length, 'Reports need distinct paths');
  if (products) {
    const report = auditProducts();
    writeFileSync(products, JSON.stringify(report, null, 2) + '\n');
    if (
      Object.values(report.runners).includes('FAIL') ||
      report.failures.length ||
      report.files.some((entry) => entry.status !== 'PASS') ||
      report.contracts.some((entry) => entry.status !== 'PASS')
    )
      process.exitCode = 1;
  }
  const grammars = syntaxPath && {};
  const rows = await auditCompilerProjects(grammars);
  writeFileSync(output, JSON.stringify(rows, null, 2) + '\n');
  if (syntaxPath) writeFileSync(syntaxPath, JSON.stringify(grammars, null, 2) + '\n');
  const failures = rows.filter((row) => row.status !== 'PASS');
  for (const row of failures)
    console.error(
      row.project,
      row.parserError ?? '',
      row.providerError ?? '',
      row.graphError ?? '',
    );
  console.log(rows.length - failures.length, 'of', rows.length, 'compiler projects passed');
  if (failures.length) process.exitCode = 1;
}
