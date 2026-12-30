// Commit messages have a different lifetime and ranking unit from code symbols.
// Keep them in the selected checkout's metadata directory, never the shared graph.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

export interface CommitHit {
  hash: string;
  subject: string;
  score: number;
}

// Rows are immutable by hash. Both insertion and deletion update FTS in the same transaction.
const schema = `
CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id=1), tip TEXT, boundary TEXT);
CREATE TABLE IF NOT EXISTS commits (
  id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, subject TEXT, title_terms TEXT, body_terms TEXT
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages USING fts5(
  title_terms, body_terms, content='commits', content_rowid='id'
);
CREATE TRIGGER IF NOT EXISTS add_message AFTER INSERT ON commits BEGIN
  INSERT INTO messages(rowid,title_terms,body_terms) VALUES(new.id,new.title_terms,new.body_terms);
END;
CREATE TRIGGER IF NOT EXISTS remove_message AFTER DELETE ON commits BEGIN
  INSERT INTO messages(messages,rowid,title_terms,body_terms)
    VALUES('delete',old.id,old.title_terms,old.body_terms);
END;`;

// Use identical token boundaries on both sides of MATCH. Quoted Han runs
// preserve character order, including two-character searches within longer runs.
function tokenize(s: string) {
  return s
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .replace(/\p{Script=Han}/gu, ' $& ')
    .replace(/\s+/gu, ' ')
    .trim();
}

const gitOptions = {
  windowsHide: true,
  env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
};
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    ...gitOptions,
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function shallowBoundary(cwd: string) {
  if (git(cwd, 'rev-parse', '--is-shallow-repository') !== 'true') return '';
  const file = git(cwd, 'rev-parse', '--git-path', 'shallow');
  return createHash('sha256')
    .update(readFileSync(path.resolve(cwd, file)))
    .digest('hex');
}

// Fields can span arbitrary stream chunks. Never buffer an entire git log.
async function streamGit(
  cwd: string,
  args: string[],
  signal: AbortSignal | undefined,
  consume: (field: string) => void,
) {
  signal?.throwIfAborted();
  const child = spawn('git', args, {
    ...gitOptions,
    cwd,
    signal,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const done = new Promise<boolean>((resolve) => {
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
  let pending = '';
  try {
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      signal?.throwIfAborted();
      const parts = (pending + chunk).split('\0');
      pending = parts.pop() ?? '';
      for (const part of parts) consume(part);
    }
    const complete = await done;
    signal?.throwIfAborted();
    if (!complete || pending) throw new Error('Incomplete Git history stream');
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

function state(db: DatabaseSync) {
  return db.prepare('SELECT tip,boundary FROM state').get() as
    | { tip: string; boundary: string }
    | undefined;
}

const logArgs = ['log', '-z', '--no-show-signature', '--no-notes', '--no-color', '--no-patch'];
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

async function applyDelta(
  db: DatabaseSync,
  cwd: string,
  tip: string,
  previous?: string,
  signal?: AbortSignal,
) {
  // Two revision ranges handle merges and rewritten branches without enumerating
  // the common history. On a fast-forward, tip..previous is empty.
  const remove = db.prepare('DELETE FROM commits WHERE hash=?');
  let removed = 0;
  let added = 0;
  if (previous) {
    await streamGit(
      cwd,
      [...logArgs, '--format=%H', tip + '..' + previous, '--'],
      signal,
      (hash) => {
        if (!oid.test(hash)) throw new Error('Invalid Git object ID');
        removed += Number(remove.run(hash).changes);
      },
    );
  } else {
    removed = Number(db.prepare('DELETE FROM commits').run().changes);
  }
  const insert = db.prepare(
    'INSERT INTO commits(hash,subject,title_terms,body_terms) VALUES(?,?,?,?)',
  );
  const fields: string[] = [];
  await streamGit(
    cwd,
    [
      ...logArgs,
      '--encoding=UTF-8',
      '--format=%H%x00%s%x00%b',
      previous ? previous + '..' + tip : tip,
      '--',
    ],
    signal,
    (field) => {
      fields.push(field);
      if (fields.length !== 3) return;
      const [hash, subject, body] = fields;
      if (!oid.test(hash)) throw new Error('Invalid Git object ID');
      insert.run(hash, subject, tokenize(subject), tokenize(body));
      added++;
      fields.length = 0;
    },
  );
  if (fields.length) throw new Error('Incomplete Git commit');
  return { added, removed };
}

function stillAvailable(cwd: string, hash: string) {
  if (!oid.test(hash)) return false;
  try {
    return git(cwd, 'cat-file', '-t', hash) === 'commit';
  } catch {
    return false;
  }
}

export async function syncHistory(file: string, cwd: string, tip: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!oid.test(tip)) throw new Error('Expected a Git commit');
  const db = new DatabaseSync(file);
  try {
    // Existing MCP readers can finish on their snapshot while we publish the next tip.
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; BEGIN IMMEDIATE');
    db.exec(schema);
    const old = state(db);
    const boundary = shallowBoundary(cwd);
    const sameBoundary = old && old.boundary === boundary;
    if (sameBoundary && old.tip === tip) {
      db.exec('COMMIT');
      return { added: 0, removed: 0 };
    }
    const from = sameBoundary && stillAvailable(cwd, old.tip) ? old.tip : undefined;
    const delta = await applyDelta(db, cwd, tip, from, signal);
    signal?.throwIfAborted();
    if (shallowBoundary(cwd) !== boundary || git(cwd, 'rev-parse', 'HEAD') !== tip)
      throw new Error('Checkout changed during history indexing');
    db.prepare('INSERT OR REPLACE INTO state VALUES(1,?,?)').run(tip, boundary);
    db.exec('COMMIT');
    return delta;
  } finally {
    // Closing rolls back any interrupted transaction, including its FTS updates.
    db.close();
  }
}

export function searchHistory(file: string, text: string, limit: number) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 3000; BEGIN');
    const snapshot = state(db);
    if (!snapshot) throw new Error('No complete history snapshot');
    const tokens = text
      .trim()
      .split(/\s+/u)
      .filter((t) => /[\p{L}\p{N}]/u.test(t));
    const match = tokens.map((t) => '"' + tokenize(t).replaceAll('"', '""') + '"').join(' AND ');
    const prefix = /^[0-9a-f]{7,64}$/iu.test(text);
    const hits = prefix
      ? db
          .prepare(
            `SELECT hash,substr(subject,1,300) AS subject,1 AS score
             FROM commits WHERE hash GLOB ? ORDER BY hash LIMIT ?`,
          )
          .all(text.toLowerCase() + '*', limit)
      : db
          .prepare(
            `SELECT hash,substr(subject,1,300) AS subject,-bm25(messages,3,1) AS score
             FROM messages JOIN commits ON commits.id=messages.rowid WHERE messages MATCH ?
             ORDER BY score DESC, hash LIMIT ?`,
          )
          .all(match, limit);
    return {
      tip: snapshot.tip,
      shallow: !!snapshot.boundary,
      hits: hits as unknown as CommitHit[],
    };
  } finally {
    db.close();
  }
}

export type HistoryJob =
  | { kind: 'index'; file: string; cwd: string; tip: string }
  | { kind: 'search'; file: string; text: string; limit: number };

// A single-use worker owns the connection. No SQLite handles on the MCP thread.
if (parentPort && workerData?.historyJob) {
  const job: HistoryJob = workerData.historyJob;
  const result =
    job.kind === 'index'
      ? await syncHistory(job.file, job.cwd, job.tip, workerData.signal)
      : searchHistory(job.file, job.text, job.limit);
  parentPort.postMessage(result);
}
