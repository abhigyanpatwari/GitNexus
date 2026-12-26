// Run from the trusted checkout. This helper only reads GitHub. The coordinator owns the POST.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const marker = '<!-- pr-tri-review -->';
const states = new Map([
  ['COMMENT', 'COMMENTED'],
  ['PENDING', 'PENDING'],
  ['APPROVE', 'APPROVED'],
  ['REQUEST_CHANGES', 'CHANGES_REQUESTED'],
]);

function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}

function run(command, ...args) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trim();
}

const git = (...args) => run('git', ...args);
const read = (dir, file) => readFileSync(join(dir, file), 'utf8').trim();
const json = (dir, file) => JSON.parse(read(dir, file));
const save = (dir, file, value) =>
  writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + '\n');
const api = (host, path, ...flags) =>
  JSON.parse(run('gh', 'api', '--hostname', host, '--method', 'GET', path, ...flags));
const pages = (pin, path) =>
  api(pin.host, `${pin.endpoint}/${path}?per_page=100`, '--paginate', '--slurp').flat();

function metadata(target) {
  target = target
    ?.replace(/^#(?=\d)/, '')
    .replace(/(\/pull\/\d+)\/(?:files|changes|commits)(?:[/?#].*)?$/, '$1');
  requireThat(
    /^(?:[1-9]\d*|https:\/\/[^/]+\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?(?:[?#].*)?)$/.test(target),
    'Expected a PR number or URL',
  );
  const fields = 'number,url,state,baseRefName,baseRefOid,headRefOid,changedFiles';
  const pr = JSON.parse(run('gh', 'pr', 'view', target, '--json', fields));
  const { hostname: host, pathname, origin } = new URL(pr.url);
  const [, owner, name, kind, number] = pathname.split('/');
  requireThat(kind === 'pull' && Number(number) === pr.number, 'Invalid PR response');
  const requested = target.startsWith('https:')
    ? target.split(/[?#]/)[0].replace(/\/$/, '')
    : target;
  requireThat(
    [pr.url.toLowerCase(), number].includes(requested.toLowerCase()),
    'PR target changed',
  );
  const repo = `${owner}/${name}`;
  return {
    ...pr,
    repo,
    host,
    remote: `${origin}/${repo}.git`,
    endpoint: `repos/${repo}/pulls/${number}`,
  };
}

function reviewIds(pin) {
  const mine = pages(pin, 'reviews').filter((review) => review.user?.login === pin.author);
  requireThat(
    !mine.some((review) => review.state === 'PENDING'),
    'An existing pending review needs attention',
  );
  return mine.filter((review) => review.body?.includes(marker)).map((review) => review.id);
}

function sameTarget(pin, current) {
  return ['url', 'state', 'headRefOid', 'baseRefOid', 'baseRefName'].every(
    (key) => current[key] === pin[key],
  );
}

function start(target, mode, followUp) {
  requireThat(states.has(mode) || mode === 'report-only', 'Choose a review mode');
  const pin = metadata(target);
  pin.mode = mode;
  if (mode !== 'report-only') {
    requireThat(pin.state === 'OPEN', 'The PR is closed');
    pin.author = api(pin.host, 'user').login;
    pin.previous = reviewIds(pin);
    requireThat(
      !pin.previous.length || followUp,
      'Prior tri-review found. Check whether a follow-up is wanted',
    );
  }
  // Address the base repository directly. Never update origin, FETCH_HEAD or a local branch.
  git(
    'fetch',
    '--no-tags',
    '--no-write-fetch-head',
    '--no-recurse-submodules',
    pin.remote,
    `refs/heads/${pin.baseRefName}`,
    `refs/pull/${pin.number}/head`,
  );
  pin.base = git('merge-base', pin.baseRefOid, pin.headRefOid);
  requireThat(sameTarget(pin, metadata(pin.url)), 'The PR changed during fetch. Refresh its scope');
  const root = join('/tmp/pr-tri-review', String(pin.number));
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const dir = join(root, stamp + '-' + randomBytes(4).toString('hex'));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 });
  save(dir, 'pin.json', pin);
  git('worktree', 'add', '--quiet', '--detach', join(dir, 'head'), pin.headRefOid);
  console.log(dir);
}

// GitHub file patches contain only hunks. Deleted lines and no-newline markers do not advance RIGHT.
function rightLines(patch) {
  const lines = new Set();
  let next;
  for (const line of (patch ?? '').split('\n')) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) next = Number(header[1]);
    else if (next !== undefined && /^[ +]/.test(line)) lines.add(next++);
  }
  return lines;
}

export function payload(pin, draft, files, existing) {
  requireThat(states.has(pin.mode), 'No GitHub write authorised');
  requireThat(
    typeof draft.thanks === 'string' && draft.thanks.trim() && !/[\r\n]/.test(draft.thanks),
    'Write one visible line of thanks',
  );
  requireThat(Array.isArray(draft.comments), 'Expected a comments array');
  const patches = new Map(files.map(({ filename, patch }) => [filename, patch]));
  const bodies = new Set(existing.map((c) => c.body?.trim()));
  const comments = draft.comments.map(({ path, line, body }) => {
    requireThat(rightLines(patches.get(path)).has(line), `No RIGHT anchor at ${path}:${line}`);
    requireThat(
      typeof body === 'string' && body.trim() && !bodies.has(body.trim()),
      `Empty or repeated comment at ${path}:${line}`,
    );
    bodies.add(body.trim());
    return { path, line, side: 'RIGHT', body };
  });
  const result = { commit_id: pin.headRefOid, body: marker + '\n' + draft.thanks, comments };
  if (pin.mode !== 'PENDING') result.event = pin.mode;
  return result;
}

export function checkTarget(pin, current, login, previous) {
  requireThat(states.has(pin.mode), 'No GitHub write authorised');
  requireThat(login && login === pin.author, 'Review account changed');
  requireThat(
    current.state === 'OPEN' && sameTarget(pin, current),
    'The PR changed. Refresh the scope before posting',
  );
  requireThat(JSON.stringify(previous) === JSON.stringify(pin.previous), 'Review history changed');
}

// Compute before dispatch and again from the exact bytes used to build the public payload.
export function snapshot(dir, pin = json(dir, 'pin.json')) {
  const digest = readFileSync(join(dir, 'digest-draft.md'), 'utf8');
  const copy = readFileSync(join(dir, 'public-review.json'), 'utf8');
  requireThat(digest.trim(), 'Empty private digest');
  const id = createHash('sha256')
    .update(JSON.stringify([pin, digest, copy]))
    .digest('hex');
  return { id, draft: JSON.parse(copy) };
}

function check(dir) {
  const pin = json(dir, 'pin.json');
  requireThat(states.has(pin.mode), 'No GitHub write authorised');
  requireThat(
    !existsSync(join(dir, 'receipt.json')),
    'Check the previous submission before retrying',
  );
  requireThat(
    git('-C', join(dir, 'head'), 'rev-parse', 'HEAD') === pin.headRefOid,
    'Wrong worktree',
  );
  const { id, draft } = snapshot(dir, pin);
  requireThat(
    read(dir, 'critic.exit') === '0' &&
      read(dir, 'critic.md').split('\n').at(-1) === `CLEAR ${pin.headRefOid} ${id}`,
    'An independent critic must clear this exact scope and both drafts',
  );
  const result = payload(pin, draft, pages(pin, 'files'), pages(pin, 'comments'));
  const previous = reviewIds(pin);
  checkTarget(pin, metadata(pin.url), api(pin.host, 'user').login, previous);
  save(dir, 'payload.json', result);
}

export function verifyReceipt(pin, expected, receipt, actual) {
  requireThat(
    receipt.id &&
      receipt.user?.login === pin.author &&
      receipt.commit_id === pin.headRefOid &&
      receipt.state === states.get(pin.mode) &&
      receipt.body === expected.body,
    'Review receipt mismatch',
  );
  requireThat(
    actual.length === expected.comments.length &&
      expected.comments.every(
        (c) =>
          actual.filter(
            (a) =>
              a.path === c.path &&
              a.line === c.line &&
              a.side === c.side &&
              a.body === c.body &&
              a.pull_request_review_id === receipt.id,
          ).length === 1,
      ),
    'Inline comments could not be verified. Inspect the existing review',
  );
}

function verify(dir) {
  const pin = json(dir, 'pin.json');
  const expected = json(dir, 'payload.json');
  const receipt = json(dir, 'receipt.json');
  requireThat(Number.isSafeInteger(receipt.id) && receipt.id > 0, 'Missing review id');
  const comments = pages(pin, 'comments').filter((c) => c.pull_request_review_id === receipt.id);
  if (pin.mode === 'PENDING') {
    for (const { id } of pages(pin, `reviews/${receipt.id}/comments`)) {
      if (!comments.some((c) => c.id === id))
        comments.push(api(pin.host, `repos/${pin.repo}/pulls/comments/${id}`));
    }
  }
  const live = api(pin.host, `${pin.endpoint}/reviews/${receipt.id}`);
  requireThat(
    sameTarget(pin, metadata(pin.url)),
    `Review ${receipt.html_url ?? receipt.id} exists, but the PR changed. Do not resubmit`,
  );
  requireThat(live.id === receipt.id, 'Remote review id mismatch');
  verifyReceipt(pin, expected, receipt, comments);
  verifyReceipt(pin, expected, live, comments);
  console.log(
    receipt.state,
    receipt.html_url ?? pin.url,
    comments.length,
    'verified inline comments',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , command, arg, mode, flag] = process.argv;
  if (command === 'start') start(arg, mode, flag === '--follow-up');
  else if (command === 'snapshot') console.log(snapshot(arg).id);
  else if (command === 'check') check(arg);
  else if (command === 'verify') verify(arg);
  else throw new Error('Expected start, snapshot, check or verify');
}
