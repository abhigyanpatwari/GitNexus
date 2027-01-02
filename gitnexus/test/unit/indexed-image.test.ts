/**
 * `classifyIndexedImages` (#4136): which side of each modified file's diff the
 * index holds, decided from `meta.fileHashes` against a real git repository.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { parseDiffWithPreImage } from '../../src/storage/git.js';
import { classifyIndexedImages, stagedRangeToHead } from '../../src/storage/indexed-image.js';
import { diffArgsFor } from '../helpers/detect-changes-diff-args.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';

const tempDirs = createTempDirPool('gnx-indexed-image-');
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

const BEFORE = 'a\nb\nc\n';
const AFTER = 'a\nc\n';

// Windows Git ships `core.autocrlf=true` globally, so a checkout of an LF
// commit is CRLF. Run every case under that config: a fixture that hashes LF
// literals must pin LF in its own repo rather than inherit the host's EOLs.
beforeAll(() => {
  const config = path.join(tempDirs.dir(), 'gitconfig');
  writeFileSync(config, '[core]\n\tautocrlf = true\n');
  vi.stubEnv('GIT_CONFIG_GLOBAL', config);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
});
afterAll(() => vi.unstubAllEnvs());

/** A repo whose checkouts keep the committed LF bytes, whatever the host. */
function initRepo(dir: string): void {
  initGitRepo(dir);
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir });
}

/** A repo with `f.ts` committed as BEFORE and edited to AFTER. */
function editedRepo(configure?: (dir: string) => void): string {
  const dir = tempDirs.dir();
  initRepo(dir);
  configure?.(dir);
  writeFileSync(path.join(dir, 'f.ts'), BEFORE);
  commitAll(dir, 'init');
  writeFileSync(path.join(dir, 'f.ts'), AFTER);
  return dir;
}

async function classify(dir: string, scope: string, fileHashes: Record<string, string>) {
  const diff = execFileSync('git', diffArgsFor(scope), { cwd: dir, encoding: 'utf-8' });
  const { files, preImages } = parseDiffWithPreImage(diff);
  const { preImage, neither } = await classifyIndexedImages(
    dir,
    scope,
    fileHashes,
    files,
    preImages,
  );
  return {
    pre: files.filter((f) => preImage.has(f)).map((f) => f.filePath),
    neither: neither.map((f) => f.filePath),
  };
}

