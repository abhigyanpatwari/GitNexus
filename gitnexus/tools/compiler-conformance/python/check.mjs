import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareCodeUnits, compareReports } from '../compare.mjs';
import { gitNexusCallReport } from '../gitnexus-report.mjs';

const packageRoot = fileURLToPath(new URL('../../../', import.meta.url));
const fixturesRoot = fileURLToPath(new URL('../../../test/fixtures/', import.meta.url));
const pythonReportScript = fileURLToPath(new URL('./python-report.py', import.meta.url));
const pythonReportTestScript = fileURLToPath(new URL('./python-report.test.mjs', import.meta.url));
const vitestEntrypoint = path.join(packageRoot, 'node_modules', 'vitest', 'vitest.mjs');

export function fixtureEntries(manifest) {
  assert.ok(
    manifest && typeof manifest === 'object' && !Array.isArray(manifest),
    'Expected a Python conformance manifest object',
  );
  const entries = Object.entries(manifest);
  assert.ok(entries.length > 0, 'Python conformance manifest must contain at least one fixture');
  for (const [name, config] of entries) {
    assert.ok(typeof config?.entry === 'string' && config.entry.trim(), `${name} needs an entry`);
    assert.ok(
      Array.isArray(config.names) &&
        config.names.length > 0 &&
        config.names.every((selector) => typeof selector === 'string' && selector.trim()),
      `${name} needs at least one selected name and no empty selectors`,
    );
  }
  return entries.sort(([a], [b]) => compareCodeUnits(a, b));
}

function runCPythonReport(dir, entry, names) {
  const stdout = execFileSync(
    process.env.PYTHON_BIN ?? 'python3',
    ['-B', pythonReportScript, dir, entry, ...names],
    { encoding: 'utf8', windowsHide: true },
  );
  return JSON.parse(stdout);
}

async function checkFixture(name, config, runPipelineFromRepo) {
  const dir = path.join(fixturesRoot, name);
  try {
    const expected = runCPythonReport(dir, config.entry, config.names);
    const pipeline = await runPipelineFromRepo(dir, () => {});
    const actual = gitNexusCallReport(pipeline, { names: config.names });
    compareReports(expected, actual);
    console.log(`PASS ${name} (${expected.sites.length} sites, ${expected.edges.length} edges)`);
    return expected.sites.length;
  } catch (error) {
    console.error(`FAIL ${name}\n${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

async function* checkFixtures(entries, runPipelineFromRepo) {
  // Start the next pipeline only after the current fixture has been checked.
  for (const [name, config] of entries) {
    yield checkFixture(name, config, runPipelineFromRepo);
  }
}

async function main() {
  execFileSync(process.execPath, ['--test', pythonReportTestScript], {
    cwd: packageRoot,
    stdio: 'inherit',
  });

  const manifest = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
  const entries = fixtureEntries(manifest);
  const { runPipelineFromRepo } = await import('../../../dist/core/ingestion/pipeline.js');
  let failures = 0;
  let totalSites = 0;

  for await (const siteCount of checkFixtures(entries, runPipelineFromRepo)) {
    if (siteCount === null) {
      failures += 1;
    } else {
      totalSites += siteCount;
    }
  }

  console.log(
    `\nPython conformance: ${entries.length - failures}/${entries.length} fixtures passed (${totalSites} sites).`,
  );

  execFileSync(process.execPath, [vitestEntrypoint, 'run', 'test/conformance/python'], {
    cwd: packageRoot,
    stdio: 'inherit',
  });

  if (failures > 0) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
