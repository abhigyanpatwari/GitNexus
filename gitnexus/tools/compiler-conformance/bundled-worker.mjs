import assert from 'node:assert/strict';
import { resolveParseCacheIdentity } from '../../dist/core/parse-cache-identity.js';
import { resolveParseWorkerUrl } from '../../dist/core/ingestion/workers/worker-entry.js';

const parseImplementation = new URL(
  '../../dist/core/ingestion/pipeline-phases/parse-impl.js',
  import.meta.url,
);
export const bundledParseWorker = resolveParseWorkerUrl(parseImplementation.href);
if (!bundledParseWorker.pathname.endsWith('/parse-worker.bundled.js')) {
  throw new Error(
    `Build the packaged parse worker before conformance. Selected ${bundledParseWorker.href}`,
  );
}

export async function runtimeParseIdentity() {
  const artifact = new URL('../../dist/core/run-analyze.js', import.meta.url);
  const result = resolveParseCacheIdentity(artifact.href);
  assert.ok(result.ok, result.reason);
  assert.equal(result.workerUrl.href, bundledParseWorker.href);
  return result.identity;
}
