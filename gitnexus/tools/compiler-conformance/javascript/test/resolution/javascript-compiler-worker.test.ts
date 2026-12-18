import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createKnowledgeGraph } from '../../../../../dist/core/graph/graph.js';
import { getProviderForFile } from '../../../../../dist/core/ingestion/languages/index.js';
import { runChunkedParseAndResolve } from '../../../../../dist/core/ingestion/pipeline-phases/parse-impl.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { bundledParseWorker } from '../../../bundled-worker.mjs';

test('the bundled worker preserves JavaScript method results and call ranges', async () => {
  const directory = path.resolve(
    import.meta.dirname,
    '../../../../../test/fixtures/compiler-conformance/javascript-override-results',
  );
  const file = 'chains.js';
  const source = readFileSync(path.join(directory, file), 'utf8');
  const provider = getProviderForFile(file);
  assert.ok(provider);
  const direct = extractParsedFile(provider, source, file);
  assert.ok(direct);
  const captureSideChannel = provider.collectCaptureSideChannel?.(file);
  const output = await runChunkedParseAndResolve(
    createKnowledgeGraph(),
    [{ path: file, size: Buffer.byteLength(source) }],
    [file],
    1,
    directory,
    Date.now(),
    () => {},
    { parseWorkerUrl: bundledParseWorker, workerPoolSize: 1 },
  );
  assert.equal(output.usedWorkerPool, true);
  assert.equal(output.reparsedFileCount, 1);
  assert.deepEqual(output.scopeExtractionFailures, []);
  assert.deepEqual(output.parsedFiles, [{ ...direct, captureSideChannel }]);
});
