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
import { loadMeta, type RepoMeta } from './repo-meta.js';
import { metadataMatchesGraph } from './vector-generation.js';

const execFileAsync = promisify(execFile);
const NULL_BLOB = /^0+$/;
/** Hash checks in flight at once: each is a file read or one `git` process. */
const HASH_CONCURRENCY = 8;

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/**
 * Is `indexedHash` the hash of the bytes a checkout of `blob` at `filePath`
 * writes (smudge and EOL filters applied, as `analyze` read them from disk)?
 * The file `analyze` read may have other line endings than a checkout: with
 * `core.autocrlf=true`, the default of Git for Windows, an editor can still save
 * LF. Its lines are the same, so both EOL forms count. `false` when git cannot
 * produce the bytes.
 */
async function indexHoldsBlob(
  cwd: string,
  blob: string,
  filePath: string,
  indexedHash: string,
): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['cat-file', '--filters', `--path=${filePath}`, blob],
      { cwd, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: 30_000, windowsHide: true },
    );
    if (sha256(stdout) === indexedHash) return true;
    // latin1 keeps every other byte as it is, whatever the file's encoding.
    const text = stdout.toString('latin1');
    // In CRCRLF the first CR is content. Folding the pair to LF would
    // turn that literal CR into part of a new line ending.
    const lf = text.replaceAll(/(?<!\r)\r\n/g, '\n');
    if (lf !== text && sha256(Buffer.from(lf, 'latin1')) === indexedHash) return true;
    const crlf = text.replaceAll(/(?<!\r)\n/g, '\r\n');
    return crlf !== text && sha256(Buffer.from(crlf, 'latin1')) === indexedHash;
  } catch {
    return false;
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
  /** Staged destinations whose unstaged hunks map to an indexed HEAD path. */
  stagedRenameSources: Map<string, string>;
  /**
   * Indexed files whose recorded hash matches neither side (a third revision,
   * a branch switch without re-analyzing) or could not be checked. Neither
   * side's ranges fit their graph rows, so no verdict on them can be trusted.
   */
  neither: FileDiff[];
}

interface StagedRename {
  source: string;
  headBlob: string;
  stagedBlob: string;
}

/** Pin the HEAD object before hashing it so a later checkout cannot change the diff. */
async function headBlobAt(cwd: string, filePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--verify', '--end-of-options', `HEAD:${filePath}`],
      { cwd, timeout: 30_000, windowsHide: true },
    );
    return stdout.trim();
  } catch {
    return null;
  }
}

