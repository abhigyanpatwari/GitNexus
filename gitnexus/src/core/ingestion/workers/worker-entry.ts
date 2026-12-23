import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const receiptPrefix = Buffer.from('// gitnexus-worker-receipt ');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// One analysis selects its worker several times. After a full check, compare file
// states instead of reading every input again.
const verified = new Map<string, { inputs: readonly string[]; states: string }>();
// A write inside one filesystem timestamp tick can keep the old state.
const SETTLED_MS = 2_000;

/** The state of each file, or undefined if one can have changed since the check started. */
function settledStates(files: readonly string[], started: number): string | undefined {
  const newest = BigInt(started - SETTLED_MS) * 1_000_000n;
  const states: string[] = [];
  for (const file of files) {
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
    if (mtimeNs > newest || ctimeNs > newest) return undefined;
    states.push(`${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`);
  }
  return states.join('\n');
}

function currentBundle(bundle: URL): boolean {
  if (!existsSync(bundle)) return false;
  const bundlePath = fileURLToPath(bundle);
  const started = Date.now();
  try {
    const known = verified.get(bundlePath);
    if (known) {
      if (settledStates(known.inputs, started) === known.states) return true;
      verified.delete(bundlePath);
    }
    const contents = readFileSync(bundle);
    const marker = contents.lastIndexOf(receiptPrefix);
    if (marker < 1 || contents[marker - 1] !== 10) return false;
    const receipt = JSON.parse(contents.subarray(marker + receiptPrefix.length).toString('utf8'));
    if (digest(contents.subarray(0, marker)) !== receipt.bundle) return false;
    if (!Object.hasOwn(receipt.inputs, 'core/ingestion/workers/parse-worker.js')) return false;

    const dist = path.resolve(path.dirname(bundlePath), '../../..');
    const current = Object.entries(receipt.inputs).every(([name, hash]) => {
      if (name.includes('\\') || path.isAbsolute(name)) return false;
      if (name.split('/').some((part) => !part || part === '.' || part === '..')) return false;
      return digest(readFileSync(path.join(dist, name))) === hash;
    });
    if (!current) return false;
    const inputs = [
      bundlePath,
      ...Object.keys(receipt.inputs).map((name) => path.join(dist, name)),
    ];
    const states = settledStates(inputs, started);
    if (states !== undefined) verified.set(bundlePath, { inputs, states });
    return true;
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
