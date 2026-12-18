/**
 * Finalize phase inside real ingestion (#946): small (~100), medium (~1,000)
 * and large (~10,000 file) generated workloads.
 *
 * Every sample runs in a fresh process: real worker parsing (one worker), then
 * the production scope-resolution pass with `PROF_SCOPE_RESOLUTION=1`, whose
 * own sub-phase timings (extract / finalize / propagate / resolve / emit) are
 * captured from the logger. Nothing in the analyzer is patched or re-timed.
 *
 * Run from `gitnexus/` after `npm run build`:
 *
 *   node --import tsx bench/finalize-phase/pipeline.mts --check --output /tmp/finalize.json
 *   node --import tsx bench/finalize-phase/pipeline.mts --baseline /tmp/finalize-main.json
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { SupportedLanguages } from 'gitnexus-shared';
import { SCOPE_RESOLVERS } from '../../src/core/ingestion/scope-resolution/pipeline/registry.js';
import { runScopeResolution } from '../../src/core/ingestion/scope-resolution/pipeline/run.js';
import { configureLoggerSink, MemoryWritable } from '../../src/core/logger.js';
import { generateId } from '../../src/lib/utils.js';
import { parseFilesWithWorkers } from '../../test/helpers/worker-parse.js';
import { corpus } from '../scope-resolution/corpus.mjs';
import {
  compareRuns,
  finalizeShareVerdict,
  parseProfLine,
  summarizePipeline,
} from './analysis.mjs';

const MARKER = 'FINALIZE_BENCH_RESULT ';
/** The workload size #946 states its acceptance criterion against. */
const MEDIUM_SIZE = 1000;
const digest = (rows: string[]) =>
  createHash('sha256').update(rows.sort().join('\n')).digest('hex');
/** Sources that decide what is generated and measured; hashed as the harness revision. */
const HARNESS_FILES = ['pipeline.mts', 'analysis.mjs', '../scope-resolution/corpus.mts'];

/**
 * The harness revision (a content hash, so it also identifies a harness copied
 * onto a pinned-main checkout) and the analyzer revision (git HEAD, plus
 * whether analyzer sources have uncommitted changes).
 */
