/**
 * Which side of a diff does the index hold for each modified file? (#4136)
 *
 * `detect_changes` maps hunks onto indexed symbols by line. The documented
 * pre-commit flow is analyze, edit, then `detect_changes`, so the graph still
 * holds the PRE-image of an edited file, while a branch review against an
 * older base runs on an index of the POST-image. Mapping the wrong side lands
 * every hunk after an inserted or removed line on the wrong symbol and never
 * reports a deleted function.
 *
 * `meta.fileHashes` records the SHA-256 of the exact bytes `analyze` read, so
 * the side is checked rather than assumed: hash the diff's new side, then its
 * old side, and compare each with the recorded hash.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { mapConcurrent } from '../lib/utils.js';
import { computeFileHash } from './file-hash.js';
import type { DiffHunk, FileDiff, FileDiffPreImage } from './git.js';
import { loadMeta } from './repo-meta.js';
import { metadataMatchesGraph } from './vector-generation.js';

const execFileAsync = promisify(execFile);
const NULL_BLOB = /^0+$/;
/** Hash checks in flight at once: each is a file read or one `git` process. */
const HASH_CONCURRENCY = 8;

/**
 * The bytes a checkout of `blob` at `filePath` writes (smudge and EOL filters
 * applied, as `analyze` read them from disk), hashed. `null` when git cannot
 * produce them.
 */
async function hashCheckedOutBlob(
  cwd: string,
  blob: string,
  filePath: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['cat-file', '--filters', `--path=${filePath}`, blob],
      { cwd, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: 30_000, windowsHide: true },
    );
    return createHash('sha256').update(stdout).digest('hex');
  } catch {
    return null;
  }
}

/** Which side of its diff the index holds for each modified, indexed file. */
export interface IndexedImages {
  /**
   * Files indexed as their diff's OLD side, with their old-side hunks. For an
   * unstaged diff over staged edits whose index holds HEAD, the hunks are
   * translated into HEAD's line space.
   */
  preImage: Map<FileDiff, DiffHunk[]>;
  /**
   * Indexed files whose recorded hash matches neither side (a third revision,
   * a branch switch without re-analyzing) or could not be checked. Neither
   * side's ranges fit their graph rows, so no verdict on them can be trusted.
   */
  neither: FileDiff[];
}

/**
 * Compare each modified file's recorded hash with its diff's new side, then its
 * old side. A post-image match keeps the post-image mapping `detect_changes`
 * has always used, as does a file with no recorded hash. For `unstaged`, whose
 * old side is the staged blob, a HEAD match also counts: the old-side hunks are
 * carried through the staged diff into HEAD's lines. Added and deleted
 * files are not considered: deleted files already map with their old side.
 *
 * `scope` is the `detect_changes` scope: for `staged` the new side is the
 * index blob, for every other scope it is the working-tree file in `cwd`.
 */
export async function classifyIndexedImages(
  cwd: string,
  scope: string,
  fileHashes: Readonly<Record<string, string>>,
  files: readonly FileDiff[],
  preImages: ReadonlyMap<FileDiff, FileDiffPreImage>,
): Promise<IndexedImages> {
  // `fileHashes` comes from JSON.parse: an inherited key such as `constructor`
  // is not a recorded hash.
  const recorded = (filePath: string): string | undefined =>
    Object.hasOwn(fileHashes, filePath) && typeof fileHashes[filePath] === 'string'
      ? fileHashes[filePath]
      : undefined;
  const result: IndexedImages = { preImage: new Map(), neither: [] };
  const candidates: { file: FileDiff; hunks: DiffHunk[]; oldBlob: string; newBlob: string }[] = [];
  for (const file of files) {
    const { hunks, oldBlob, newBlob } = preImages.get(file) ?? {};
    if (!hunks || !oldBlob || !newBlob || file.hunks.length === 0) continue;
    if (NULL_BLOB.test(oldBlob) || NULL_BLOB.test(newBlob)) continue;
    const oldPath = file.oldFilePath ?? file.filePath;
    if (recorded(file.filePath) === undefined && recorded(oldPath) === undefined) continue;
    candidates.push({ file, hunks, oldBlob, newBlob });
  }

  const sides = await mapConcurrent(
    candidates,
    async ({ file, hunks, oldBlob, newBlob }): Promise<'post' | 'neither' | DiffHunk[]> => {
      const indexedNew = recorded(file.filePath);
      if (indexedNew !== undefined) {
        const newHash =
          scope === 'staged'
            ? await hashCheckedOutBlob(cwd, newBlob, file.filePath)
            : await computeFileHash(path.join(cwd, file.filePath));
        if (newHash === indexedNew) return 'post';
      }
      const oldPath = file.oldFilePath ?? file.filePath;
      const indexedOld = recorded(oldPath);
      if (indexedOld === undefined) return 'neither';
      if ((await hashCheckedOutBlob(cwd, oldBlob, oldPath)) === indexedOld) return hunks;
      // Analyze, stage part of the work, keep editing: the unstaged diff's old
      // side is the staged blob, but the index still holds HEAD. Carry the
      // ranges back through the staged diff into HEAD's line space.
      if (
        scope === 'unstaged' &&
        (await hashCheckedOutBlob(cwd, `HEAD:${oldPath}`, oldPath)) === indexedOld
      ) {
        const staged = await stagedHunkHeaders(cwd, oldPath);
        if (staged) return hunks.map((hunk) => stagedRangeToHead(hunk, staged));
      }
      return 'neither';
    },
    { concurrency: HASH_CONCURRENCY },
  );

  candidates.forEach(({ file }, i) => {
    const side = sides[i] ?? 'neither';
    if (Array.isArray(side)) result.preImage.set(file, side);
    else if (side === 'neither') result.neither.push(file);
  });
  return result;
}