/** An empty map certifies no staged renames. A failed probe cannot do that. */
async function readStagedRenames(cwd: string): Promise<Map<string, StagedRename> | null> {
  const renames = new Map<string, StagedRename>();
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        'diff',
        '--cached',
        '--no-ext-diff',
        '--find-renames',
        '--diff-filter=R',
        '--raw',
        '--no-abbrev',
        '-z',
        '--',
      ],
      { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 30_000, windowsHide: true },
    );
    // Each raw rename record has three NUL-delimited fields, even for paths
    // containing spaces, tabs or newlines. Keep both blob IDs for range mapping.
    const fields = stdout.split('\0');
    if ((fields.length - 1) % 3 !== 0 || fields.at(-1) !== '') return null;
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const header = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) R\d+$/.exec(fields[i]);
      if (!header || !fields[i + 1] || !fields[i + 2]) return null;
      renames.set(fields[i + 2], {
        source: fields[i + 1],
        headBlob: header[1],
        stagedBlob: header[2],
      });
    }
  } catch {
    return null;
  }
  return renames;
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
  const result: IndexedImages = {
    preImage: new Map(),
    stagedRenameSources: new Map(),
    neither: [],
  };
  const candidates: {
    file: FileDiff;
    hunks: DiffHunk[];
    oldBlob: string;
    newBlob: string;
    rename?: StagedRename;
  }[] = [];
  let renameProbe: Promise<Map<string, StagedRename> | null> | undefined;
  for (const file of files) {
    const { hunks, oldBlob, newBlob } = preImages.get(file) ?? {};
    if (!hunks || !oldBlob || !newBlob || file.hunks.length === 0) continue;
    if (NULL_BLOB.test(oldBlob) || NULL_BLOB.test(newBlob)) continue;
    let rename: StagedRename | undefined;
    const indexedNew = recorded(file.filePath);
    if (scope === 'unstaged' && !file.oldFilePath && indexedNew === undefined) {
      // Share even a failed probe across all destinations. Without a reliable
      // source path, a suffix match might attribute the edit to another file.
      renameProbe ??= readStagedRenames(cwd);
      const renames = await renameProbe;
      if (!renames) {
        result.neither.push(file);
        continue;
      }
      rename = renames.get(file.filePath);
    }
    const original = rename?.source ?? file.oldFilePath ?? file.filePath;
    if (indexedNew === undefined && recorded(original) === undefined) continue;
    candidates.push({ file, hunks, oldBlob, newBlob, rename });
  }

  const sides = await mapConcurrent(
    candidates,
    async ({ file, hunks, oldBlob, newBlob, rename }): Promise<'post' | 'neither' | DiffHunk[]> => {
      const indexedNew = recorded(file.filePath);
      if (indexedNew !== undefined) {
        const holdsNew =
          scope === 'staged'
            ? await indexHoldsBlob(cwd, newBlob, file.filePath, indexedNew)
            : (await computeFileHash(path.join(cwd, file.filePath))) === indexedNew;
        if (holdsNew) return 'post';
      }
      const oldPath = rename?.source ?? file.oldFilePath ?? file.filePath;
      const indexedOld = recorded(oldPath);
      if (indexedOld === undefined) return 'neither';
      // The staging area may have changed since the unstaged diff was read.
      if (rename && !rename.stagedBlob.startsWith(oldBlob)) return 'neither';
      if (!rename && (await indexHoldsBlob(cwd, oldBlob, oldPath, indexedOld))) return hunks;
      // Git compares unstaged edits to the staged blob. If GitNexus indexed
      // HEAD, carry those ranges back through the staged diff at the old path.
      if (scope !== 'unstaged') return 'neither';
      const headBlob = rename?.headBlob ?? (await headBlobAt(cwd, oldPath));
      if (!headBlob || !(await indexHoldsBlob(cwd, headBlob, oldPath, indexedOld)))
        return 'neither';
      if (rename?.stagedBlob === headBlob) return hunks;
      const staged = await stagedHunkHeaders(cwd, headBlob, rename?.stagedBlob ?? oldBlob);
      return staged ? stagedHunksToHead(hunks, staged) : 'neither';
    },
    { concurrency: HASH_CONCURRENCY },
  );

  candidates.forEach(({ file, rename }, i) => {
    const side = sides[i] ?? 'neither';
    if (Array.isArray(side)) {
      result.preImage.set(file, side);
      if (rename) result.stagedRenameSources.set(file.filePath, rename.source);
    } else if (side === 'neither') result.neither.push(file);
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
async function stagedHunkHeaders(
  cwd: string,
  headBlob: string,
  stagedBlob: string,
): Promise<HunkHeader[] | null> {
  try {
    // The live index may have changed since Git produced the unstaged hunks.
    // Comparing the captured objects also works across a staged rename.
    const { stdout } = await execFileAsync(
      'git',
      [
        'diff',
        // Match the unstaged diff so a CRLF conversion does not widen its hunks.
        '--ignore-cr-at-eol',
        '--no-ext-diff',
        '--no-renames',
        '--color=never',
        '--inter-hunk-context=0',
        '-U0',
        headBlob,
        stagedBlob,
        '--',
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

/** An unstaged hunk can cross lines removed only in the staging area. */
function stagedHunksToHead(hunks: readonly DiffHunk[], staged: readonly HunkHeader[]): DiffHunk[] {
  const result: DiffHunk[] = [];
  for (const hunk of hunks) {
    const mapped = stagedRangeToHead(hunk, staged);
    // As in applyHunkHeader, there is no symbol before HEAD line one. A
    // zero-based conversion would clamp both ends of [1, 0] onto that line.
    if (mapped.endLine === 0) continue;
    for (const gap of staged) {
      if (gap.newStart >= hunk.endLine) break;
      if (gap.newCount !== 0 || gap.newStart < hunk.startLine) continue;
      result.push({ startLine: mapped.startLine, endLine: gap.oldStart - 1 });
      mapped.startLine = gap.oldStart + gap.oldCount;
    }
    result.push(mapped);
  }
  return result;
}

/**
 * The per-file hashes recorded for the graph at `lbugPath`, or `undefined` when
 * there are none or they belong to a different graph generation. Reuse the
 * metadata already checked for coverage when the caller has a snapshot.
 */
export async function loadIndexedFileHashes(
  lbugPath: string,
  snapshot?: RepoMeta,
): Promise<Readonly<Record<string, string>> | undefined> {
  const meta = snapshot ?? (await loadMeta(path.dirname(lbugPath)).catch(() => null));
  if (!meta?.fileHashes) return undefined;
  if (
    (meta.graphPath !== undefined || meta.graphGeneration) &&
    !metadataMatchesGraph(path.dirname(lbugPath), meta, lbugPath)
  ) {
    return undefined;
  }
  return meta.fileHashes;
}
