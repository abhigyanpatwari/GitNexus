/**
 * Synthetic benchmark for scope-resolution. Builds a large in-memory
 * Python workspace and times runScopeResolution against it directly,
 * isolating the resolution cost from parse / heritage / pipeline
 * overhead.
 *
 * Usage: npm run build && npx tsx scripts/bench-scope-resolution.ts
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { generateId } from '../src/lib/utils.js';
import { createKnowledgeGraph } from '../src/core/graph/graph.js';
import { createSemanticModel } from '../src/core/ingestion/model/semantic-model.js';
import { mergeChunkResults } from '../src/core/ingestion/parsing-processor.js';
import { runScopeResolution } from '../src/core/ingestion/scope-resolution/pipeline/run.js';
import { pythonScopeResolver } from '../src/core/ingestion/languages/python/scope-resolver.js';
import type { ParseWorkerResult } from '../src/core/ingestion/workers/parse-worker.js';
import { parseFilesWithWorkers } from '../test/helpers/worker-parse.js';

const N_CLASSES = Number(process.env.BENCH_CLASSES ?? '60');
const N_USERS = Number(process.env.BENCH_USERS ?? '40');
const GROUPS_PER_USER = 30;
const ITERS = Number(process.env.BENCH_ITERS ?? '5');

function buildWorkspace(): { path: string; content: string }[] {
  const files: { path: string; content: string }[] = [];

  // Build N_CLASSES "model" files, each defining a class with a few methods.
  for (let i = 0; i < N_CLASSES; i++) {
    const lines: string[] = [];
    for (let j = 0; j < 5; j++) {
      lines.push(`class Model${i}_${j}:`);
      lines.push(`    name: str`);
      lines.push(`    def save(self) -> bool:`);
      lines.push(`        return True`);
      lines.push(`    def update(self, name: str) -> "Model${i}_${j}":`);
      lines.push(`        self.name = name`);
      lines.push(`        return self`);
      lines.push(`    def get_other(self) -> "Model${i}_${(j + 1) % 5}":`);
      lines.push(`        return Model${i}_${(j + 1) % 5}()`);
      lines.push('');
    }
    files.push({ path: `models/m${i}.py`, content: lines.join('\n') });
  }

  // Build N_USERS "user" files that import from a few model files
  // and exercise the receiver-bound dispatcher heavily.
  for (let u = 0; u < N_USERS; u++) {
    const targets = [u % N_CLASSES, (u + 1) % N_CLASSES, (u + 2) % N_CLASSES];
    const imports = targets
      .map((t) => `from models.m${t} import Model${t}_0, Model${t}_1, Model${t}_2`)
      .join('\n');
    const calls: string[] = [];
    for (let k = 0; k < GROUPS_PER_USER; k++) {
      const j = k % targets.length;
      const t = targets[j];
      calls.push(`    m${k} = Model${t}_${j}()`);
      calls.push(`    m${k}.save()`);
      calls.push(`    m${k}.update("x").save()`);
      calls.push(`    m${k}.get_other().save()`);
    }
    const content = `${imports}\n\ndef use_${u}() -> None:\n${calls.join('\n')}\n`;
    files.push({ path: `app/u${u}.py`, content });
  }

  return files;
}

function buildGraph(files: ReturnType<typeof buildWorkspace>, raw: ParseWorkerResult[]) {
  const graph = createKnowledgeGraph();
  const model = createSemanticModel();
  for (const file of files) {
    graph.addNode({
      id: generateId('File', file.path),
      label: 'File',
      properties: { name: path.basename(file.path), filePath: file.path },
    });
  }
  // Replay the worker output into a fresh symbol table and graph before each sample.
  const { parsedFiles } = mergeChunkResults(graph, model.symbols, structuredClone(raw));
  const preExtractedParsedFiles = new Map(parsedFiles.map((file) => [file.filePath, file]));
  assert.equal(preExtractedParsedFiles.size, files.length);
  return { graph, model, files, preExtractedParsedFiles };
}

async function main() {
  assert(Number.isSafeInteger(ITERS) && ITERS > 0, 'BENCH_ITERS must be a positive integer');
  const files = buildWorkspace();
  console.log(`bench: ${files.length} files (${N_CLASSES} models × 5 classes + ${N_USERS} users)`);
  console.log(`       × ${ITERS} iterations\n`);

  const raw: ParseWorkerResult[] = [];
  await parseFilesWithWorkers(files, { outRawResults: raw });
  const samples: number[] = [];
  const warmups = 2;
  for (let i = 0; i < warmups + ITERS; i++) {
    const input = buildGraph(files, raw);
    const start = process.hrtime.bigint();
    const stats = runScopeResolution(input, pythonScopeResolver);
    const end = process.hrtime.bigint();
    assert.equal(stats.filesProcessed, files.length);
    // Each group calls save three times, update once and get_other once.
    let methodCalls = 0;
    for (const edge of input.graph.iterRelationships()) {
      if (edge.type === 'CALLS' && edge.targetId.startsWith('Method:')) methodCalls++;
    }
    assert.equal(methodCalls, N_USERS * GROUPS_PER_USER * 5, 'resolved method calls');
    if (i < warmups) continue;
    const ms = Number(end - start) / 1_000_000;
    samples.push(ms);
    console.log(`  iter ${samples.length}: ${ms.toFixed(0)} ms`);
  }

  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  const min = samples[0];
  console.log(`\nmin: ${min.toFixed(0)} ms · median: ${median.toFixed(0)} ms`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
