import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getNodeValue, parseTree } from 'jsonc-parser';
import { compareCodeUnits } from '../compare.mjs';
import { ordered } from './support/ordered.mjs';
import {
  comparePythonReports,
  pythonProductReport,
  verifyDriverCoverage,
} from './python-comparison.mjs';

const packageRoot = fileURLToPath(new URL('../../../', import.meta.url));
const fixturesRoot = path.join(packageRoot, 'test', 'fixtures');
const script = (name) => fileURLToPath(new URL(name, import.meta.url));
const text = (value) => typeof value === 'string' && value.trim().length > 0;

/** An empty or blank setting counts as absent. */
export const pythonBin = () => process.env.PYTHON_BIN?.trim() || 'python3';

export function entryOf(config) {
  if (text(config.entry)) return config.entry;
  return readFileSync(path.join(script('./drivers/'), config.driver), 'utf8');
}

export function manifest(file = script('./fixtures.json')) {
  const errors = [];
  const root = parseTree(readFileSync(file, 'utf8'), errors, { disallowComments: true });
  assert.ok(root?.type === 'object' && errors.length === 0, 'Expected a JSON fixture manifest');
  const configs = Object.create(null);
  for (const property of root.children) {
    const [key, config] = property.children;
    assert.ok(!Object.hasOwn(configs, key.value), `Duplicate Python fixture: ${key.value}`);
    const value = getNodeValue(config);
    if (value?.compilerExclusion !== undefined && !text(value.compilerExclusion))
      delete value.compilerExclusion;
    configs[key.value] = value;
  }
  return configs;
}

export function fixtureEntries(configs) {
  assert.ok(
    configs && typeof configs === 'object' && !Array.isArray(configs),
    'Expected a Python conformance manifest',
  );
  const entries = Object.entries(configs);
  assert.ok(entries.length > 0, 'Python conformance manifest must contain at least one fixture');
  for (const [name, config] of entries) {
    assert.ok(!Object.hasOwn(config, 'names'), `${name}: name selectors omit calls`);
    if (text(config.compilerExclusion)) {
      assert.ok(
        text(config.product) && !text(config.entry) && !text(config.driver),
        `${name} needs a product check for its exclusion`,
      );
      continue;
    }
    assert.ok(text(config.entry) !== text(config.driver), `${name} needs one entry or driver`);
    if (text(config.driver))
      assert.match(config.driver, /^[\w-]+\.py$/u, `${name} needs a driver basename`);
    for (const key of ['sites', 'edges'])
      assert.ok(
        Number.isSafeInteger(config[key]) && config[key] >= 0,
        `${name} needs pinned ${key}`,
      );
  }
  return ordered(entries, ([a], [b]) => compareCodeUnits(a, b));
}

export function runCPythonReport(dir, entry) {
  const stdout = execFileSync(
    pythonBin(),
    ['-E', '-S', '-B', script('./python-report.py'), dir, entry],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  return JSON.parse(stdout);
}

export function checkPythonProject(dir, config, pipeline) {
  const reference = runCPythonReport(dir, entryOf(config));
  assert.equal(reference.sites.length, config.sites, 'CPython site/target count');
  assert.equal(reference.edges.length, config.edges, 'CPython caller/target count');
  verifyDriverCoverage(reference, config);
  comparePythonReports(reference, pythonProductReport(reference, pipeline, config), config);
  return reference.sites.length;
}

export function checkInlinePythonProject(id, dir, pipeline) {
  const config = manifest()[id];
  assert.ok(id.startsWith('inline/') && config, `Missing inline Python conformance fixture ${id}`);
  if (!config.compilerExclusion) checkPythonProject(dir, config, pipeline);
  const receipts = process.env.GITNEXUS_PYTHON_CONFORMANCE_RECEIPTS;
  if (receipts)
    writeFileSync(path.join(receipts, encodeURIComponent(id)), String(config.sites ?? 0));
}

function runNode(args, env = process.env) {
  execFileSync(process.execPath, args, { cwd: packageRoot, stdio: 'inherit', env });
}

async function checkFixture([name, config], runPipelineFromRepo) {
  const dir = path.join(fixturesRoot, name);
  try {
    const pipeline = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
    const count = checkPythonProject(dir, config, pipeline);
    console.log(`PASS ${name} (${count} sites, ${config.edges} edges)`);
    return count;
  } catch (error) {
    console.error(`FAIL ${name}`, error);
    return null;
  }
}

async function* checkFixtures(entries, runPipelineFromRepo) {
  for (const entry of entries) yield checkFixture(entry, runPipelineFromRepo);
}

function checkProductFixtures(entries) {
  const receipts = mkdtempSync(path.join(tmpdir(), 'gitnexus-python-receipts-'));
  try {
    runNode([script('./check-products.mjs')], {
      ...process.env,
      GITNEXUS_PYTHON_CONFORMANCE_RECEIPTS: receipts,
    });
    const expected = entries.filter(([name]) => name.startsWith('inline/')).map(([name]) => name);
    const completed = ordered(readdirSync(receipts).map(decodeURIComponent));
    assert.deepEqual(completed, expected, 'Every inline Python fixture must run');
    return expected.length;
  } finally {
    rmSync(receipts, { recursive: true, force: true });
  }
}

async function main() {
  runNode(['--test', script('./python-report.test.mjs'), script('./fixture-ownership.test.mjs')]);
  runNode([script('../check-fixture-ownership.mjs'), 'python']);
  const entries = fixtureEntries(manifest());
  const names = new Set(entries.map(([name]) => name));
  for (const dir of globSync('lang-resolution/python-*', { cwd: fixturesRoot })) {
    assert.ok(names.has(dir.replaceAll('\\', '/')), `Missing Python fixture ${dir}`);
  }
  const { runPythonPipeline } = await import('./free-call-bindings.mjs');
  const fixed = entries.filter(
    ([name, config]) => !name.startsWith('inline/') && !config.compilerExclusion,
  );
  let failures = 0;
  for await (const count of checkFixtures(fixed, runPythonPipeline)) {
    if (count === null) failures++;
  }
  const inlineCount = checkProductFixtures(entries);
  console.log(
    `Python conformance: ${fixed.length - failures}/${fixed.length} fixed projects, ${inlineCount} inline projects.`,
  );
  if (failures) process.exitCode = 1;
}

if (import.meta.main) await main();
