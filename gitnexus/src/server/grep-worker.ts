import { parentPort, workerData } from 'node:worker_threads';
import type { GrepScanInput } from './grep-scan.js';

if (!parentPort) {
  throw new Error('grep-worker must run as a worker_threads worker');
}

const { scanGrepFiles } = await import('./grep-scan.js');

const port = parentPort;
const input = workerData as GrepScanInput;
const { timedOut } = await scanGrepFiles(input, (hit) => {
  port.postMessage({ type: 'progress', hit });
});
port.postMessage({ type: 'done', timedOut });