describe('classifyIndexedImages', () => {
  it('picks the old side when the index holds the analyzed pre-image', async () => {
    const dir = editedRepo();
    expect(await classify(dir, 'unstaged', { 'f.ts': sha256(BEFORE) })).toEqual({
      pre: ['f.ts'],
      neither: [],
    });
  });

  it('keeps the new side when the index already holds the edit', async () => {
    const dir = editedRepo();
    expect(await classify(dir, 'unstaged', { 'f.ts': sha256(AFTER) })).toEqual({
      pre: [],
      neither: [],
    });
  });

  it('reports a file whose recorded hash matches neither side', async () => {
    const dir = editedRepo();
    expect(await classify(dir, 'unstaged', { 'f.ts': sha256('other\n') })).toEqual({
      pre: [],
      neither: ['f.ts'],
    });
  });

  it('makes no claim about a file with no recorded hash (legacy metadata)', async () => {
    const dir = editedRepo();
    expect(await classify(dir, 'unstaged', {})).toEqual({ pre: [], neither: [] });
  });

  it('does not read an inherited object key as a recorded hash', async () => {
    const dir = tempDirs.dir();
    initRepo(dir);
    writeFileSync(path.join(dir, 'constructor'), BEFORE);
    commitAll(dir, 'init');
    writeFileSync(path.join(dir, 'constructor'), AFTER);
    // Parsed from JSON like real metadata, so `constructor` is inherited.
    const fileHashes = JSON.parse(JSON.stringify({ 'f.ts': sha256(BEFORE) }));
    expect(await classify(dir, 'unstaged', fileHashes)).toEqual({ pre: [], neither: [] });
  });

  it('hashes the old side under the pre-rename path', async () => {
    const dir = tempDirs.dir();
    initRepo(dir);
    const lines = Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`);
    const before = lines.join('\n') + '\n';
    writeFileSync(path.join(dir, 'old.ts'), before);
    commitAll(dir, 'init');
    execFileSync('git', ['mv', 'old.ts', 'new.ts'], { cwd: dir });
    writeFileSync(path.join(dir, 'new.ts'), before.replace('v5 = 5', 'v5 = 55'));
    execFileSync('git', ['add', 'new.ts'], { cwd: dir });
    // The index was built before the rename: only the old path has a hash.
    expect(await classify(dir, 'staged', { 'old.ts': sha256(before) })).toEqual({
      pre: ['new.ts'],
      neither: [],
    });
  });

  it('uses the verified original path for an unstaged edit after a staged rename', async () => {
    const dir = tempDirs.dir();
    initRepo(dir);
    execFileSync('git', ['config', 'diff.renames', 'false'], { cwd: dir });
    writeFileSync(path.join(dir, 'old name.ts'), BEFORE);
    commitAll(dir, 'init');
    execFileSync('git', ['mv', 'old name.ts', 'new name.ts'], { cwd: dir });
    writeFileSync(path.join(dir, 'new name.ts'), AFTER);

    expect(await classify(dir, 'unstaged', { 'old name.ts': sha256(BEFORE) })).toEqual({
      pre: ['new name.ts'],
      neither: [],
    });
    expect(await classify(dir, 'unstaged', { 'old name.ts': sha256('stale') })).toEqual({
      pre: [],
      neither: ['new name.ts'],
    });
    // A graph built after the rename already knows the destination.
    expect(await classify(dir, 'unstaged', { 'new name.ts': sha256(AFTER) })).toEqual({
      pre: [],
      neither: [],
    });
  });

  it('withholds every unchecked destination if the staged rename probe fails', async () => {
    const dir = tempDirs.dir();
    initRepo(dir);
    for (const name of ['a', 'b']) writeFileSync(path.join(dir, name + '.ts'), BEFORE);
    commitAll(dir, 'init');
    for (const name of ['a', 'b']) {
      execFileSync('git', ['mv', name + '.ts', name + '-new.ts'], { cwd: dir });
      writeFileSync(path.join(dir, name + '-new.ts'), AFTER);
    }
    const diff = execFileSync('git', diffArgsFor('unstaged'), { cwd: dir, encoding: 'utf-8' });
    const { files, preImages } = parseDiffWithPreImage(diff);
    expect(files.map((file) => file.filePath)).toEqual(['a-new.ts', 'b-new.ts']);
    // The working directory disappears between the first diff and the staged probe.
    const result = await classifyIndexedImages(
      path.join(dir, 'unavailable'),
      'unstaged',
      { 'a.ts': sha256(BEFORE), 'b.ts': sha256(BEFORE) },
      files,
      preImages,
    );
    expect(result.neither).toEqual(files);
    expect(result.stagedRenameSources.size).toBe(0);
    expect(result.preImage.size).toBe(0);
  });

  it('withholds the mapping if the staged rename changes after the unstaged diff', async () => {
    const dir = tempDirs.dir();
    initRepo(dir);
    writeFileSync(path.join(dir, 'old.ts'), BEFORE);
    commitAll(dir, 'init');
    execFileSync('git', ['mv', 'old.ts', 'new.ts'], { cwd: dir });
    writeFileSync(path.join(dir, 'new.ts'), AFTER);
    const diff = execFileSync('git', diffArgsFor('unstaged'), { cwd: dir, encoding: 'utf-8' });
    const { files, preImages } = parseDiffWithPreImage(diff);
    execFileSync('git', ['add', 'new.ts'], { cwd: dir });

    const result = await classifyIndexedImages(
      dir,
      'unstaged',
      { 'old.ts': sha256(BEFORE) },
      files,
      preImages,
    );
    expect(result.neither).toEqual(files);
    expect(result.stagedRenameSources.size).toBe(0);
    expect(result.preImage.size).toBe(0);
  });

  it('compares the staged blob, not the working tree, for staged scope', async () => {
    const dir = editedRepo();
    execFileSync('git', ['add', 'f.ts'], { cwd: dir });
    writeFileSync(path.join(dir, 'f.ts'), 'unrelated working-tree edit\n');
    expect((await classify(dir, 'staged', { 'f.ts': sha256(BEFORE) })).pre).toEqual(['f.ts']);
    expect(await classify(dir, 'staged', { 'f.ts': sha256(AFTER) })).toEqual({
      pre: [],
      neither: [],
    });
  });

  it.each([
    ['deletion', 'b\nc\nd\n'],
    ['CRLF conversion', 'a\r\nb\r\nc\r\nd\r\n'],
    ['deletion and CRLF conversion', 'b\r\nc\r\nd\r\n'],
  ])('maps an unstaged edit back to HEAD after a staged %s', async (_case, staged) => {
    const dir = tempDirs.dir();
    initRepo(dir);
    const head = 'a\nb\nc\nd\n';
    writeFileSync(path.join(dir, 'f.ts'), head);
    commitAll(dir, 'init');
    writeFileSync(path.join(dir, 'f.ts'), staged);
    execFileSync('git', ['add', 'f.ts'], { cwd: dir });
    writeFileSync(path.join(dir, 'f.ts'), staged.replaceAll('d', 'D'));
    const diff = execFileSync('git', diffArgsFor('unstaged'), { cwd: dir, encoding: 'utf-8' });
    const { files, preImages } = parseDiffWithPreImage(diff);
    const { preImage, neither } = await classifyIndexedImages(
      dir,
      'unstaged',
      { 'f.ts': sha256(head) },
      files,
      preImages,
    );
    expect(neither).toEqual([]);
    // Only the edit to `d` on HEAD line 4 belongs to the unstaged diff.
    expect(preImage.get(files[0])).toEqual([{ startLine: 4, endLine: 4 }]);
    // An index of some other revision still holds neither side.
    expect(await classify(dir, 'unstaged', { 'f.ts': sha256('other\n') })).toEqual({
      pre: [],
      neither: ['f.ts'],
    });
  });

  it('uses the captured blob even when the staged deletion has since been unstaged', async () => {
    const dir = tempDirs.dir();
    initRepo(dir);
    const file = path.join(dir, 'f.ts');
    writeFileSync(file, BEFORE);
    commitAll(dir, 'init');
    writeFileSync(file, 'b\nc\n');
    execFileSync('git', ['add', 'f.ts'], { cwd: dir });
    writeFileSync(file, 'b\nC\n');
    const diff = execFileSync('git', diffArgsFor('unstaged'), { cwd: dir, encoding: 'utf-8' });
    const { files, preImages } = parseDiffWithPreImage(diff);
    execFileSync('git', ['restore', '--staged', 'f.ts'], { cwd: dir });

    const result = await classifyIndexedImages(
      dir,
      'unstaged',
      { 'f.ts': sha256(BEFORE) },
      files,
      preImages,
    );
    expect(result.neither).toEqual([]);
    expect(result.preImage.get(files[0])).toEqual([{ startLine: 3, endLine: 3 }]);
  });

  it('hashes the checked-out bytes under core.autocrlf, as analyze read them', async () => {
    const dir = editedRepo((d) =>
      execFileSync('git', ['config', 'core.autocrlf', 'true'], { cwd: d }),
    );
    // Re-checkout so the committed file is written through the EOL filter.
    execFileSync('git', ['checkout', '-q', 'HEAD', '--', 'f.ts'], { cwd: dir });
    const analyzed = readFileSync(path.join(dir, 'f.ts'));
    writeFileSync(path.join(dir, 'f.ts'), AFTER.replace(/\n/g, '\r\n'));
    expect((await classify(dir, 'unstaged', { 'f.ts': sha256(analyzed) })).pre).toEqual(['f.ts']);
  });

  it.each([
    ['added before CRLF', 'a\r\nb', 'a\r\r\nb'],
    ['removed before CRLF', 'a\r\r\nb', 'a\r\nb'],
    ['added inside a line', 'ab', 'a\rb'],
  ])('preserves a literal CR %s in a staged template', async (_case, indexed, staged) => {
    const dir = tempDirs.dir();
    initRepo(dir);
    const file = path.join(dir, 'f.ts');
    writeFileSync(file, 'export const s = 0;\n');
    commitAll(dir, 'init');
    const source = (body: string) => `export const s = \`${body}\`;\n`;
    writeFileSync(file, source(staged));
    execFileSync('git', ['add', 'f.ts'], { cwd: dir });

    const classifySource = (text: string) => classify(dir, 'staged', { 'f.ts': sha256(text) });
    expect(await classifySource(source(indexed))).toEqual({ pre: [], neither: ['f.ts'] });
    const post = { pre: [], neither: [] };
    expect(await classifySource(source(staged))).toEqual(post);
    expect(await classifySource(source(staged).replace(';\n', ';\r\n'))).toEqual(post);
  });

  // An editor can save other line endings than a checkout writes.
  const crlf = (text: string) => text.replaceAll('\n', '\r\n');
  it.each([
    { analyzed: 'LF', autocrlf: 'true', before: BEFORE, after: AFTER },
    { analyzed: 'CRLF', autocrlf: 'input', before: crlf(BEFORE), after: crlf(AFTER) },
  ])(
    'matches a file analyzed with $analyzed under core.autocrlf=$autocrlf',
    async ({ autocrlf, before, after }) => {
      const dir = editedRepo((d) =>
        execFileSync('git', ['config', 'core.autocrlf', autocrlf], { cwd: d }),
      );
      const oldSide = { pre: ['f.ts'], neither: [] };
      expect(await classify(dir, 'unstaged', { 'f.ts': sha256(before) })).toEqual(oldSide);
      execFileSync('git', ['add', 'f.ts'], { cwd: dir, stdio: 'pipe' });
      expect(await classify(dir, 'staged', { 'f.ts': sha256(before) })).toEqual(oldSide);
      expect(await classify(dir, 'staged', { 'f.ts': sha256(after) })).toEqual({
        pre: [],
        neither: [],
      });
    },
  );
});

