// Convert conformance-run V8 counters with the same AST mapper as Vitest.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mergeScriptCovs } from '@bcoe/v8-coverage';
import remap from 'ast-v8-to-istanbul';
import { parseAstAsync } from 'vitest/node';
import { gitExecutable } from '../../../.github/scripts/git-executable.cjs';

const [rawDirectory, output, workerOption] = process.argv.slice(2);
const requireBundle = workerOption === '--require-bundled-worker';
const changed = new Set(
  execFileSync(
    gitExecutable,
    [
      'diff',
      '--name-only',
      '--relative',
      '--diff-filter=AMRT',
      '-z',
      'HEAD^1',
      'HEAD',
      '--',
      'src',
    ],
    { encoding: 'utf8' },
  )
    .split('\0')
    .filter((source) => source.endsWith('.ts') && !source.endsWith('.d.ts')),
);
const bundle = pathToFileURL(
  path.resolve('dist/core/ingestion/workers/parse-worker.bundled.js'),
).href;
const fallbackWorkers = [
  new URL('parse-worker.js', bundle).href,
  pathToFileURL(path.resolve('src/core/ingestion/workers/parse-worker.ts')).href,
];
const scripts = new Map(
  Array.from(changed, (source) => [
    pathToFileURL(path.resolve('dist', source.slice(4, -3) + '.js')).href,
    [],
  ]),
);
if (changed.size) scripts.set(bundle, []);

function recordScript(script) {
  const records = scripts.get(script.url);
  if (!records) return;
  records.push(script);
  // A large fixture corpus has hundreds of workers loading the same bundle.
  if (records.length === 16) records.splice(0, records.length, mergeScriptCovs(records));
}

function collectScripts(directory) {
  let workerCount = 0;
  for (const file of readdirSync(directory)) {
    if (!file.endsWith('.json')) continue;
    const { result } = JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
    if (/-[1-9]\d*\.json$/u.test(file) && ranBundledWorker(result)) workerCount++;
    result.forEach(recordScript);
  }
  return workerCount;
}

function ranBundledWorker(scriptsInThread) {
  const executed = new Set(
    scriptsInThread.filter((script) => script.functions[0]?.ranges[0]?.count > 0).map((s) => s.url),
  );
  const fallback = fallbackWorkers.find((url) => executed.has(url));
  if (requireBundle && fallback)
    throw new Error(`Worker thread executed an unbundled parse worker: ${fallback}`);
  return executed.has(bundle);
}

function sourceMapFor(compiled, code) {
  const mapPath = compiled + '.map';
  const map = existsSync(mapPath) && JSON.parse(readFileSync(mapPath, 'utf8'));
  if (code.includes('/_shared/index.js') && pathToFileURL(compiled).href !== bundle) {
    // Older builds rewrote the import after emitting the map.
    if (map?.x_gitnexus_generated_sha256 !== createHash('sha256').update(code).digest('hex')) {
      if (requireBundle) throw new Error(`Stale packaged import source map: ${compiled}`);
      return;
    }
  }
  if (!map) throw new Error(`Missing source map: ${mapPath}`);
  return map;
}

async function evidenceFor(url, records) {
  if (!records.length) return {};
  const compiled = fileURLToPath(url);
  const code = readFileSync(compiled, 'utf8');
  const sourceMap = sourceMapFor(compiled, code);
  if (!sourceMap) return {};
  const data = await remap({
    code,
    sourceMap,
    ast: await parseAstAsync(code),
    coverage: mergeScriptCovs(records),
  });
  const result = {};
  for (const [file, counters] of Object.entries(data)) {
    const source = path.relative(process.cwd(), file).split(path.sep).join('/');
    if (changed.has(source)) result[source] = counters;
  }
  if (url !== bundle && !Object.keys(result).length)
    throw new Error(`Missing remapped source for ${compiled}`);
  return result;
}

// The same source can run in a standalone module and inside the worker.
function addEvidence(report, source, { statementMap, s, branchMap, b }) {
  const target = (report[source] ??= { statementMap: {}, s: {}, branchMap: {}, b: {} });
  for (const [id, location] of Object.entries(statementMap)) {
    const key = JSON.stringify(location);
    target.statementMap[key] = location;
    target.s[key] = (target.s[key] ?? 0) + s[id];
  }
  // Bundling can move or erase end columns. Match the branch kind and every
  // ordered start, as the gate does for each outcome. Preserve repeats within
  // a single module so the gate can still reject ambiguous source positions.
  const occurrences = new Map();
  for (const [id, branch] of Object.entries(branchMap)) {
    const starts = branch.locations.map((location) => location?.start);
    const signature = JSON.stringify([branch.type, branch.loc?.start, starts]);
    const occurrence = occurrences.get(signature) ?? 0;
    occurrences.set(signature, occurrence + 1);
    const key = signature + ':' + occurrence;
    target.branchMap[key] ??= branch;
    const previous = target.b[key];
    target.b[key] = b[id].map((hits, index) => hits + (previous?.[index] ?? 0));
  }
}

const workers = requireBundle || changed.size ? collectScripts(rawDirectory) : 0;
if (requireBundle && !workers)
  throw new Error('No worker thread executed the packaged parse-worker.bundled.js');
if (workers) console.log(`Packaged parse worker: ${bundle} (${workers} worker coverage records)`);
const reports = await Promise.all(
  Array.from(scripts, ([url, records]) => evidenceFor(url, records)),
);
const report = {};
for (const entries of reports) {
  for (const [source, evidence] of Object.entries(entries)) addEvidence(report, source, evidence);
}
mkdirSync(path.dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(report) + '\n');
