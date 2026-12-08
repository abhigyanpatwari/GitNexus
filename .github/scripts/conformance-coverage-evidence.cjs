const { readFileSync, realpathSync } = require('node:fs');
const path = require('node:path');

function insideDirectory(directory, file) {
  const relative = path.relative(directory, file);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  );
}

// Local reports belong to the checkout. The workflow also stages artifacts in
// named subdirectories of RUNNER_TEMP, which can live outside the checkout.
function coverageReportPath(file, runnerDirectories = []) {
  const requested = path.resolve(file);
  const runner = process.env.RUNNER_TEMP;
  const workspace = process.cwd();
  // When the roots overlap, the more specific one owns the report.
  const inRunner =
    runner &&
    insideDirectory(runner, requested) &&
    (!insideDirectory(workspace, requested) || insideDirectory(workspace, runner));
  const root = inRunner ? runner : workspace;
  const directories = inRunner ? runnerDirectories : [''];
  const directory = directories.find((dir) => insideDirectory(path.resolve(root, dir), requested));
  const outside = () => new Error(`Report outside the allowed coverage directory: ${file}`);
  if (directory === undefined) throw outside();
  // Check the physical target against the trusted root too. A symlink in a
  // downloaded report directory must not redirect the read to another tree.
  const realFile = realpathSync.native(requested);
  const allowedPrefix = path.join(realpathSync.native(root), directory, path.sep);
  if (!realFile.startsWith(allowedPrefix)) throw outside();
  return realFile;
}

function sourcePoint(location) {
  const start = location?.start;
  if (!Number.isSafeInteger(start?.line) || start.line < 1) return;
  if (!Number.isSafeInteger(start.column) || start.column < 0) return;
  return [start.line, start.column];
}

function branchOutcomes({ branchMap, b }) {
  const outcomes = new Map();
  for (const [id, branch] of Object.entries(branchMap)) {
    const branchStart = sourcePoint(branch.loc);
    if (!branchStart || typeof branch.type !== 'string') continue;
    const hits = b[id];
    if (!Array.isArray(hits) || hits.length !== branch.locations.length) {
      throw new Error('Inconsistent coverage branch counters');
    }
    for (const [index, location] of branch.locations.entries()) {
      const outcomeStart = sourcePoint(location);
      if (!outcomeStart) continue;
      // Generated end positions differ between tsc and Vitest. Both source
      // starts and the branch kind must agree, with a single match on each side.
      const key = JSON.stringify([branch.type, branchStart, outcomeStart]);
      const result = { id: `${branchStart[0]},${id},${index}`, hit: hits[index] > 0 };
      outcomes.set(key, outcomes.has(key) ? null : result);
    }
  }
  return outcomes;
}

function addLineHits(file, { statementMap, s }) {
  for (const [id, statement] of Object.entries(statementMap)) {
    const line = statement.start?.line;
    if (file.lines.has(line) && s[id] > 0) file.lines.set(line, true);
  }
}

// Validate each Vitest outcome once, then credit it when any report hit it.
// Crediting changes the LCOV state, so a per-report pass would reject the next report.
function addBranchHits(file, baseline, reports, fileName) {
  const credited = reports.map(branchOutcomes);
  for (const [key, outcome] of branchOutcomes(baseline)) {
    if (!outcome || !file.branches.has(outcome.id)) continue;
    if (file.branches.get(outcome.id) !== outcome.hit) {
      throw new Error(`Disagreeing Vitest coverage counters for ${fileName}`);
    }
    if (credited.some((outcomes) => outcomes.get(key)?.hit)) file.branches.set(outcome.id, true);
  }
}

function supplementConformanceCoverage(files, vitestPath, evidencePaths) {
  const runnerDirectories = (process.env.CONFORMANCE_PROVIDERS ?? '')
    .split(/\s+/)
    .filter((provider) => /^[a-z0-9-]+$/i.test(provider))
    .map((provider) => `${provider}-conformance-coverage`);
  const vitest = JSON.parse(readFileSync(coverageReportPath(vitestPath), 'utf8'));
  const evidence = evidencePaths.map((evidencePath) =>
    JSON.parse(readFileSync(coverageReportPath(evidencePath, runnerDirectories), 'utf8')),
  );
  for (const source of new Set(evidence.flatMap(Object.keys))) {
    const name = `gitnexus/${source}`;
    const file = files.get(name);
    if (!file) continue;
    const baseline = vitest[path.resolve(name)];
    if (!baseline || !file.seen) throw new Error(`Missing Vitest coverage for ${name}`);
    const reports = evidence.map((report) => report[source]).filter(Boolean);
    for (const report of reports) addLineHits(file, report);
    addBranchHits(file, baseline, reports, name);
  }
}

module.exports = { coverageReportPath, supplementConformanceCoverage };
