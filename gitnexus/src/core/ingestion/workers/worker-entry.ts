import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const receiptPrefix = Buffer.from('// gitnexus-worker-receipt ');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function currentBundle(bundle: URL): boolean {
  if (!existsSync(bundle)) return false;
  try {
    const contents = readFileSync(bundle);
    const marker = contents.lastIndexOf(receiptPrefix);
    if (marker < 1 || contents[marker - 1] !== 10) return false;
    const receipt = JSON.parse(contents.subarray(marker + receiptPrefix.length).toString('utf8'));
    if (digest(contents.subarray(0, marker)) !== receipt.bundle) return false;
    if (!Object.hasOwn(receipt.inputs, 'core/ingestion/workers/parse-worker.js')) return false;

    const dist = path.resolve(path.dirname(fileURLToPath(bundle)), '../../..');
    return Object.entries(receipt.inputs).every(([name, hash]) => {
      if (!name.endsWith('.js') || name.includes('\\') || path.isAbsolute(name)) return false;
      if (name.split('/').some((part) => !part || part === '.' || part === '..')) return false;
      return digest(readFileSync(path.join(dist, name))) === hash;
    });
  } catch {
    // Partial installs, missing inputs and old bundles use the adjacent compiled graph.
    return false;
  }
}

/** Select the parse worker without evaluating it or loading native bindings. */
export function resolveParseWorkerUrl(parseImplModuleUrl: string, workerUrlForTest?: URL): URL {
  if (workerUrlForTest) return workerUrlForTest;
  // Bundled single-file worker: esbuild output produced at build time. One module
  // load per worker thread instead of re-linking the whole unbundled module graph
  // in every isolate (measured: ~2.0s -> ~0.25s per worker).
  const bundledWorker = new URL('../workers/parse-worker.bundled.js', parseImplModuleUrl);
  if (currentBundle(bundledWorker)) return bundledWorker;
  const adjacentWorker = new URL('../workers/parse-worker.js', parseImplModuleUrl);
  if (existsSync(fileURLToPath(adjacentWorker))) return adjacentWorker;

  // Source execution uses the compiled worker because worker threads cannot
  // inherit the source transform used by Vitest/the parent entry point.
  const distWorker = path.resolve(
    fileURLToPath(new URL('.', parseImplModuleUrl)),
    '../../../../dist/core/ingestion/workers/parse-worker.js',
  );
  return existsSync(distWorker) ? pathToFileURL(distWorker) : adjacentWorker;
}