function revisions() {
  const hash = createHash('sha256');
  for (const file of HARNESS_FILES) {
    hash.update(`${file}\0`).update(readFileSync(new URL(file, import.meta.url)));
  }
  const git = (...gitArgs: string[]) => {
    const result = spawnSync('git', gitArgs, {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      encoding: 'utf8',
    });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const head = git('rev-parse', 'HEAD');
  const status = git('status', '--porcelain', '--', 'src', '../gitnexus-shared/src');
  return {
    harness: hash.digest('hex'),
    analyzer: head,
    analyzerDirty: head === null || status === null ? null : status.length > 0,
  };
}

async function sample(language: SupportedLanguages, count: number, methods: number) {
  const { files, config } = corpus(language, count, methods);
  const dir = mkdtempSync(join(tmpdir(), 'gitnexus-finalize-bench-'));
  const sink = new MemoryWritable();
  const restoreLogger = configureLoggerSink({ destination: sink, level: 'warn' });
  try {
    for (const file of [...files, ...config]) {
      mkdirSync(dirname(join(dir, file.path)), { recursive: true });
      writeFileSync(join(dir, file.path), file.content);
    }
    const resolver = SCOPE_RESOLVERS.get(language);
    assert.ok(resolver, `No scope resolver registered for ${language}`);
    const resolutionConfig = await resolver.loadResolutionConfig?.(dir);

    const parseStarted = performance.now();
    const { graph, model, data } = await parseFilesWithWorkers(files, { poolSize: 1 });
    // The normal pipeline adds File nodes during structure processing, before
    // parsing; the worker helper only supplies symbol nodes.
    for (const file of files) {
      graph.addNode({
        id: generateId('File', file.path),
        label: 'File',
        properties: { name: basename(file.path), filePath: file.path },
      });
    }
    const parseMs = performance.now() - parseStarted;
    const edgesBefore = graph.relationshipCount;

    runScopeResolution(
      {
        graph,
        model,
        files,
        resolutionConfig,
        preExtractedParsedFiles: new Map(data.parsedFiles.map((file) => [file.filePath, file])),
      },
      resolver,
    );
    const peakRssBytes = process.resourceUsage().maxRSS * 1024;

    const profs = sink
      .records()
      .map((record) => parseProfLine(String(record.msg)))
      .filter((prof) => prof !== null);
    assert.equal(profs.length, 1, `${language}/${count}: expected one scope-resolution PROF line`);
    const [prof] = profs;
    assert.equal(prof.files, files.length, `${language}/${count}: PROF file count differs`);

    const nodes = [...graph.iterNodes()].map((node) =>
      JSON.stringify([node.id, node.label, node.properties.name, node.properties.filePath]),
    );
    const edges = [...graph.iterRelationships()].map((edge) =>
      JSON.stringify([edge.sourceId, edge.targetId, edge.type, edge.confidence, edge.reason]),
    );
    return {
      language,
      files: files.length,
      methodsPerEntity: methods,
      // The generated input, so a baseline of another corpus is rejected
      // rather than compared.
      workloadFingerprint: digest(
        [...files, ...config].map((file) => JSON.stringify([file.path, file.content])),
      ),
      parseMs,
      prof,
      peakRssBytes,
      nodes: graph.nodeCount,
      edges: graph.relationshipCount,
      emittedEdges: graph.relationshipCount - edgesBefore,
      fingerprint: digest([...nodes, ...edges]),
    };
  } finally {
    restoreLogger();
    rmSync(dir, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
if (args[0] === '--worker') {
  const result = await sample(args[1] as SupportedLanguages, Number(args[2]), Number(args[3]));
  console.log(MARKER + JSON.stringify(result));
} else {
  const value = (flag: string, fallback: string) => {
    const index = args.indexOf(flag);
    return index < 0 ? fallback : args[index + 1];
  };
  const language = value('--language', SupportedLanguages.TypeScript) as SupportedLanguages;
  assert.ok(SCOPE_RESOLVERS.has(language), `No scope resolver for ${language}`);
  const sizes = value('--sizes', '100,1000,10000').split(',').map(Number);
  const repetitions = Number(value('--repetitions', '3'));
  const methods = Number(value('--methods', '20'));
  const output = value('--output', '');
  const baselinePath = value('--baseline', '');
  const check = args.includes('--check');
  assert.ok(
    [...sizes, repetitions, methods].every((n) => Number.isSafeInteger(n) && n >= 1),
    'Sizes, repetitions and methods must be positive integers',
  );
  // Fail before running anything: a --check that skipped the acceptance
  // criterion would otherwise exit 0 and read as a pass.
  assert.ok(
    !check || sizes.includes(MEDIUM_SIZE),
    `--check evaluates the #946 criterion on the ${MEDIUM_SIZE}-entity workload; include it in --sizes`,
  );

  const summaries = [];
  for (const count of sizes) {
    const samples = [];
    for (let trial = 0; trial < repetitions; trial++) {
      const child = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          fileURLToPath(import.meta.url),
          '--worker',
          language,
          String(count),
          String(methods),
        ],
        {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
          env: { ...process.env, PROF_SCOPE_RESOLUTION: '1', GITNEXUS_LOG_LEVEL: 'warn' },
        },
      );
      const line = child.stdout?.split('\n').find((row) => row.startsWith(MARKER));
      if (child.status !== 0 || line === undefined) {
        throw new Error(
          `${language}/${count}: ${child.stderr || child.error?.message || `exit ${child.status}`}`,
        );
      }
      samples.push(JSON.parse(line.slice(MARKER.length)));
    }
    const summary = { size: count, ...summarizePipeline(samples) };
    summaries.push(summary);
    console.error(
      `${language} files=${summary.files} parse=${summary.parseMs.toFixed(0)}ms ` +
        `finalize=${summary.finalizeMs}ms (${((summary.finalizeShareOfParse ?? 0) * 100).toFixed(1)}% of parse) ` +
        `resolution=${summary.resolutionMs}ms rss=${(summary.peakRssBytes / 2 ** 20).toFixed(0)}MiB ` +
        `edges/s=${summary.edgesPerSecond?.toFixed(0) ?? 'n/a'}`,
    );
  }

  const medium = summaries.find((summary) => summary.size === MEDIUM_SIZE);
  const acceptance = medium === undefined ? null : finalizeShareVerdict(medium);
  const run = { revisions: revisions(), summaries };
  const baseline = baselinePath ? JSON.parse(readFileSync(baselinePath, 'utf8')) : null;
  // Throws, before any delta is reported, when the baseline has another
  // workload or lacks a row for one of the candidate sizes.
  const comparison = baseline === null ? null : compareRuns(baseline, run);
  if (comparison?.harnessChanged) {
    console.error(
      'Baseline was measured with a different harness revision; deltas may not be comparable.',
    );
  }

  const json = JSON.stringify(
    {
      benchmark: 'finalize-phase/pipeline',
      language,
      methodsPerEntity: methods,
      repetitions,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      revisions: run.revisions,
      summaries,
      acceptance,
      comparison,
    },
    null,
    2,
  );
  if (output) writeFileSync(output, `${json}\n`);
  console.log(json);
  if (check && acceptance !== null && !acceptance.pass) {
    console.error(
      `Finalize is ${((acceptance.share ?? 0) * 100).toFixed(1)}% of parse time on the ` +
        `${MEDIUM_SIZE}-entity workload (limit ${acceptance.limit * 100}%).`,
    );
    process.exit(1);
  }
}
