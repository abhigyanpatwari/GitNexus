import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { isMainThread } from 'node:worker_threads';

// Node preloads this module in each test process and in its worker threads.
// Workers must inherit their own test file's registry and embedding directory.
if (isMainThread && process.env.NODE_TEST_CONTEXT) {
  const home = mkdtempSync(path.join(process.env.GITNEXUS_HOME, 'suite-'));
  process.env.GITNEXUS_HOME = home;
  process.env.GITNEXUS_EMBEDDING_RUNTIME_DIR = path.join(home, 'embedding-runtime');
}
