import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { settledFileState } from '../../../lib/settled-file-state.js';

const receiptPrefix = Buffer.from('// gitnexus-worker-receipt ');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// One analysis selects its worker several times. After a full check, compare the file
// states from that check instead of reading every input again.
type FileStates = ReadonlyMap<string, string | undefined>;
const verified = new Map<string, FileStates>();

const unchanged = (states: FileStates, now: number): boolean =>
  [...states].every(
    ([file, state]) => state !== undefined && settledFileState(file, now) === state,
  );

function currentBundle(bundle: URL): boolean {
  if (!existsSync(bundle)) return false;
  const bundlePath = fileURLToPath(bundle);
  const started = Date.now();
  const known = verified.get(bundlePath);
  if (known && unchanged(known, started)) return true;
  verified.delete(bundlePath);
  const states = new Map<string, string | undefined>();
  const read = (file: string): Buffer => {
    states.set(file, settledFileState(file, started));
    return readFileSync(file);
  };
  try {
    const contents = read(bundlePath);
    const marker = contents.lastIndexOf(receiptPrefix);
    if (marker < 1 || contents[marker - 1] !== 10) return false;
    const receipt = JSON.parse(contents.subarray(marker + receiptPrefix.length).toString('utf8'));
    if (digest(contents.subarray(0, marker)) !== receipt.bundle) return false;
    if (!Object.hasOwn(receipt.inputs, 'core/ingestion/workers/parse-worker.js')) return false;

    const dist = path.resolve(path.dirname(bundlePath), '../../..');
    const current = Object.entries(receipt.inputs).every(([name, hash]) => {
      if (name.includes('\\') || path.isAbsolute(name)) return false;
      if (name.split('/').some((part) => !part || part === '.' || part === '..')) return false;
      return digest(read(path.join(dist, name))) === hash;
    });
    if (current && unchanged(states, started)) verified.set(bundlePath, states);
    return current;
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
