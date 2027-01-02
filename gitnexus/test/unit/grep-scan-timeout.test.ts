import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { runGrepScanInWorker } from '../../src/server/grep-scan.js';

// Control delivery independently of worker startup and the scanner's own deadline.
const messages = new EventEmitter();
const terminate = vi.fn().mockResolvedValue(1);
vi.mock('node:worker_threads', () => ({
  Worker: class {
    on = messages.on.bind(messages);
    terminate = terminate;
  },
}));

it('keeps only the hits delivered before the parent grep deadline', async () => {
  vi.useFakeTimers();
  try {
    const hit = (line: number) => ({ filePath: 'hits.ts', line, text: 'needle' });
    const scan = runGrepScanInWorker({
      repoRoot: '.',
      filePaths: ['hits.ts'],
      pattern: 'needle',
      flags: '',
      limit: 3,
      deadlineMs: Date.now() + 100,
    });
    messages.emit('message', { type: 'progress', hit: hit(2) });
    vi.advanceTimersByTime(99);
    messages.emit('message', { type: 'progress', hit: hit(4) });
    expect(terminate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    const result = await scan;
    messages.emit('message', { type: 'progress', hit: hit(6) });
    messages.emit('message', { type: 'done', timedOut: false });
    messages.emit('exit', 1);

    expect(result).toEqual({ results: [hit(2), hit(4)], timedOut: true });
    expect(terminate).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
