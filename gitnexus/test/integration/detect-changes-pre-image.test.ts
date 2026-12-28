/**
 * `detect_changes` when the index holds the PRE-image of a modified file (#4136).
 *
 * The documented flow is analyze, edit, then `detect_changes` before commit, so
 * the graph's line ranges come from the bytes `analyze` read, not from the edited
 * file. Mapping the diff's post-image (`+`) ranges onto those symbols lands every
 * hunk after an inserted or removed line on the wrong symbol, and a deleted
 * function is never reported. `meta.fileHashes` records the SHA-256 of the exact
 * bytes analyzed, so the backend can tell which image the graph holds and map
 * the matching side of each hunk.
 */
import { it, expect, beforeAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'fs';
import path from 'path';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';
import { INDEX_METADATA_FILE } from '../../src/storage/storage-constants.js';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';

vi.mock('../../src/storage/repo-manager.js', async () => ({
  loadMeta: (await import('../../src/storage/repo-meta.js')).loadMeta,
  listRegisteredRepos: vi.fn().mockResolvedValue([]),
  cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
  findSiblingClones: vi.fn().mockResolvedValue([]),
}));

const tempDirs = createTempDirPool('gnx-preimage-');

/** The minimal case from #4136, one function per line. */
const UTIL = [
  'export function first() { return 0; }',
  'export function helper() { return 1; }',
  'export function second() { return 2; }',
  'export function third() { return helper(3); }',
  'export function fourth() { return 4; }',
  '',
].join('\n');

const NAMES = ['first', 'helper', 'second', 'third', 'fourth'];

/** A second file whose index stays current, so its evidence must survive a stale util.ts. */
const OTHER = [
  'export function alpha() { return 1; }',
  'export function beta() { return 2; }',
  '',
].join('\n');

/** A function spanning several lines, to insert a line inside a symbol. */
const WIDE = [
  'export function wide() {',
  '  const a = 1;',
  '  const b = 2;',
  '  return a + b;',
  '}',
  '',
].join('\n');

const fnNode = (file: string, name: string, line: number) =>
  `CREATE (fn:Function {id: 'Function:${file}:${name}', name: '${name}', filePath: '${file}', startLine: ${line}, endLine: ${line}, isExported: true})`;

/** One process per symbol the stale-index case could touch, to see which ones it reports. */
const processOf = (file: string, name: string) => [
  `CREATE (p:Process {id: 'proc-${name}', label: '${name} flow', heuristicLabel: '${name} flow', processType: 'intra_community', stepCount: 1, communities: []})`,
  `MATCH (fn:Function {id: 'Function:${file}:${name}'}), (p:Process {id: 'proc-${name}'}) CREATE (fn)-[:CodeRelation {type: 'STEP_IN_PROCESS', confidence: 1.0, reason: 'trace-detection', step: 1}]->(p)`,
];

/** The graph `analyze` would hold: 0-based, one line per function. */
const SEED = [
  ...NAMES.map((name, line) => fnNode('util.ts', name, line)),
  fnNode('other.ts', 'alpha', 0),
  fnNode('other.ts', 'beta', 1),
  `CREATE (fn:Function {id: 'Function:wide.ts:wide', name: 'wide', filePath: 'wide.ts', startLine: 0, endLine: 4, isExported: true})`,
  ...processOf('util.ts', 'second'),
  ...processOf('other.ts', 'alpha'),
];

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

type DetectChangesResult = {
  error?: unknown;
  summary: { changed_count: number; risk_level: string };
  changed_symbols: { name: string }[];
  affected_processes: { id: string }[];
  unmapped_files?: string[];
  partial?: boolean;
};

withTestLbugDB(
  'detect-changes-pre-image',
  (handle) => {
    let backend: LocalBackend;
    let repoDir: string;

    beforeAll(() => {
      const ext = handle as typeof handle & { _backend?: LocalBackend; _repoDir?: string };
      if (!ext._backend || !ext._repoDir) throw new Error('afterSetup did not run');
      backend = ext._backend;
      repoDir = ext._repoDir;
    });

    /** Reset util.ts to the analyzed bytes, apply `edit`, and run the gate. */
    async function changedNames(edit: (lines: string[]) => string[], scope = 'unstaged') {
      execFileSync('git', ['checkout', '-q', 'HEAD', '--', 'util.ts'], { cwd: repoDir });
      writeFileSync(path.join(repoDir, 'util.ts'), edit(UTIL.split('\n')).join('\n'));
      if (scope === 'staged') execFileSync('git', ['add', 'util.ts'], { cwd: repoDir });
      const result = (await backend.callTool('detect_changes', { scope })) as DetectChangesResult;
      if (scope === 'staged') execFileSync('git', ['reset', '-q'], { cwd: repoDir });
      expect(result.error).toBeUndefined();
      return result.changed_symbols.map((s) => s.name).sort();
    }

    it('maps an edit below inserted lines onto the edited symbol', async () => {
      const names = await changedNames((lines) => [
        '// a',
        '// b',
        '// c',
        ...lines.map((l) => l.replace('helper(3)', 'helper(33)')),
      ]);
      expect(names).toEqual(['third']);
    });

    it('reports a deleted function, not its neighbour', async () => {
      expect(await changedNames((lines) => lines.filter((l) => !l.includes('helper()')))).toEqual([
        'helper',
      ]);
    });

    it('reports a deleted last function, not the one above it', async () => {
      expect(await changedNames((lines) => lines.filter((l) => !l.includes('fourth')))).toEqual([
        'fourth',
      ]);
    });

    it('maps staged changes the same way', async () => {
      expect(
        await changedNames((lines) => lines.filter((l) => !l.includes('helper()')), 'staged'),
      ).toEqual(['helper']);
    });

    it('does not claim either neighbour of a line inserted between two symbols', async () => {
      // In the pre-image the insertion is a gap between `second` and `third`:
      // it changes neither symbol's text.
      expect(
        await changedNames((lines) => [...lines.slice(0, 3), '// new', ...lines.slice(3)]),
      ).toEqual([]);
    });

    it('reports the symbol a line is inserted inside', async () => {
      // In the pre-image a pure insertion is the empty range between two old
      // lines. It must still match the symbol that spans that gap.
      const lines = WIDE.split('\n');
      writeFileSync(
        path.join(repoDir, 'wide.ts'),
        [...lines.slice(0, 2), '  const c = 3;', ...lines.slice(2)].join('\n'),
      );
      execFileSync('git', ['checkout', '-q', 'HEAD', '--', 'util.ts'], { cwd: repoDir });
      const result = (await backend.callTool('detect_changes', {
        scope: 'unstaged',
      })) as DetectChangesResult;
      execFileSync('git', ['checkout', '-q', 'HEAD', '--', 'wide.ts'], { cwd: repoDir });
      expect(result.error).toBeUndefined();
      expect(result.changed_symbols.map((s) => s.name)).toEqual(['wide']);
    });

    it.each(['util.ts', 'moved util.ts'])(
      'maps an unstaged edit in %s back to HEAD after a staged deletion',
      async (destination) => {
        // GitNexus indexed HEAD. Removing `first` in the Git index shifts the
        // lines in the staged blob that Git uses as the base of the unstaged
        // diff. Only the later edit to `third` should be reported.
        const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir });
        const file = path.join(repoDir, destination);
        const renamed = destination !== 'util.ts';
        git('checkout', '-q', 'HEAD', '--', 'util.ts');
        if (renamed) git('mv', 'util.ts', destination);
        try {
          const staged = UTIL.split('\n').slice(1).join('\n');
          writeFileSync(file, staged);
          git('add', destination);
          writeFileSync(file, staged.replace('helper(3)', 'helper(33)'));
          const result = (await backend.callTool('detect_changes', {
            scope: 'unstaged',
          })) as DetectChangesResult;
          expect(result.error).toBeUndefined();
          expect(result.partial).toBeUndefined();
          expect(result.unmapped_files).toBeUndefined();
          expect(result.changed_symbols).toMatchObject([{ filePath: 'util.ts', name: 'third' }]);
        } finally {
          if (renamed) git('mv', destination, 'util.ts');
          git('checkout', '-q', 'HEAD', '--', 'util.ts');
        }
      },
    );

    it.each([
      {
        change: 'edits on either side of a staged deletion',
        staged: UTIL.split('\n')
          .filter((line) => !line.includes('function second'))
          .join('\n'),
        edit: (text: string) =>
          text.replace('return 1', 'return 11').replace('helper(3)', 'helper(33)'),
        names: ['helper', 'third'],
      },
      {
        change: 'an edit to a new first line',
        staged: 'export function added() { return 8; }\n' + UTIL,
        edit: (text: string) => text.replace('return 8', 'return 88'),
        names: [],
      },
    ])(
      'limits unstaged matches to the actual HEAD symbols for $change',
      async ({ staged, edit, names }) => {
        const file = path.join(repoDir, 'util.ts');
        try {
          writeFileSync(file, staged);
          execFileSync('git', ['add', 'util.ts'], { cwd: repoDir });
          writeFileSync(file, edit(staged));
          const result = (await backend.callTool('detect_changes', {
            scope: 'unstaged',
          })) as DetectChangesResult;
          expect(result.error).toBeUndefined();
          expect(result.changed_symbols.map((symbol) => symbol.name).sort()).toEqual(names);
          expect(result.affected_processes).toEqual([]);
          // A new first line has no HEAD counterpart. Preserve the unmapped
          // source warning instead of giving an empty diff a clean verdict.
          expect(result.unmapped_files).toEqual(names.length ? undefined : ['util.ts']);
          expect(result.partial).toBe(names.length ? undefined : true);
        } finally {
          execFileSync('git', ['checkout', '-q', 'HEAD', '--', 'util.ts'], { cwd: repoDir });
        }
      },
    );

    // Last: it commits, so HEAD no longer holds the analyzed bytes afterwards.
    it('maps no symbol of a file whose index holds neither side, and still maps the others', async () => {
      // analyze, commit an edit, edit again and stage: the staged diff's old
      // side is the commit, its new side the index, and the graph neither.
      // Dropping `first` shifts `third` onto the line the graph has for
      // `second`, so either side's ranges would name a wrong, real symbol.
      // other.ts is staged with it, and its index still holds the old side.
      const committed = UTIL.split('\n').filter((l) => !l.includes('first'));
      writeFileSync(path.join(repoDir, 'util.ts'), committed.join('\n'));
      execFileSync('git', ['commit', '-qam', 'drop first'], { cwd: repoDir });
      writeFileSync(
        path.join(repoDir, 'util.ts'),
        committed.map((l) => l.replace('helper(3)', 'helper(33)')).join('\n'),
      );
      writeFileSync(path.join(repoDir, 'other.ts'), OTHER.replace('return 1', 'return 11'));
      execFileSync('git', ['add', 'util.ts', 'other.ts'], { cwd: repoDir });
      const result = (await backend.callTool('detect_changes', {
        scope: 'staged',
      })) as DetectChangesResult;
      expect(result.error).toBeUndefined();
      expect(result.partial).toBe(true);
      expect(result.summary.risk_level).toBe('unknown');
      expect(result.changed_symbols.map((s) => s.name)).toEqual(['alpha']);
      expect(result.affected_processes.map((p) => p.id)).toEqual(['proc-alpha']);
      expect(result.unmapped_files).toEqual(['util.ts']);
    });
  },
  {
    seed: SEED,
    poolAdapter: true,
    afterSetup: async (handle) => {
      const repoDir = tempDirs.dir();
      writeFileSync(path.join(repoDir, 'util.ts'), UTIL);
      writeFileSync(path.join(repoDir, 'other.ts'), OTHER);
      writeFileSync(path.join(repoDir, 'wide.ts'), WIDE);
      initGitRepo(repoDir);
      // The recorded hash is of LF UTIL; keep checkouts LF on autocrlf hosts.
      execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir });
      commitAll(repoDir, 'init');
      // What `analyze` records: the SHA-256 of the exact bytes it indexed.
      writeFileSync(
        path.join(handle.tmpHandle.dbPath, INDEX_METADATA_FILE),
        JSON.stringify({
          fileHashes: {
            'util.ts': sha256(UTIL),
            'other.ts': sha256(OTHER),
            'wide.ts': sha256(WIDE),
          },
        }),
      );
      vi.mocked(listRegisteredRepos).mockResolvedValue([
        {
          name: 'preimage-repo',
          path: repoDir,
          storagePath: handle.tmpHandle.dbPath,
          indexedAt: new Date().toISOString(),
          lastCommit: 'abc1234',
          stats: { files: 3, nodes: NAMES.length + 3, communities: 0, processes: 2 },
        },
      ]);
      const backend = new LocalBackend();
      await backend.init();
      const ext = handle as typeof handle & { _backend?: LocalBackend; _repoDir?: string };
      ext._backend = backend;
      ext._repoDir = repoDir;
    },
  },
);
