import { afterEach, describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runGrepScanInWorker, scanGrepFiles } from '../../src/server/grep-scan.js';

const tempDirs: string[] = [];
const tempFiles: string[] = [];

const mkTempDir = async (prefix: string): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(tempFiles.splice(0).map((f) => fs.unlink(f).catch(() => undefined)));
  await Promise.all(
    tempDirs
      .splice(0)
      .map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => undefined)),
  );
});

describe('scanGrepFiles', () => {
  it('matches regex lines and skips an existing file outside the repo root', async () => {
    const dir = await mkTempDir('grep-scan-');
    const outside = path.join(path.dirname(dir), `outside-${path.basename(dir)}.ts`);
    tempFiles.push(outside);
    await fs.writeFile(path.join(dir, 'hit.ts'), 'signOrder()\nnoop\n', 'utf-8');
    await fs.writeFile(outside, 'outsideHit()\n', 'utf-8');
    const out = await scanGrepFiles({
      repoRoot: dir,
      filePaths: ['hit.ts', `../${path.basename(outside)}`],
      pattern: 'outsideHit|signOrder',
      flags: 'i',
      limit: 10,
      deadlineMs: Date.now() + 5_000,
    });
    expect(out.timedOut).toBe(false);
    expect(out.results).toEqual([{ filePath: 'hit.ts', line: 1, text: 'signOrder()' }]);
  });

  it('does not skip later lines when the regex is global', async () => {
    const dir = await mkTempDir('grep-gflag-');
    await fs.writeFile(path.join(dir, 'g.ts'), 'aa\naa\n', 'utf-8');
    const out = await scanGrepFiles({
      repoRoot: dir,
      filePaths: ['g.ts'],
      pattern: 'a',
      flags: 'g',
      limit: 10,
      deadlineMs: Date.now() + 5_000,
    });
    expect(out.results.map((r) => r.line)).toEqual([1, 2]);
  });

  it('reports each hit once even when later files have no matches', async () => {
    const dir = await mkTempDir('grep-progress-');
    await fs.writeFile(path.join(dir, 'hits.ts'), 'needle 1\nneedle 2\nhay\n');
    await fs.writeFile(path.join(dir, 'other.ts'), 'nothing here\n');
    const seen: number[] = [];
    const out = await scanGrepFiles(
      {
        repoRoot: dir,
        filePaths: ['hits.ts', 'other.ts'],
        pattern: 'needle',
        flags: '',
        limit: 3,
        deadlineMs: Date.now() + 5_000,
      },
      (hit) => seen.push(hit.line),
    );
    expect(seen).toEqual([1, 2]);
    expect(out.results.map((r) => r.line)).toEqual(seen);
  });

  it('publishes the first hit before a deadline interrupts the same file', async () => {
    const dir = await mkTempDir('grep-deadline-');
    // Leave a full deadline check interval between the two matches.
    const contents = 'needle 1\n' + 'hay\n'.repeat(256) + 'needle 2\n';
    await fs.writeFile(path.join(dir, 'hits.ts'), contents);
    const input = {
      repoRoot: dir,
      filePaths: ['hits.ts'],
      pattern: 'needle',
      flags: '',
      limit: 3,
      deadlineMs: Number.POSITIVE_INFINITY,
    };
    const seen: number[] = [];
    const out = await scanGrepFiles(input, (hit) => {
      seen.push(hit.line);
      input.deadlineMs = 0;
    });
    expect(seen).toEqual([1]);
    expect(out.timedOut).toBe(true);
    expect(out.results).toEqual([{ filePath: 'hits.ts', line: 1, text: 'needle 1' }]);
  });

  it('matches $-anchored patterns on CRLF-encoded files', async () => {
    const dir = await mkTempDir('grep-crlf-');
    const crlf = 'import path from "path";\r\nexport function f() {\r\n  return null;\r\n}\r\n';
    await fs.writeFile(path.join(dir, 'win.ts'), crlf, 'utf-8');

    const importHits = await scanGrepFiles({
      repoRoot: dir,
      filePaths: ['win.ts'],
      pattern: '^import .*$',
      flags: '',
      limit: 10,
      deadlineMs: Date.now() + 5_000,
    });
    expect(importHits.results).toEqual([
      { filePath: 'win.ts', line: 1, text: 'import path from "path";' },
    ]);

    const returnHits = await scanGrepFiles({
      repoRoot: dir,
      filePaths: ['win.ts'],
      pattern: 'return null;$',
      flags: '',
      limit: 10,
      deadlineMs: Date.now() + 5_000,
    });
    expect(returnHits.results).toEqual([{ filePath: 'win.ts', line: 3, text: 'return null;' }]);

    const braceHits = await scanGrepFiles({
      repoRoot: dir,
      filePaths: ['win.ts'],
      pattern: '^}$',
      flags: '',
      limit: 10,
      deadlineMs: Date.now() + 5_000,
    });
    expect(braceHits.results).toEqual([{ filePath: 'win.ts', line: 4, text: '}' }]);
  });
});

describe('runGrepScanInWorker', () => {
  it('terminates a catastrophic regex before it blocks the parent', async () => {
    const dir = await mkTempDir('grep-redos-');
    // `(a+)+b` against a long run of `a` backtracks; V8 finishes `(a+)+$` instantly.
    await fs.writeFile(path.join(dir, 'bait.ts'), `${'a'.repeat(28)}\n`, 'utf-8');
    let ticks = 0;
    const pulse = setInterval(() => {
      ticks += 1;
    }, 20);
    const started = Date.now();
    try {
      const out = await runGrepScanInWorker({
        repoRoot: dir,
        filePaths: ['bait.ts'],
        pattern: '(a+)+b',
        flags: '',
        limit: 10,
        deadlineMs: Date.now() + 250,
      });
      const elapsed = Date.now() - started;
      expect(out.timedOut).toBe(true);
      expect(elapsed).toBeLessThan(4_000);
      expect(ticks).toBeGreaterThan(3);
    } finally {
      clearInterval(pulse);
    }
  }, 8_000);

  it('returns ordinary matches from the worker', async () => {
    const dir = await mkTempDir('grep-ok-');
    await fs.writeFile(path.join(dir, 'a.ts'), 'console.log("hi")\n', 'utf-8');
    const out = await runGrepScanInWorker({
      repoRoot: dir,
      filePaths: ['a.ts'],
      pattern: 'console\\.log',
      flags: '',
      limit: 10,
      deadlineMs: Date.now() + 5_000,
    });
    expect(out.timedOut).toBe(false);
    expect(out.results).toEqual([{ filePath: 'a.ts', line: 1, text: 'console.log("hi")' }]);
  });
});
