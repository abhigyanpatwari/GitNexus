import { bundledParseWorker } from '../../bundled-worker.mjs';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createKnowledgeGraph } from '../../../../dist/core/graph/graph.js';
import { goScopeResolver } from '../../../../dist/core/ingestion/languages/go/scope-resolver.js';
import { createSemanticModel } from '../../../../dist/core/ingestion/model/semantic-model.js';
import { processParsing } from '../../../../dist/core/ingestion/parsing-processor.js';
import { runScopeResolution } from '../../../../dist/core/ingestion/scope-resolution/pipeline/run.js';
import { createWorkerPool } from '../../../../dist/core/ingestion/workers/worker-pool.js';
import { runInSequence } from '../../../../test/helpers/run-in-sequence.mjs';
import { runGoOracle } from '../go-report.mjs';

function parserFor(t) {
  const pool = createWorkerPool(bundledParseWorker, 1);
  t.after(() => pool.terminate());
  return pool;
}

test('a partial structure graph publishes a compiler-selected method pair only when both endpoints exist', async (t) => {
  const project = fileURLToPath(
    new URL('../../../../test/fixtures/compiler-conformance/go-runtime-dispatch/', import.meta.url),
  );
  const pairs = runGoOracle(project)
    .methodImpls.filter((pair) => pair.from.startsWith('generic/'))
    .map(({ from, to }) => [from.split('#')[0], to.split('#')[0]]);
  assert.deepEqual(pairs, [['generic/string_validator.go', 'generic/validator.go']]);
  const files = globSync('generic/*.go', { cwd: project }).map((file) => ({
    path: file.replaceAll('\\', '/'),
    content: readFileSync(path.join(project, file), 'utf8'),
  }));
  const pool = parserFor(t);

  await runInSequence([undefined, ...pairs[0]], async (missing) => {
    const graph = createKnowledgeGraph();
    const model = createSemanticModel();
    const structure = files.filter((file) => file.path !== missing);
    const data = await processParsing(graph, structure, model.symbols, pool);
    const preExtractedParsedFiles = new Map(data.parsedFiles.map((file) => [file.filePath, file]));
    runScopeResolution({ graph, model, files, preExtractedParsedFiles }, goScopeResolver);
    const published = Array.from(graph.iterRelationshipsByType('METHOD_IMPLEMENTS'), (edge) =>
      [edge.sourceId, edge.targetId].map((id) => {
        const node = graph.getNode(id);
        assert.ok(node, `Missing method endpoint ${id}`);
        return node.properties.filePath;
      }),
    );
    assert.deepEqual(published, missing === undefined ? pairs : []);
  });
});

test('a cached caller without its source cannot prove a numeric conversion receiver', async (t) => {
  const project = fileURLToPath(
    new URL(
      '../../../../test/fixtures/compiler-conformance/go-conversion-operands/',
      import.meta.url,
    ),
  );
  const callers = new Set(['FromImported', 'FromMaximum']);
  const oracle = runGoOracle(project);
  const names = new Map(oracle.declarations.map((def) => [def.id, def.name]));
  const expected = oracle.edges
    .filter((edge) => edge.kind === 'call' && callers.has(names.get(edge.from)))
    .map((edge) => [names.get(edge.from), names.get(edge.to)]);
  assert.deepEqual(expected, [
    ['FromImported', 'Value'],
    ['FromMaximum', 'Value'],
  ]);

  const pool = parserFor(t);
  const files = ['ops.go', 'numeric/value.go'].map((file) => ({
    path: file,
    content: readFileSync(path.join(project, file), 'utf8'),
  }));
  const resolutionConfig = await goScopeResolver.loadResolutionConfig(project);
  await runInSequence([false, true], async (cached) => {
    const graph = createKnowledgeGraph();
    const model = createSemanticModel();
    const data = await processParsing(graph, files, model.symbols, pool);
    const preExtractedParsedFiles = new Map(data.parsedFiles.map((file) => [file.filePath, file]));
    const callerInputs = files.map((file) =>
      cached && file.path === 'ops.go' ? { ...file, content: '' } : file,
    );
    runScopeResolution(
      { graph, model, files: callerInputs, preExtractedParsedFiles, resolutionConfig },
      goScopeResolver,
    );
    const actual = Array.from(graph.iterRelationshipsByType('CALLS'), (edge) =>
      [edge.sourceId, edge.targetId].map((id) => graph.getNode(id)?.properties.name),
    ).filter(([caller]) => callers.has(caller));
    assert.deepEqual(actual, cached ? [] : expected);
  });
});
