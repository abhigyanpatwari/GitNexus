import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { lstat } from 'node:fs/promises';
import { transferableAbortSignal } from 'node:util';
import type { HistoryJob, searchHistory, syncHistory } from './commit-store.js';

export const HISTORY_FILE = 'commit-history.sqlite';
type SyncResult = Awaited<ReturnType<typeof syncHistory>>;
type SearchResult = ReturnType<typeof searchHistory>;

export async function runHistoryJob<T extends HistoryJob>(
  job: T,
  signal?: AbortSignal,
): Promise<T['kind'] extends 'index' ? SyncResult : SearchResult> {
  const stat = await lstat(job.file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
  if (stat && !stat.isFile()) throw new Error('Expected a regular history database');
  if (!stat && job.kind === 'search') throw new Error('History not indexed');
  // Node can also execute this dependency-free worker directly in source checkouts.
  const entry = import.meta.url.endsWith('.ts') ? './commit-store.ts' : './commit-store.js';
  signal?.throwIfAborted();
  // Let the worker stop Git and close its SQLite transaction before returning.
  const cancel = signal && transferableAbortSignal(signal);
  const worker = new Worker(new URL(entry, import.meta.url), {
    workerData: { historyJob: job, signal: cancel },
    transferList: cancel ? [cancel] : [],
  });
  return new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) =>
      reject(new Error('History worker exited without a result: ' + code)),
    );
  });
}

export async function indexCommitMessages(
  storagePath: string,
  cwd: string,
  branch: string | undefined,
  log: (message: string) => void,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  try {
    const { getStoragePaths, loadMeta } = await import('../../storage/repo-manager.js');
    const dir = path.dirname(getStoragePaths(cwd, branch, storagePath).metaPath);
    const tip = (await loadMeta(dir))?.lastCommit;
    if (!tip) {
      log('Skipping commit messages: no Git commit available.');
      return;
    }
    const { added, removed } = await runHistoryJob(
      {
        kind: 'index',
        file: path.join(dir, HISTORY_FILE),
        cwd,
        tip,
      },
      signal,
    );
    signal?.throwIfAborted();
    log(`Commit messages: ${added} added, ${removed} removed.`);
  } catch (e) {
    signal?.throwIfAborted();
    log('Commit history unavailable. Retry with --index-commits. ' + (e as Error).message);
  }
}
