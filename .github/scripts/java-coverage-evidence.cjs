const { readFileSync } = require('node:fs');
const path = require('node:path');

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

function addBranchHits(file, baseline, evidence, fileName) {
  const javaOutcomes = branchOutcomes(evidence);
  for (const [key, outcome] of branchOutcomes(baseline)) {
    if (!outcome || !file.branches.has(outcome.id)) continue;
    if (file.branches.get(outcome.id) !== outcome.hit) {
      throw new Error(`Disagreeing Vitest coverage counters for ${fileName}`);
    }
    if (javaOutcomes.get(key)?.hit) file.branches.set(outcome.id, true);
  }
}

function supplementJavaCoverage(files, vitestPath, javaPath) {
  const vitest = JSON.parse(readFileSync(vitestPath, 'utf8'));
  const java = JSON.parse(readFileSync(javaPath, 'utf8'));
  for (const [source, evidence] of Object.entries(java)) {
    const name = `gitnexus/${source}`;
    const file = files.get(name);
    if (!file) continue;
    const baseline = vitest[path.resolve(name)];
    if (!baseline || !file.seen) throw new Error(`Missing Vitest coverage for ${name}`);
    addLineHits(file, evidence);
    addBranchHits(file, baseline, evidence, name);
  }
}

module.exports = { supplementJavaCoverage };
