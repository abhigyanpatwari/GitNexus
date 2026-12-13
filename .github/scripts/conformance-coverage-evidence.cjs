const { readFileSync, realpathSync } = require('node:fs');
const path = require('node:path');

function isInside(root, file) {
  const relative = path.relative(root, file);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function resolveReportPath(argument, required = true) {
  const roots = [process.cwd()];
  if (process.env.RUNNER_TEMP) roots.push(path.resolve(process.env.RUNNER_TEMP));
  const file = path.resolve(argument);
  const outside = () =>
    new Error(`Coverage report outside the checkout or RUNNER_TEMP: ${argument}`);
  if (!roots.some((root) => isInside(root, file))) throw outside();
  // A report or one of its parent directories may be a symlink.
  let canonical;
  try {
    canonical = realpathSync.native(file);
  } catch (error) {
    // CI also passes artifact paths for packages that did not run.
    if (!required && error.code === 'ENOENT') return;
    throw error;
  }
  if (!roots.some((root) => isInside(realpathSync.native(root), canonical))) throw outside();
  return canonical;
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
  const vitest = JSON.parse(readFileSync(resolveReportPath(vitestPath), 'utf8'));
  const evidence = evidencePaths.map((evidencePath) =>
    JSON.parse(readFileSync(resolveReportPath(evidencePath), 'utf8')),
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

module.exports = { resolveReportPath, supplementConformanceCoverage };
