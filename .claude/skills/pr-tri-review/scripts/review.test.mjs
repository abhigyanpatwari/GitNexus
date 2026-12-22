// Run with node --test .claude/skills/pr-tri-review/scripts/review.test.mjs. No network or credentials.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkTarget, payload, snapshot, verifyReceipt } from './review.mjs';

const pin = {
  url: 'https://github.com/example/repo/pull/42',
  headRefOid: 'head',
  baseRefOid: 'tip',
  baseRefName: 'release',
  state: 'OPEN',
  author: 'reviewer',
  mode: 'COMMENT',
  previous: [3],
};
const path = 'lib/renamed file.ts';
const patch = [
  '@@ -8,3 +8,2 @@',
  ' unchanged',
  '-removed',
  '-removed too',
  '+added',
  '@@ -30 +25 @@ fn',
  '-old',
  '\\ No newline at end of file',
  '+new',
].join('\n');
const files = [{ filename: path, patch }, { filename: 'binary.dat' }];
const comment = { path, line: 25, body: 'Could we keep the rejected entry out of `cache`?' };
const draft = { thanks: 'Thanks for covering cache misses! 🙏', comments: [comment] };

test('bind critic clearance to the scope and both drafts, regardless of write order', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-review-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const write = (name, data) => writeFileSync(join(dir, name), data);
  write('pin.json', JSON.stringify(pin));
  write('digest-draft.md', 'One finding');
  write('public-review.json', JSON.stringify(draft));
  const first = snapshot(dir);
  assert.deepEqual(first.draft, draft);
  assert.notEqual(snapshot(dir, { ...pin, mode: 'APPROVE' }).id, first.id);
  write('digest-draft.md', 'No findings');
  assert.notEqual(snapshot(dir).id, first.id);
  write('digest-draft.md', 'One finding');
  assert.equal(snapshot(dir).id, first.id);
  write('public-review.json', JSON.stringify({ ...draft, comments: [] }));
  assert.notEqual(snapshot(dir).id, first.id);
  write('digest-draft.md', ' ');
  assert.throws(() => snapshot(dir), /Empty private digest/);
});

test('project public fields only and keep posting authority separate from draft text', () => {
  const input = {
    ...draft,
    event: 'APPROVE',
    comments: [{ ...comment, severity: 'P1', side: 'LEFT' }],
  };
  assert.deepEqual(payload(pin, input, files, []), {
    event: 'COMMENT',
    commit_id: 'head',
    body: '<!-- pr-tri-review -->\n' + draft.thanks,
    comments: [{ ...comment, side: 'RIGHT' }],
  });
  const pending = payload({ ...pin, mode: 'PENDING' }, { ...draft, comments: [] }, [], []);
  assert.equal('event' in pending, false);
  assert.deepEqual(pending.comments, []);
  for (const mode of ['report-only', 'unknown', undefined]) {
    assert.throws(() => payload({ ...pin, mode }, draft, files, []), /authorised/);
  }
});

test('check actual right-side lines across hunks, context, renames and missing patches', () => {
  const at = (line, file = path) =>
    payload(pin, { ...draft, comments: [{ ...comment, path: file, line }] }, files, []);
  for (const line of [8, 9, 25]) assert.equal(at(line).comments[0].line, line);
  for (const line of [0, 7, 10, 11, 24, 26, 30, '25'])
    assert.throws(() => at(line), /RIGHT anchor/);
  for (const name of ['binary.dat', 'old.ts']) assert.throws(() => at(25, name), /RIGHT anchor/);
});

test('reject blank or multiline introductions and repeated inline feedback', () => {
  for (const thanks of ['', '   ', 'Thanks!\nInternal notes']) {
    assert.throws(() => payload(pin, { ...draft, thanks }, files, []), /thanks/);
  }
  assert.throws(
    () => payload(pin, draft, files, [{ ...comment, user: { login: 'bot' } }]),
    /repeated/,
  );
  assert.throws(
    () => payload(pin, { ...draft, comments: [comment, comment] }, files, []),
    /repeated/,
  );
});

test('recheck identity, target branch, both commits, state and review history', () => {
  checkTarget(pin, pin, pin.author, [3]);
  for (const key of ['url', 'headRefOid', 'baseRefOid', 'baseRefName', 'state']) {
    assert.throws(
      () => checkTarget(pin, { ...pin, [key]: 'changed' }, pin.author, [3]),
      /PR changed/,
    );
  }
  assert.throws(() => checkTarget(pin, pin, 'someone-else', [3]), /account changed/);
  assert.throws(() => checkTarget(pin, pin, pin.author, [3, 4]), /history changed/);
});

test('verify the actual receipt, author and all inline anchors exactly once', () => {
  const expected = payload(pin, draft, files, []);
  const receipt = {
    id: 4,
    user: { login: pin.author },
    commit_id: 'head',
    state: 'COMMENTED',
    body: expected.body,
  };
  const inline = { ...expected.comments[0], pull_request_review_id: 4 };
  verifyReceipt(pin, expected, receipt, [inline]);
  for (const change of [
    { user: { login: 'other' } },
    { state: 'PENDING' },
    { commit_id: 'other' },
    { body: 'other' },
  ]) {
    assert.throws(
      () => verifyReceipt(pin, expected, { ...receipt, ...change }, [inline]),
      /receipt/,
    );
  }
  for (const actual of [
    [],
    [inline, inline],
    [{ ...inline, line: null, position: 25 }],
    [{ ...inline, side: 'LEFT' }],
    [{ ...inline, pull_request_review_id: 5 }],
    [{ ...inline, body: 'other' }],
  ]) {
    assert.throws(() => verifyReceipt(pin, expected, receipt, actual), /Inline/);
  }
});

test('a successful POST with no inlines still needs a matching live review and PR head', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tri-review-verify-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const target = {
    ...pin,
    host: 'github.com',
    number: 42,
    repo: 'example/repo',
    endpoint: 'repos/example/repo/pulls/42',
  };
  const expected = payload(target, { ...draft, comments: [] }, [], []);
  const receipt = {
    id: 4,
    state: 'COMMENTED',
    user: { login: pin.author },
    commit_id: pin.headRefOid,
    body: expected.body,
  };
  const save = (name, data) => writeFileSync(join(dir, name + '.json'), JSON.stringify(data));
  save('pin', target);
  save('payload', expected);
  save('receipt', receipt);
  // Isolate the CLI from real executables and credentials. Any unexpected request fails the test.
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/sh
case "$*" in
  "pr view "*) printf '%s' "$PR" ;;
  *" GET repos/example/repo/pulls/42/comments?"*) printf '[[]]' ;;
  *" GET repos/example/repo/pulls/42/reviews/4") printf '%s' "$REVIEW" ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  const verify = (pr, review) =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'review.mjs'), 'verify', dir], {
      encoding: 'utf8',
      env: { PATH: dir, PR: JSON.stringify(pr), REVIEW: JSON.stringify(review) },
    });
  const valid = verify(target, receipt);
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /0 verified inline comments/);
  const moved = verify({ ...target, headRefOid: 'new' }, receipt);
  assert.notEqual(moved.status, 0);
  assert.match(moved.stderr, /PR changed. Do not resubmit/);
  const edited = verify(target, { ...receipt, body: 'Edited after submission' });
  assert.notEqual(edited.status, 0);
  assert.match(edited.stderr, /receipt mismatch/);
});