/** Line counts from one `-U0` hunk header, `@@ -oldStart,oldCount +newStart,newCount @@`. */
export interface HunkHeader {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The `HEAD`-to-index hunks of one file, in order. `null` when git fails. */
async function stagedHunkHeaders(cwd: string, filePath: string): Promise<HunkHeader[] | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        // The path is a file name, not a pattern (`:` magic, `*` globs).
        '--literal-pathspecs',
        'diff',
        '--cached',
        // Match the unstaged diff so a CRLF conversion does not widen its hunks.
        '--ignore-cr-at-eol',
        '--no-ext-diff',
        '--no-renames',
        '--color=never',
        '--inter-hunk-context=0',
        '-U0',
        '--',
        filePath,
      ],
      { cwd, maxBuffer: 256 * 1024 * 1024, timeout: 30_000, windowsHide: true },
    );
    const headers: HunkHeader[] = [];
    for (const line of stdout.split('\n')) {
      const m = HUNK_HEADER.exec(line);
      if (!m) continue;
      headers.push({
        oldStart: Number(m[1]),
        oldCount: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newCount: m[4] === undefined ? 1 : Number(m[4]),
      });
    }
    return headers;
  } catch {
    return null;
  }
}

/**
 * Where staged line `line` sits in HEAD. A line the staged diff added has no
 * HEAD counterpart, so it takes the HEAD lines that hunk replaced: their first
 * (`edge: 'start'`) or last (`'end'`) line, or the gap a pure insertion sits in.
 */
function stagedLineToHead(
  line: number,
  staged: readonly HunkHeader[],
  edge: 'start' | 'end',
): number {
  let shift = 0;
  for (const h of staged) {
    // A pure deletion sits after staged line `newStart`; an addition covers
    // staged lines newStart .. newStart + newCount - 1.
    const lastStaged = h.newCount === 0 ? h.newStart : h.newStart + h.newCount - 1;
    if (line > lastStaged) {
      shift += h.oldCount - h.newCount;
      continue;
    }
    if (h.newCount === 0 || line < h.newStart) break;
    // A pure insertion is an empty range starting after oldStart.
    const firstHead = h.oldCount === 0 ? h.oldStart + 1 : h.oldStart;
    return edge === 'start' ? firstHead : firstHead + h.oldCount - 1;
  }
  return line + shift;
}

/**
 * Translate a range in the staged file's line space (an unstaged diff's old
 * side, possibly an empty insertion gap) into HEAD's line space.
 */
export function stagedRangeToHead(range: DiffHunk, staged: readonly HunkHeader[]): DiffHunk {
  const startLine = stagedLineToHead(range.startLine, staged, 'start');
  const endLine = stagedLineToHead(range.endLine, staged, 'end');
  // A gap that straddles a staged deletion lands where the deleted HEAD lines were.
  if (startLine > endLine + 1) return { startLine: endLine + 1, endLine: startLine - 1 };
  return { startLine, endLine };
}

/**
 * The per-file hashes recorded for the graph at `lbugPath`, or `undefined` when
 * there are none or they belong to a different graph generation.
 */
export async function loadIndexedFileHashes(
  lbugPath: string,
): Promise<Readonly<Record<string, string>> | undefined> {
  const metaDir = path.dirname(lbugPath);
  let meta: Awaited<ReturnType<typeof loadMeta>>;
  try {
    meta = await loadMeta(metaDir);
  } catch {
    return undefined;
  }
  if (!meta?.fileHashes) return undefined;
  if (
    (meta.graphPath !== undefined || meta.graphGeneration) &&
    !metadataMatchesGraph(metaDir, meta, lbugPath)
  ) {
    return undefined;
  }
  return meta.fileHashes;
}