describe('stagedRangeToHead', () => {
  // HEAD lines 5-6 replaced by staged lines 5-7: staged lines after 7 sit one lower in HEAD.
  const replaced = [{ oldStart: 5, oldCount: 2, newStart: 5, newCount: 3 }];
  // HEAD lines 5-6 deleted: staged line 5 is HEAD line 7.
  const deleted = [{ oldStart: 5, oldCount: 2, newStart: 4, newCount: 0 }];
  // Three lines inserted after HEAD line 5, as staged lines 6-8.
  const inserted = [{ oldStart: 5, oldCount: 0, newStart: 6, newCount: 3 }];

  it('keeps lines above every staged hunk where they are', () => {
    expect(stagedRangeToHead({ startLine: 2, endLine: 3 }, replaced)).toEqual({
      startLine: 2,
      endLine: 3,
    });
  });

  it('shifts lines below a staged hunk by its net line count', () => {
    expect(stagedRangeToHead({ startLine: 9, endLine: 9 }, replaced)).toEqual({
      startLine: 8,
      endLine: 8,
    });
    expect(stagedRangeToHead({ startLine: 5, endLine: 5 }, deleted)).toEqual({
      startLine: 7,
      endLine: 7,
    });
  });

  it('maps a staged-added line to the HEAD lines its hunk replaced', () => {
    expect(stagedRangeToHead({ startLine: 6, endLine: 6 }, replaced)).toEqual({
      startLine: 5,
      endLine: 6,
    });
  });

  it('maps a line inside a staged pure insertion to the gap it sits in', () => {
    expect(stagedRangeToHead({ startLine: 7, endLine: 7 }, inserted)).toEqual({
      startLine: 6,
      endLine: 5,
    });
  });

  it('keeps an insertion gap a gap', () => {
    expect(stagedRangeToHead({ startLine: 10, endLine: 9 }, inserted)).toEqual({
      startLine: 7,
      endLine: 6,
    });
  });

  it('puts a gap next to a staged deletion over the deleted HEAD lines', () => {
    expect(stagedRangeToHead({ startLine: 5, endLine: 4 }, deleted)).toEqual({
      startLine: 5,
      endLine: 6,
    });
  });
});
