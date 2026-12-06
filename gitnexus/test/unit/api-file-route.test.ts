/**
 * Unit tests for the /api/file handler — handleFileRequest.
 *
 * Calls the handler directly with mock req/res rather than mounting it on
 * an Express app and binding a port. This is an intentional design choice:
 *   - Mounting the handler via app.get(...) inside a test triggers CodeQL's
 *     js/missing-rate-limiting query, which is correct for production
 *     route handlers but a false positive on tests of the handler logic.
 *   - Direct invocation also runs faster (no port allocation, no listen)
 *     and exercises the same code path used in production via createServer.
 *
 * Covers the gaps the PR #1322 review identified:
 *   - `?path=a&path=b` (array form) returns 400, not 500 — proves the catch
 *     block correctly routes BadRequestError via statusFromError.
 *   - `?path=../../../etc/passwd` returns 403 — traversal rejection.
 *   - `?path=%2e%2e%2fsecret` (encoded traversal) returns 403 — Express
 *     decodes the query string before the handler sees it.
 *   - Valid relative path returns 200 with file content.
 *   - Missing path returns 400.
 *   - Common-prefix sibling escape returns 403 (the path.relative idiom
 *     catches what startsWith(root + sep) would have missed).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { handleFileRequest, type SourceAvailability } from '../../src/server/api.js';

let tmpRoot: string;
/** Sibling of tmpRoot holding a secret a symlink inside the repo points at. */
let outsideDir: string;
/** False when the host cannot create symlinks (Windows without the privilege). */
let symlinksAvailable = false;

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-api-file-test-'));
  await fs.writeFile(path.join(tmpRoot, 'hello.txt'), 'hello world\n', 'utf-8');
  await fs.mkdir(path.join(tmpRoot, 'sub'), { recursive: true });
  await fs.writeFile(path.join(tmpRoot, 'sub', 'nested.txt'), 'nested\n', 'utf-8');

  outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-api-file-outside-'));
  await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'top secret\n', 'utf-8');
  try {
    await fs.symlink(path.join(outsideDir, 'secret.txt'), path.join(tmpRoot, 'escape.txt'), 'file');
    await fs.symlink(outsideDir, path.join(tmpRoot, 'escape-dir'), 'dir');
    await fs.symlink(path.join(tmpRoot, 'hello.txt'), path.join(tmpRoot, 'alias.txt'), 'file');
    symlinksAvailable = true;
  } catch {
    symlinksAvailable = false;
  }
});

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
  await fs.rm(outsideDir, { recursive: true, force: true });
});

// Minimal express-shaped mock that captures status() / json() calls in a
// shape compatible with the handler's expected interface. Returns the
// final status (default 200 for naked res.json) and JSON body.
const invoke = async (
  query: Record<string, unknown>,
  availability?: SourceAvailability,
): Promise<{ status: number; body: any }> => {
  let capturedStatus = 200;
  let capturedBody: any = undefined;
  const res = {
    status(code: number) {
      capturedStatus = code;
      return this;
    },
    json(body: any) {
      capturedBody = body;
    },
  };
  await handleFileRequest({ query }, res, tmpRoot, availability);
  return { status: capturedStatus, body: capturedBody };
};

describe('handleFileRequest — security wiring', () => {
  it('returns 200 with content for a valid relative path', async () => {
    const { status, body } = await invoke({ path: 'hello.txt' });
    expect(status).toBe(200);
    expect(body.content).toBe('hello world\n');
  });

  it('returns 200 for a nested valid path', async () => {
    const { status, body } = await invoke({ path: 'sub/nested.txt' });
    expect(status).toBe(200);
    expect(body.content).toBe('nested\n');
  });

  it('returns 410 when the selected retention profile cannot provide full source', async () => {
    const { status, body } = await invoke(
      { path: 'hello.txt' },
      { available: false, reason: 'content-retention' },
    );
    expect(status).toBe(410);
    expect(body).toMatchObject({ code: 'source-unavailable', reason: 'content-retention' });
  });

  it('returns 400 when path is missing', async () => {
    const { status, body } = await invoke({});
    expect(status).toBe(400);
    expect(body.error).toBe('Missing path');
  });

  it('returns 400 when path is an empty string', async () => {
    const { status, body } = await invoke({ path: '' });
    expect(status).toBe(400);
    expect(body.error).toBe('Missing path');
  });

  // Reproducer for the PR #1322 review's HIGH finding #1.
  // Before the catch-block fix this returned 500.
  it('returns 400 when path is an array (?path=a&path=b)', async () => {
    const { status, body } = await invoke({ path: ['a', 'b'] });
    expect(status).toBe(400);
    expect(body.error).toContain('path');
    expect(body.error).toContain('array');
  });

  it('returns 403 for parent-directory traversal', async () => {
    const { status, body } = await invoke({ path: '../../../etc/passwd' });
    expect(status).toBe(403);
    expect(body.error).toBe('Path traversal denied');
  });

  it('returns 403 for already-decoded traversal segments', async () => {
    // Express decodes the query string before the handler sees it, so the
    // analogue of a percent-encoded `%2e%2e%2f` arrives at the handler as
    // '../'. Confirm the barrier still rejects.
    const { status, body } = await invoke({ path: '../etc/passwd' });
    expect(status).toBe(403);
    expect(body.error).toBe('Path traversal denied');
  });

  it('returns 403 for an absolute path that escapes the root', async () => {
    const { status, body } = await invoke({ path: '/etc/passwd' });
    expect(status).toBe(403);
    expect(body.error).toBe('Path traversal denied');
  });

  it('returns 404 for a path that resolves inside root but does not exist', async () => {
    const { status, body } = await invoke({ path: 'does-not-exist.txt' });
    expect(status).toBe(404);
    expect(body.error).toBe('File not found');
  });

  // The lexical path.relative check cannot see symlinks. A repo cloned from an
  // untrusted remote may contain `escape.txt -> /outside/secret.txt`; the
  // realpath re-check must refuse it while still serving in-repo symlinks.
  it('returns 403 for a symlink that resolves outside the repo root', async (ctx) => {
    if (!symlinksAvailable) return ctx.skip();
    const { status, body } = await invoke({ path: 'escape.txt' });
    expect(status).toBe(403);
    expect(body.error).toBe('Path traversal denied');
  });

  it('returns 403 for a file reached through a symlinked directory outside the root', async (ctx) => {
    if (!symlinksAvailable) return ctx.skip();
    const { status, body } = await invoke({ path: 'escape-dir/secret.txt' });
    expect(status).toBe(403);
    expect(body.error).toBe('Path traversal denied');
  });

  it('still serves a symlink whose target stays inside the repo root', async (ctx) => {
    if (!symlinksAvailable) return ctx.skip();
    const { status, body } = await invoke({ path: 'alias.txt' });
    expect(status).toBe(200);
    expect(body.content).toBe('hello world\n');
  });

  it('rejects a common-prefix sibling directory escape (path.relative idiom)', async () => {
    // The classic pitfall of `startsWith(root + sep)` is that '/tmp/repo' does
    // not catch '/tmp/repo-evil/x'. The path.relative idiom does.
    const sibling = path.basename(tmpRoot) + '-evil/secret';
    const { status, body } = await invoke({ path: `../${sibling}` });
    expect(status).toBe(403);
    expect(body.error).toBe('Path traversal denied');
  });
});

