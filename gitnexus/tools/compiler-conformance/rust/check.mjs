import { runResolutionChecks } from '../check-resolution.mjs';
import { compilerPath } from '../toolchain.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compareCodeUnits, compareReports } from '../compare.mjs';
import { runPipelineFromRepo } from '../../../dist/core/ingestion/pipeline.js';
import { compareRustReports } from './rust-comparison.mjs';
import { runRustcReport } from './rustc-report.mjs';

const packageRoot = fileURLToPath(new URL('../../../', import.meta.url));
const fixturesRoot = path.join(packageRoot, 'test', 'fixtures');
const script = (name) => fileURLToPath(new URL(name, import.meta.url));

function loadManifest(file = script('./fixtures.json')) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(
    raw && typeof raw === 'object' && !Array.isArray(raw),
    'Expected a Rust conformance manifest',
  );
  return raw;
}

function verifyNegativeControls() {
  const expected = {
    producer: 'rustc',
    sites: [],
    edges: [{ from: 'src/lib.rs#1', to: 'src/lib.rs#5' }],
  };
  const wrongTarget = {
    producer: 'GitNexus',
    sites: [],
    edges: [{ from: 'src/lib.rs#1', to: 'src/lib.rs#9' }],
  };
  assert.throws(
    () => compareReports(expected, wrongTarget),
    /Missing from GitNexus: edge src\/lib\.rs#1 -> src\/lib\.rs#5/u,
    'Negative control must reject a swapped Rust edge target',
  );
}

export async function checkRustProject(dir, config) {
  const reference = runRustcReport(dir, { entry: config?.entry });
  if (config) {
    assert.equal(reference.edges.length, config.edges, `rustc edge count for ${config.path}`);
    assert.equal(
      reference.declarations.length,
      config.declarations,
      `rustc declaration count for ${config.path}`,
    );
  }
  const pipeline = await runPipelineFromRepo(dir, () => {});
  compareRustReports(reference, pipeline);
  return reference.edges.length;
}

async function* checkFixtures(entries) {
  for (const [name, config] of entries) {
    const dir = path.join(fixturesRoot, config.path);
    yield checkRustProject(dir, config).then((edges) => {
      console.log(`  ok ${name} (${edges} edges, ${config.declarations} declarations)`);
      return edges;
    });
  }
}

async function main() {
  const version = execFileSync(compilerPath('rustc'), ['--version'], { encoding: 'utf8' }).trim();
  execFileSync(process.execPath, ['--test', script('./rustc-report.test.mjs')], {
    cwd: packageRoot,
    stdio: 'inherit',
  });
  verifyNegativeControls();

  const targetArg = process.argv[2];
  if (targetArg) {
    execFileSync(process.execPath, [script('../check-fixture-ownership.mjs'), 'rust'], {
      cwd: packageRoot,
      stdio: 'inherit',
    });
    const dir = path.resolve(targetArg);
    const edgeCount = await checkRustProject(dir);
    console.log(`Rust conformance (${version}): ${dir} matched (${edgeCount} edges).`);
    return;
  }

  const manifest = loadManifest();
  const entries = Object.entries(manifest).sort(([a], [b]) => compareCodeUnits(a, b));
  assert.ok(entries.length > 0, 'Rust conformance manifest must contain at least one fixture');

  let totalEdges = 0;
  for await (const edges of checkFixtures(entries)) totalEdges += edges;
  console.log(
    `Rust conformance (${version}): ${entries.length} fixtures, ${totalEdges} edges matched.`,
  );
  execFileSync(process.execPath, [script('./check-products.mjs')], {
    cwd: packageRoot,
    stdio: 'inherit',
  });
  runResolutionChecks(import.meta.url);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