describe('handleFileRequest — line range (#4386)', () => {
  // Five lines, no trailing newline: indices 0..4.
  const FIVE = 'l0\nl1\nl2\nl3\nl4';

  beforeAll(async () => {
    await fs.writeFile(path.join(tmpRoot, 'five.txt'), FIVE, 'utf-8');
  });

  it('serves an inclusive 0-based slice', async () => {
    const { status, body } = await invoke({ path: 'five.txt', startLine: '1', endLine: '2' });
    expect(status).toBe(200);
    expect(body).toEqual({ content: 'l1\nl2', startLine: 1, endLine: 2, totalLines: 5 });
  });

  it('serves from startLine to the end when endLine is omitted', async () => {
    const { status, body } = await invoke({ path: 'five.txt', startLine: '3' });
    expect(status).toBe(200);
    expect(body).toEqual({ content: 'l3\nl4', startLine: 3, endLine: 4, totalLines: 5 });
  });

  it('serves from line 0 when only endLine is given', async () => {
    const { status, body } = await invoke({ path: 'five.txt', endLine: '1' });
    expect(status).toBe(200);
    expect(body).toEqual({ content: 'l0\nl1', startLine: 0, endLine: 1, totalLines: 5 });
  });

  it('accepts a single-line range (startLine === endLine)', async () => {
    const { body } = await invoke({ path: 'five.txt', startLine: '2', endLine: '2' });
    expect(body).toEqual({ content: 'l2', startLine: 2, endLine: 2, totalLines: 5 });
  });

  it('clamps an endLine past the end of the file', async () => {
    const { status, body } = await invoke({ path: 'five.txt', startLine: '3', endLine: '99' });
    expect(status).toBe(200);
    expect(body).toEqual({ content: 'l3\nl4', startLine: 3, endLine: 4, totalLines: 5 });
  });

  it('accepts endLine = Number.MAX_SAFE_INTEGER and clamps it', async () => {
    const { status, body } = await invoke({
      path: 'five.txt',
      startLine: '4',
      endLine: String(Number.MAX_SAFE_INTEGER),
    });
    expect(status).toBe(200);
    expect(body).toEqual({ content: 'l4', startLine: 4, endLine: 4, totalLines: 5 });
  });

  it('returns an empty range with consistent metadata when startLine is past the end', async () => {
    // A file edited since indexing can make the web UI ask for lines that no
    // longer exist; that stays a 200, reported as an empty inclusive range.
    const { status, body } = await invoke({ path: 'five.txt', startLine: '9' });
    expect(status).toBe(200);
    expect(body).toEqual({ content: '', startLine: 9, endLine: 8, totalLines: 5 });
  });

  it.each([
    ['startLine', { startLine: '-1' }],
    ['startLine', { startLine: 'abc' }],
    ['startLine', { startLine: '1.5', endLine: '2' }],
    ['startLine', { startLine: '1e3' }],
    ['startLine', { startLine: '' }],
    ['endLine', { startLine: '0', endLine: '-2' }],
    ['endLine', { endLine: '0x10' }],
    ['endLine', { startLine: '0', endLine: ['1', '2'] }],
    // Past Number.MAX_SAFE_INTEGER: would round, or become Infinity → null.
    ['endLine', { startLine: '0', endLine: '9007199254740992' }],
    ['startLine', { startLine: '9'.repeat(400) }],
  ])('returns 400 naming %s for %j', async (name, range) => {
    const { status, body } = await invoke({ path: 'five.txt', ...range });
    expect(status).toBe(400);
    expect(body.error).toContain(`"${name}"`);
  });

  it('returns 400 when endLine is before startLine', async () => {
    const { status, body } = await invoke({ path: 'five.txt', startLine: '3', endLine: '1' });
    expect(status).toBe(400);
    expect(body.error).toBe('Parameter "endLine" must be greater than or equal to "startLine"');
  });

  it('keeps traversal rejection ahead of range validation', async () => {
    const { status } = await invoke({ path: '../escape.txt', startLine: 'abc' });
    expect(status).toBe(403);
  });
});
