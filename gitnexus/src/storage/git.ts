import { execFile, execFileSync, execSync, spawnSync } from 'child_process';
import {
  accessSync,
  constants as fsConstants,
  statSync,
  existsSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import path from 'path';
import { promisify } from 'util';
import os from 'os';
import { logger } from '../core/logger.js';
import { toZeroBasedLine } from '../core/ingestion/utils/line-base.js';
import { GITNEXUS_MANAGED_PATH_EXCLUDES, isGitNexusManagedPath } from './gitnexus-managed-paths.js';

// Git utilities for repository detection, commit tracking, and diff analysis

const chompGitOutput = (value: Buffer): string => {
  const output = value.toString();
  // Git appends a line terminator. On POSIX a trailing CR can belong to the
  // actual pathname, so strip CRLF only on Windows.
  if (process.platform === 'win32' && output.endsWith('\r\n')) return output.slice(0, -2);
  return output.endsWith('\n') ? output.slice(0, -1) : output;
};
export function linkedAnalysisSource(repo: string, source: string): string {
  const root = realpathSync(source);
  const gitBin = gitExecutableAbsolute();
  if (!gitBin) throw new Error('Git executable not found on PATH');
  const gitPath = (cwd: string, flag: string) =>
    realpathSync(
      chompGitOutput(
        execFileSync(gitBin, ['rev-parse', '--path-format=absolute', flag], {
          cwd,
          windowsHide: true,
        }),
      ),
    );
  if (
    root === realpathSync(repo) ||
    !lstatSync(path.join(root, '.git')).isFile() ||
    gitPath(root, '--show-toplevel') !== root ||
    gitPath(root, '--git-common-dir') !== gitPath(repo, '--git-common-dir')
  )
    throw new Error('Expected a linked source worktree of the destination repository');
  return root;
}

const GIT_PATH_LIST_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * True when the working tree has uncommitted changes that analyze would
 * re-index, even at a matching HEAD. Excludes GITNEXUS_MANAGED_PATHS so
 * GitNexus's own analyze output never counts as dirty (regression vs PR #1233
 * behavior); whole directory trees are excluded, not just their root entries,
 * because the skill mirror writes across .agents/skills/ and deeper paths.
 * Conservative on any git failure.
 *
 * This drives `analyze`'s up-to-date fast path. It is deliberately coarse:
 * a false "dirty" here costs only a hash diff that finds nothing. `status`
 * reaches for the per-file comparison in core/index-content-drift.ts instead,
 * because there the same false positive is a verdict the user cannot clear
 * (#3077), and falls back to this only when that comparison cannot run.
 */
export const isWorkingTreeDirty = (repoPath: string): boolean => {
  try {
    const out = execFileSync(
      'git',
      ['status', '--porcelain', '--', '.', ...GITNEXUS_MANAGED_PATH_EXCLUDES],
      {
        cwd: repoPath,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        encoding: 'utf8',
      },
    );
    return out.trim().length > 0;
  } catch {
    return true; // conservative on git failure
  }
};

const parsePorcelainPaths = (porcelain: string): string[] => {
  const paths = new Set<string>();
  const records = porcelain.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.length < 4) continue;

    const status = record.slice(0, 2);
    paths.add(record.slice(3));

    // In porcelain v1 `-z` mode, rename/copy source and destination paths are
    // separate NUL records (with no human-facing ` -> ` delimiter). Keep both:
    // either side may be present in the previous coverage set.
    if (status.includes('R') || status.includes('C')) {
      const pairedPath = records[++i];
      if (pairedPath) paths.add(pairedPath);
    }
  }
  return [...paths];
};

const gitPathListExec = {
  stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
  encoding: 'utf8' as const,
  maxBuffer: GIT_PATH_LIST_MAX_BUFFER,
};

const listHiddenIndexPaths = (repoPath: string): string[] => {
  const out = execFileSync('git', ['ls-files', '-v', '-z', '--'], {
    cwd: repoPath,
    windowsHide: true,
    ...gitPathListExec,
  });
  const paths: string[] = [];
  for (const record of out.split('\0')) {
    if (record.length < 3 || record[1] !== ' ') continue;
    const tag = record[0];
    // `S` marks skip-worktree. With `-v`, an assume-unchanged entry's
    // ordinary tag is lower-cased (`H` -> `h`, `S` -> `s`, etc.).
    if (tag === 'S' || (tag >= 'a' && tag <= 'z')) paths.push(record.slice(2));
  }
  return paths;
};

/**
 * Resolve Git in-process for hosts without `which` or `where.exe`.
 * Only absolute PATH entries are independent of the subprocess working
 * directory. Callers must fail closed when no executable is found.
 */
export const gitExecutableAbsolute = (): string | null => {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Not in this directory, or not executable: try the next entry.
    }
  }
  return null;
};

/**
 * Repo-relative paths that are untracked (and not ignored), using the same
 * managed-path excludes as {@link isWorkingTreeDirty}. `null` means the status
 * query failed — callers must not treat that as an empty untracked set.
 *
 * Porcelain `??` only: modified/staged tracked paths are out of scope. Used by
 * `detect_changes` scope `all` so a tracked-vs-HEAD clean result can still name
 * untracked sources that Git's `diff HEAD` never sees (#4177).
 *
 * `repoPath` may be any directory inside the checkout (including a nested path
 * accepted as `detect_changes.worktree`). Status `-- .` is cwd-relative, so
 * this always runs from the worktree toplevel from {@link getGitRoot}; otherwise
 * a root-level untracked source would be invisible from a nested cwd (#4183).
 *
 * `--no-optional-locks` keeps this probe read-only: a plain `git status` can
 * rewrite the index stat cache after a content-identical `touch`, even when
 * nothing is staged (#4183 review).
 */
export const listUntrackedPaths = (repoPath: string): string[] | null => {
  try {
    const root = getGitRoot(repoPath);
    const gitBin = gitExecutableAbsolute();
    if (!root || !gitBin) return null;
    const out = execFileSync(
      gitBin,
      [
        '--no-optional-locks',
        'status',
        '--porcelain=v1',
        // A rename's second NUL-delimited path can itself start with the untracked marker.
        '--no-renames',
        '-z',
        '--untracked-files=all',
        '--',
        '.',
        ...GITNEXUS_MANAGED_PATH_EXCLUDES,
      ],
      { cwd: root, windowsHide: true, ...gitPathListExec },
    );
    const paths = new Set<string>();
    for (const record of out.split('\0')) {
      if (record.length < 4 || record.slice(0, 2) !== '??') continue;
      const rel = record.slice(3);
      if (!isGitNexusManagedPath(rel)) paths.add(rel);
    }
    return [...paths];
  } catch {
    return null;
  }
};

/**
 * Repo-relative paths `git status` reports as dirty or untracked, using the
 * same managed-path excludes as {@link isWorkingTreeDirty}, plus tracked paths
 * whose assume-unchanged or skip-worktree bits can hide content changes from
 * porcelain. `null` means either query failed — callers must not treat that as
 * a clean tree.
 */
export const listWorkingTreeDirtyPaths = (repoPath: string): string[] | null => {
  try {
    const out = execFileSync(
      'git',
      [
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--',
        '.',
        ...GITNEXUS_MANAGED_PATH_EXCLUDES,
      ],
      { cwd: repoPath, windowsHide: true, ...gitPathListExec },
    );
    return [
      ...new Set(
        [...parsePorcelainPaths(out), ...listHiddenIndexPaths(repoPath)].filter(
          (rel) => !isGitNexusManagedPath(rel),
        ),
      ),
    ];
  } catch {
    return null;
  }
};

/**
 * True when the working tree shows exactly the committed tree: nothing dirty
 * or untracked, no path hidden by skip-worktree or assume-unchanged (which is
 * how a sparse checkout leaves files out), and every gitlink checked out as a
 * submodule. `git status` stays clean in all three hidden cases. False on any
 * git failure.
 */
export const isWorkingTreePristine = (repoPath: string): boolean => {
  // Includes every skip-worktree and assume-unchanged path (listHiddenIndexPaths,
  // `git ls-files -v`), so the `--stage` pass below only has to find gitlinks.
  if (listWorkingTreeDirtyPaths(repoPath)?.length !== 0) return false;
  try {
    const out = execFileSync('git', ['ls-files', '--stage', '-z', '--'], {
      cwd: repoPath,
      windowsHide: true,
      ...gitPathListExec,
    });
    for (const record of out.split('\0')) {
      // `<mode> <object> <stage>\t<path>`; mode 160000 is a gitlink.
      if (!record.startsWith('160000 ')) continue;
      const rel = record.slice(record.indexOf('\t') + 1);
      if (!existsSync(path.join(repoPath, rel, '.git'))) return false;
    }
    return true;
  } catch {
    return false;
  }
};

/**
 * Snapshot, per candidate file, whether it is safe for `selfCommitContextFiles`
 * to auto-commit — call this BEFORE `analyze` writes AGENTS.md/CLAUDE.md.
 * A file is safe when it does not exist yet (first-time creation, the normal
 * case) or is currently clean (`git status --porcelain` reports nothing for
 * it). A file that already has an uncommitted user edit is unsafe: without
 * this check `selfCommitContextFiles` cannot tell that edit apart from the
 * stats refresh `analyze` is about to write, and would silently sweep both
 * into one generated-looking commit. Fails closed — a git failure marks the
 * file unsafe rather than assuming it's clean. See #2639 review round 2.
 */
export const snapshotSelfCommitSafety = (
  repoPath: string,
  candidateFiles: string[],
): Map<string, boolean> => {
  const safety = new Map<string, boolean>();
  for (const name of candidateFiles) {
    if (!existsSync(path.join(repoPath, name))) {
      safety.set(name, true);
      continue;
    }
    try {
      const status = execFileSync('git', ['status', '--porcelain', '--', name], {
        cwd: repoPath,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        encoding: 'utf8',
      });
      safety.set(name, status.trim().length === 0);
    } catch {
      safety.set(name, false);
    }
  }
  return safety;
};

/**
 * Best-effort auto-commit for the AGENTS.md/CLAUDE.md files `analyze --self-commit`
 * just (re)wrote. Filters `candidateFiles` down to the ones that actually exist
 * under `repoPath` AND were marked safe by `snapshotSelfCommitSafety` — a file
 * that already had an uncommitted edit before this run is skipped (logged),
 * never swept into the generated commit. Never `git add -A`. `git status
 * --porcelain` (not `diff --quiet`) is deliberate: a first-time `analyze` run
 * creates AGENTS.md/CLAUDE.md fresh, and untracked files never show up in
 * `git diff`, only in `git status` — the same reason `isWorkingTreeDirty`
 * above uses `--porcelain`. If `git commit` fails after `git add` already
 * staged the safe files (e.g. missing git identity), the staged files are
 * reset back to unstaged so the user's index isn't silently left mutated.
 * No-ops silently (never throws) when: none of the candidate files exist or
 * are safe, none changed, or any git step fails. Must never fail the
 * surrounding `analyze` run. See #2639.
 */
export const selfCommitContextFiles = (
  repoPath: string,
  candidateFiles: string[],
  preRunSafety: Map<string, boolean>,
): void => {
  const existing = candidateFiles.filter((name) => existsSync(path.join(repoPath, name)));
  if (existing.length === 0) return;

  const safe = existing.filter((name) => preRunSafety.get(name) === true);
  const skippedDirty = existing.filter((name) => preRunSafety.get(name) !== true);
  if (skippedDirty.length > 0) {
    logger.warn(
      { files: skippedDirty },
      'gitnexus: --self-commit skipping file(s) with uncommitted changes from before this analyze run',
    );
  }
  if (safe.length === 0) return;

  try {
    const status = execFileSync('git', ['status', '--porcelain', '--', ...safe], {
      cwd: repoPath,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      encoding: 'utf8',
    });
    if (status.trim().length === 0) return; // nothing to commit
  } catch {
    return; // git failed (not a repo, git missing, etc.) — nothing to do
  }

  try {
    execFileSync('git', ['add', '--', ...safe], {
      cwd: repoPath,
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch (err) {
    logger.warn({ err, files: safe }, 'gitnexus: --self-commit failed to stage context files');
    return;
  }

  try {
    execFileSync(
      'git',
      ['commit', '-m', 'chore(gitnexus): refresh index stats [skip ci]', '--', ...safe],
      { cwd: repoPath, stdio: 'ignore', windowsHide: true },
    );
  } catch (err) {
    // Commit failed after `git add` already staged `safe` (e.g. missing git
    // identity). Restore the index to its pre-add state for exactly those
    // files rather than leaving them silently staged — `analyze` reporting
    // "success" must not leave the user's index mutated.
    try {
      execFileSync('git', ['reset', '--', ...safe], {
        cwd: repoPath,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      /* best-effort restore; nothing more we can do */
    }
    logger.warn({ err, files: safe }, 'gitnexus: --self-commit failed to commit context files');
  }
};

export const isGitRepo = (repoPath: string): boolean => {
  try {
    execSync('git rev-parse --is-inside-work-tree', {
      cwd: repoPath,
      stdio: 'ignore',
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
};

/**
 * Number of commits from `ancestor` to HEAD, or null when `ancestor` is not
 * an ancestor of HEAD (or git fails). 0 means `ancestor` is HEAD.
 */
export const commitDistanceToHead = (repoPath: string, ancestor: string): number | null => {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, 'HEAD'], {
      cwd: repoPath,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const count = Number(
      execFileSync('git', ['rev-list', '--count', `${ancestor}..HEAD`], {
        cwd: repoPath,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        encoding: 'utf8',
      }).trim(),
    );
    return Number.isInteger(count) ? count : null;
  } catch {
    return null;
  }
};

export const getCurrentCommit = (repoPath: string): string => {
  try {
    return execSync('git rev-parse HEAD', {
      cwd: repoPath,
      // Suppress stderr -- without an explicit stdio option, Node's execSync
      // forwards the child's stderr to the parent process (documented behaviour).
      // When repoPath is not inside a git worktree, git prints
      // "fatal: not a git repository" to stderr, which leaks to the user's
      // terminal even though the error is caught here (#1172).
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
      .toString()
      .trim();
  } catch {
    return '';
  }
};

/**
 * What `HEAD` names, and the files of which at least one changes when it moves:
 * `HEAD`, its branch, and the table lists of a repository that uses reftable. A
 * linked worktree has its own `HEAD` and shares the branches. Any file may be
 * missing, and the branch differs after a checkout. `null` when Git cannot tell.
 */
export const readHeadState = async (
  repoPath: string,
): Promise<{ branch: string; commit: string; files: string[] } | null> => {
  // With `-q`, exit code 1 means a detached HEAD or a branch without a commit.
  const git = async (...args: string[]) => {
    try {
      const { stdout } = await promisify(execFile)('git', args, {
        cwd: repoPath,
        windowsHide: true,
      });
      return stdout.trim();
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return '';
      throw error;
    }
  };
  const tables = 'reftable/tables.list';
  try {
    const [branch, commit, paths] = await Promise.all([
      git('symbolic-ref', '-q', 'HEAD'),
      git('rev-parse', '-q', '--verify', 'HEAD'),
      git('rev-parse', '--git-common-dir', '--git-path', 'HEAD', '--git-path', tables),
    ]);
    const [commonDir, ...own] = paths.split('\n');
    const shared = [tables, ...(branch ? [branch] : [])].map((file) => path.join(commonDir, file));
    const files = [...own, ...shared].map((file) => path.resolve(repoPath, file));
    return { branch, commit, files: [...new Set(files)] };
  } catch {
    return null;
  }
};

/**
 * Remove `user[:password]@` userinfo from an http(s) URL.
 *
 * `git config remote.origin.url` returns whatever was configured, and the
 * HTTPS token form `https://x-access-token:<token>@host/owner/repo` is how
 * CI checkouts and credential helpers routinely authenticate. That string
 * reached `registry.json`, the per-repo meta and the MCP `list_repos`
 * payload verbatim, which turned repository discovery into credential
 * disclosure (#2914).
 *
 * Only `http`/`https` are rewritten. `ssh://git@host/…` and the SCP-like
 * `git@host:owner/repo` carry an SSH *user name*, not a secret, and are part
 * of the remote's identity — dropping it would repoint the sibling-clone
 * fingerprint (#2054) for every already-registered repo.
 *
 * The match is bounded by the authority (`[^/]*` cannot cross the first `/`
 * after the scheme) and greedy to the last `@` in it, so a password
 * containing `@` is removed whole rather than leaving its tail behind.
 */
export const stripUrlCredentials = (url: string): string =>
  url.replace(/^(https?:\/\/)[^/]*@/i, '$1');

/**
 * Get a stable canonical identifier for the repo's `origin` remote, if any.
 *
 * Used to fingerprint two on-disk clones as the same logical repository
 * (prevents silent graph drift across sibling clones — see #2054). `path` alone
 * is unreliable: worktrees, "clean clone for indexing" hygiene, and
 * multi-agent workspaces routinely have the same repo at multiple
 * absolute paths. The remote URL is the only on-disk signal that
 * survives those conventions.
 *
 * Normalisation strategy:
 *   - Strip http(s) userinfo credentials (see {@link stripUrlCredentials}).
 *     Done FIRST, before the host lower-casing below — that regex treats the
 *     whole `user:pass@host` span as the host and would mangle the secret's
 *     case on its way into the registry (#2914).
 *   - Strip a trailing `.git` so `https://x/y` and `https://x/y.git` collapse.
 *   - Strip a trailing `/` for the same reason.
 *   - `git@github.com:foo/bar` and `https://github.com/foo/bar` are
 *     intentionally NOT collapsed — they are different remotes from
 *     git's perspective and we don't want to assert equivalence.
 *   - Lower-case the host portion so `GitHub.com` and `github.com`
 *     don't desync; preserves case in path because some hosts
 *     (Bitbucket Server) treat repo paths case-sensitively.
 *
 * Returns `undefined` when there is no origin remote, the directory
 * isn't a git repo, or git itself isn't available.
 */
export const getRemoteUrl = (repoPath: string): string | undefined => {
  let raw: string;
  try {
    raw = execSync('git config --get remote.origin.url', {
      cwd: repoPath,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
      .toString()
      .trim();
  } catch {
    return undefined;
  }
  if (!raw) return undefined;

  let normalised = stripUrlCredentials(raw)
    .replace(/\/$/, '')
    .replace(/\.git$/, '');

  // Lower-case the host segment of `scheme://[user@]host[:port]/...`
  // and the host segment of `git@host:owner/repo` SCP form.
  // SSH user-segment regex deliberately accepts the common
  // `git@`/`<alnum>-_@` cases. Less common usernames (e.g. with
  // dots) fall through to the URL-form branch — they will simply
  // not get host-case normalisation, which is acceptable: the raw
  // `git config` output is still a valid fingerprint, just slightly
  // less collapsible across host casings.
  const sshMatch = normalised.match(/^(git@|[a-zA-Z0-9_-]+@)([^:/]+)(:.+)$/);
  if (sshMatch) {
    normalised = `${sshMatch[1]}${sshMatch[2].toLowerCase()}${sshMatch[3]}`;
  } else {
    const urlMatch = normalised.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/]+)(\/.*)?$/);
    if (urlMatch) {
      normalised = `${urlMatch[1]}${urlMatch[2].toLowerCase()}${urlMatch[3] ?? ''}`;
    }
  }

  return normalised;
};

/**
 * Find the git repository root from any path inside the repo
 */
export const getGitRoot = (fromPath: string): string | null => {
  const resolved = path.resolve(fromPath);
  // Avoid git rev-parse --show-toplevel trimming trailing spaces from the
  // repository root on Windows; callers that need identity keys canonicalize
  // this value with realpath before comparing it.
  if (hasGitDir(resolved)) return resolved;

  try {
    const raw = chompGitOutput(
      execSync('git rev-parse --show-toplevel', {
        cwd: fromPath,
        // Suppress stderr -- see getCurrentCommit comment and #1172.
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }),
    );
    // On Windows, git returns /d/Projects/Foo — path.resolve normalizes to D:\Projects\Foo
    return path.resolve(raw);
  } catch {
    return null;
  }
};

/**
 * Get the *canonical* repository root, dereferencing git worktrees.
 *
 * Unlike `getGitRoot` (which uses `git rev-parse --show-toplevel` and
 * returns the WORKTREE's root when called inside a linked worktree),
 * this uses `git rev-parse --git-common-dir` — the shared `.git`
 * directory, identical for the main checkout and every linked
 * worktree — and returns its parent.
 *
 * Why it matters (#1259): when `gitnexus analyze` runs inside a
 * worktree (e.g. `/repo/wt-feature/`), deriving `repoName` from
 * `path.basename(getGitRoot(cwd))` registers the project under the
 * worktree's directory slug (`wt-feature`) instead of the canonical
 * repo's basename (`repo`). Each worktree then re-registers as a
 * "different" project, AGENTS.md is rewritten with the wrong MCP URI,
 * and Claude-Code-style worktree workflows silently accumulate
 * duplicate registry entries.
 *
 * Returns `null` when the path is not inside a git repository or
 * `git` is not available, so callers can chain safely:
 * `getCanonicalRepoRoot(p) ?? getGitRoot(p) ?? p`.
 *
 * `--path-format=absolute` is required because `--git-common-dir`
 * returns a path *relative to cwd* by default (e.g. `../.git` when
 * called from a worktree), which would resolve to the wrong absolute
 * path if the caller later resolved it from a different directory.
 */
export const getCanonicalRepoRoot = (fromPath: string): string | null => {
  try {
    const commonDir = chompGitOutput(
      execSync('git rev-parse --path-format=absolute --git-common-dir', {
        cwd: fromPath,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }),
    );
    if (!commonDir) return null;
    // Common dir is `<repo>/.git` for both the main checkout and all
    // linked worktrees. Its parent is the canonical repo root.
    return path.dirname(path.resolve(commonDir));
  } catch {
    return null;
  }
};

// getGitInfoExcludePath/getCoreExcludesFilePath are called once per repo
// PER language/contract extractor during group sync (#2606) — an N-repo
// group fans out to 6+ extractors each calling these, so an uncached
// execSync per call turns into O(extractors × repos) blocking subprocess
// spawns. Both resolve to the same value for the same fromPath for the
// life of the process (git config/exclude files don't change mid-run), so
// memoize by fromPath. ponytail: process-lifetime cache, never invalidated
// — fine for one-shot CLI runs; the long-lived MCP server would need a
// TTL or explicit invalidation if a user edits core.excludesFile mid-session.
const gitInfoExcludePathCache = new Map<string, string | null>();
const coreExcludesFilePathCache = new Map<string, string>();

/**
 * Path to the repo's `$GIT_COMMON_DIR/info/exclude` file — git's own
 * per-repo, untracked exclude list (same tier as `.gitignore` in
 * precedence, but never committed, so it works even when the caller has
 * no write access to the repo's tracked content). Shared across every
 * linked worktree of a repo, matching git's own resolution (#2606).
 *
 * Returns `null` when `fromPath` is not inside a git repository or `git`
 * is unavailable; callers should treat that the same as "no file".
 */
export const getGitInfoExcludePath = (fromPath: string): string | null => {
  const cached = gitInfoExcludePathCache.get(fromPath);
  if (cached !== undefined) return cached;

  let result: string | null;
  try {
    const commonDir = chompGitOutput(
      execSync('git rev-parse --path-format=absolute --git-common-dir', {
        cwd: fromPath,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }),
    );
    result = commonDir ? path.join(path.resolve(commonDir), 'info', 'exclude') : null;
  } catch {
    result = null;
  }
  gitInfoExcludePathCache.set(fromPath, result);
  return result;
};

/**
 * Path to git's own global, all-repos ignore file: the value of
 * `core.excludesFile` (any config scope — system/global/local, resolved
 * the same way `git` itself would from `fromPath`), or git's documented
 * default of `$XDG_CONFIG_HOME/git/ignore` when unset (gitignore(5)).
 * Lowest-precedence source, mirroring git's own behavior (#2606).
 *
 * Never throws: an unset key or unavailable `git` falls through to the
 * default path, which is always computable without `git`.
 */
export const getCoreExcludesFilePath = (fromPath: string): string => {
  const cached = coreExcludesFilePathCache.get(fromPath);
  if (cached !== undefined) return cached;

  let result: string | undefined;
  try {
    const configured = chompGitOutput(
      execSync('git config --get --type=path core.excludesFile', {
        cwd: fromPath,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }),
    );
    if (configured) result = configured;
  } catch {
    // Unset, or git unavailable — fall through to git's documented default.
  }
  if (!result) {
    const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    result = path.join(xdgConfigHome, 'git', 'ignore');
  }
  coreExcludesFilePathCache.set(fromPath, result);
  return result;
};

/**
 * Resolve `fromPath` to the directory whose basename should drive the
 * registry name (#1259) — the *identity root*. Three outcomes:
 *
 *   1. `fromPath` IS the canonical checkout root → returns it unchanged.
 *   2. `fromPath` is a linked-worktree root (has its own `.git` entry, but
 *      `git rev-parse --git-common-dir` points at a different `.git`) →
 *      returns the canonical repo root.
 *   3. `fromPath` is anything else — an arbitrary subdir under a git repo,
 *      a non-git folder, a `--skip-git` subdir of an unrelated parent
 *      checkout — returns `fromPath` unchanged.
 *
 * Why not just use `getCanonicalRepoRoot` directly? Because `git rev-parse
 * --git-common-dir` resolves the same canonical root for ANY path inside
 * a git repo, including unrelated subdirs. Using it for registry-name
 * derivation would silently re-key a `--skip-git` subdir analyze under
 * the parent git's basename, defeating the user's `--skip-git` intent
 * (regressing the #1232/#1233 fix). The "is this path a tree root"
 * gate confines the canonical-root collapse to exactly the cases where
 * #1259 matters: main checkouts and linked worktrees.
 */
export const resolveRepoIdentityRoot = (fromPath: string): string => {
  const resolved = path.resolve(fromPath);
  // An ordinary checkout is its own identity root. Let Git interpret worktrees,
  // symlinks, common-directory indirection and environment overrides as before.
  try {
    const gitDir = path.join(resolved, '.git');
    if (
      process.env.GIT_DIR === undefined &&
      process.env.GIT_COMMON_DIR === undefined &&
      lstatSync(gitDir).isDirectory() &&
      !existsSync(path.join(gitDir, 'commondir')) &&
      realpathSync.native(resolved) === resolved
    )
      return resolved;
  } catch {
    // Missing or unreadable paths retain the existing Git/fallback behavior.
  }
  const canonical = getCanonicalRepoRoot(resolved);
  if (!canonical) return resolved; // non-git → use as-is
  if (canonical === resolved) return canonical; // canonical checkout
  if (hasGitDir(resolved)) return canonical; // linked worktree (has .git file)
  return resolved; // arbitrary subdir under a git repo → preserve as-is
};

/**
 * Find a git root by checking only `.git` entries on the ancestor chain.
 *
 * Unlike `getGitRoot`, this does not spawn `git`, so MCP can cheaply decide
 * whether a launch cwd is a worktree before running any subprocess there.
 */
export const findGitRootByDotGit = (fromPath: string): string | null => {
  let current = path.resolve(fromPath);
  try {
    if (!statSync(current).isDirectory()) {
      current = path.dirname(current);
    }
  } catch {
    return null;
  }

  while (true) {
    try {
      statSync(path.join(current, '.git'));
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
};
/**
 * Check whether a directory contains a .git entry (file or folder).
 *
 * This is intentionally a simple filesystem check rather than running
 * `git rev-parse`, so it works even when git is not installed or when
 * the directory is a git-worktree root (which has a .git file, not a
 * directory).  Use `isGitRepo` for a definitive git answer.
 *
 * @param dirPath - Absolute path to the directory to inspect.
 * @returns `true` when `.git` is present, `false` otherwise.
 */
export const hasGitDir = (dirPath: string): boolean => {
  try {
    statSync(path.join(dirPath, '.git'));
    return true;
  } catch {
    return false;
  }
};

/**
 * Read `remote.origin.url` from a git repository, or `null` if not a
 * git repo, has no `origin` remote, or git is unavailable.
 *
 * Used by the registry-name inference path (#979) to recover a
 * meaningful repo name when `path.basename(repoPath)` is generic
 * (e.g. monorepo subprojects, git worktrees, Gas-Town-style
 * `<rig>/refinery/rig/` layouts).
 */
export const getRemoteOriginUrl = (repoPath: string): string | null => {
  try {
    const url = execSync('git config --get remote.origin.url', {
      cwd: repoPath,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
      .toString()
      .trim();
    return url || null;
  } catch {
    return null;
  }
};

/**
 * Best-effort detection of the repository's default branch (#243).
 *
 * Reads `git symbolic-ref --short refs/remotes/origin/HEAD`, which resolves to
 * the short ref `origin/<branch>` that the local `origin/HEAD` points at, and
 * strips the `origin/` prefix. This is a purely local lookup — it never makes a
 * network call. Returns `null` when there is no git repo, no `origin` remote, no
 * `origin/HEAD` (e.g. it was never set by clone, or the repo is detached), or
 * git is unavailable, so callers can fall back to a configured/default branch.
 */
export const getDefaultBranch = (repoPath: string): string | null => {
  try {
    const ref = execSync('git symbolic-ref --short refs/remotes/origin/HEAD', {
      cwd: repoPath,
      // Suppress stderr -- see getCurrentCommit comment and #1172. Without it,
      // git prints "fatal: ref refs/remotes/origin/HEAD is not a symbolic ref"
      // to the user's terminal on repos that never set origin/HEAD.
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
      .toString()
      .trim();
    if (!ref) return null;
    return ref.startsWith('origin/') ? ref.slice('origin/'.length) : ref;
  } catch {
    return null;
  }
};

/**
 * Name of the currently checked-out branch, or `null` when HEAD is detached
 * (CI checkouts, `git checkout <sha>`), the directory is not a git worktree, or
 * git is unavailable.
 *
 * `git rev-parse --abbrev-ref HEAD` prints the literal `HEAD` for a detached
 * checkout. We map that (and empty output) to `null` so callers fall back to the
 * flat/default index rather than ever creating a branch literally named
 * "HEAD" (#2106).
 */
export const getCurrentBranch = (repoPath: string): string | null => {
  try {
    const branch = execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: repoPath,
      // Suppress stderr -- see getCurrentCommit comment and #1172.
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
      .toString()
      .trim();
    if (!branch || branch === 'HEAD') return null;
    return branch;
  } catch {
    return null;
  }
};

/** Read HEAD and its branch together; callers must refresh after waiting for a lock. */
export const getCurrentCheckout = (repoPath: string): { commit: string; branch: string | null } => {
  try {
    const lines = execFileSync('git', ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'], {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
      .trim()
      .split(/\r?\n/);
    if (lines.length === 2 && lines[0] && lines[1]) {
      return { commit: lines[0], branch: lines[1] === 'HEAD' ? null : lines[1] };
    }
  } catch {
    // Preserve independent results if Git can resolve only one of the values.
  }
  return { commit: getCurrentCommit(repoPath), branch: getCurrentBranch(repoPath) };
};

/**
 * Local `refs/heads` names, or `null` when the directory is not a git
 * worktree or git cannot run. An empty array means the listing succeeded
 * and there are no local heads — that is not a listing failure (#3331).
 */
export const listLocalHeads = (repoPath: string): string[] | null => {
  try {
    const result = spawnSync('git', ['for-each-ref', '--format=%(refname)', 'refs/heads'], {
      cwd: repoPath,
      windowsHide: true,
      ...gitPathListExec,
    });
    if (result.error || result.status !== 0) return null;
    const output = (result.stdout ?? '').toString().trim();
    if (!output) return [];
    return output
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('refs/heads/'))
      .map((line) => line.slice('refs/heads/'.length))
      .filter((line) => line.length > 0);
  } catch {
    return null;
  }
};

/**
 * Sanitize a repository name to prevent argument injection and ensure
 * cross-platform filesystem compatibility.
 *
 * 1. Strips leading dashes to prevent git command-line argument injection
 *    (e.g., --upload-pack=evil).
 * 2. Replaces characters that are unsafe for directory names across
 *    platforms (Windows/macOS/Linux) with underscores.
 * 3. Blocks path traversal segments ("." and "..") and Windows reserved
 *    names (e.g., CON, NUL) to prevent directory escape.
 */
export const sanitizeRepoName = (name: string): string => {
  // 1. Prevent argument injection by stripping leading dashes.
  // 2. Remove characters that are not alphanumerics, dots, underscores, or dashes.
  const sanitized = name.replace(/^-+/, '').replace(/[^a-zA-Z0-9._-]/g, '_');

  // 3. Block path traversal segments and Windows reserved names.
  // Windows reserved names like CON, PRN, AUX, NUL, COM1-9, LPT1-9 cannot
  // be used as directory names on Windows even if they have an extension.
  const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
  if (!sanitized || sanitized === '.' || sanitized === '..' || reserved.test(sanitized)) {
    return 'unknown';
  }

  return sanitized;
};

/**
 * Parse a repository name out of a git remote URL. Handles common shapes
 * including SSH (git@host:owner/repo.git) and HTTPS (https://host/owner/repo.git).
 *
 * Returns a sanitized, filesystem-safe name or null if no name could be inferred.
 * Returning null (rather than 'unknown') allows callers to use ?? null-coalescing
 * for fallbacks without risk of registry collisions on 'unknown'.
 */
export const parseRepoNameFromUrl = (url: string | null | undefined): string | null => {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  // Strip trailing slashes without a regex to avoid polynomial-ReDoS on
  // pathological inputs like `https://x.com/y` + '/'.repeat(1e6).
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47 /* '/' */) end--;
  let cleaned = trimmed.slice(0, end);

  // Strip trailing .git (case-insensitive)
  if (cleaned.toLowerCase().endsWith('.git')) {
    cleaned = cleaned.slice(0, -4);
  }

  // Last path segment, handling colons for SSH URLs and path traversal.
  // Split on both / and : to consistently extract the last part.
  const candidate = cleaned.split(/[/:]/).pop() || '';
  if (!candidate) return null;

  const safe = sanitizeRepoName(candidate);
  return safe === 'unknown' ? null : safe;
};

/**
 * Convenience wrapper: derive a registry-friendly name from the repo's
 * `origin` remote, or `null` when it cannot be inferred.
 */
export const getInferredRepoName = (repoPath: string): string | null => {
  return parseRepoNameFromUrl(getRemoteOriginUrl(repoPath));
};

/**
 * An inclusive run of changed lines on one side of a diff, 1-based like `@@`
 * headers and every other git line number. {@link FileDiff} hunks are in the NEW
 * file; {@link FileDiffPreImage} hunks are in the OLD file and may be empty (an
 * insertion gap). Graph rows are 0-based (#2377), so a consumer
 * comparing the two converts one side first — see `coalesceHunks` callers.
 */
export interface DiffHunk {
  startLine: number;
  endLine: number;
  /** Phantom brand, never set — see {@link GraphLineRange}. */
  readonly lineBase?: 'git1';
}

export interface FileDiff {
  filePath: string;
  /** Decoded pre-rename path; either side can identify a source-file change. */
  oldFilePath?: string;
  hunks: DiffHunk[];
}

/**
 * One file's diff seen from the OLD side, for an index that still holds the
 * pre-image (#4136).
 */
export interface FileDiffPreImage {
  /**
   * The hunks in the old file's line space. A removed or replaced run is its old
   * lines. A pure insertion removes nothing, so it is the EMPTY range
   * `{ startLine: n + 1, endLine: n }` for "between old lines n and n + 1": that
   * overlaps exactly the symbols spanning the gap, the ones the inserted text
   * lands inside (see {@link coalesceHunks}). An insertion before old line 1
   * lands inside no symbol and is omitted.
   */
  hunks: DiffHunk[];
  /** Blob ids from the `index <old>..<new>` header, when git printed one. */
  oldBlob?: string;
  newBlob?: string;
}

/** `parseDiffHunks` plus how many `diff --git` headers could not be decoded. */
export interface DiffHunkParseResult {
  files: FileDiff[];
  unparsedGitHeaders: number;
}

/** {@link DiffHunkParseResult} plus each parsed file's old side. */
export interface DiffParseWithPreImage extends DiffHunkParseResult {
  preImages: Map<FileDiff, FileDiffPreImage>;
}

const DIFF_GIT_PREFIX = 'diff --git ';

/**
 * Decode one Git C-quoted token (`"a/\\344\\270\\255.png"`). Returns
 * `undefined` when the quotes are unbalanced or a trailing escape is bare.
 */
function unquoteCStyleGitToken(quoted: string): string | undefined {
  if (quoted.length < 2 || quoted[0] !== '"' || quoted[quoted.length - 1] !== '"') {
    return undefined;
  }
  // Octal escapes represent bytes; core.quotePath=false leaves Unicode code points literal.
  const chars = Array.from(quoted);
  const bytes: number[] = [];
  const pushChar = (ch: string): void => {
    const code = ch.charCodeAt(0);
    if (code < 0x80) bytes.push(code);
    else bytes.push(...new TextEncoder().encode(ch));
  };
  for (let i = 1; i < chars.length - 1; i++) {
    const ch = chars[i];
    if (ch !== '\\') {
      pushChar(ch);
      continue;
    }
    const next = chars[++i];
    if (next === undefined) return undefined;
    switch (next) {
      case '\\':
      case '"':
        pushChar(next);
        break;
      case 'n':
        bytes.push(0x0a);
        break;
      case 't':
        bytes.push(0x09);
        break;
      case 'r':
        bytes.push(0x0d);
        break;
      case 'a':
        bytes.push(0x07);
        break;
      case 'b':
        bytes.push(0x08);
        break;
      case 'v':
        bytes.push(0x0b);
        break;
      case 'f':
        bytes.push(0x0c);
        break;
      default: {
        if (next < '0' || next > '7') {
          pushChar(next);
          break;
        }
        let oct = next;
        while (oct.length < 3 && i + 1 < chars.length - 1) {
          const digit = chars[i + 1];
          if (digit < '0' || digit > '7') break;
          oct += digit;
          i++;
        }
        bytes.push(parseInt(oct, 8));
      }
    }
  }
  return new TextDecoder('utf-8').decode(Uint8Array.from(bytes));
}

function takeCQuotedToken(
  source: string,
  start: number,
): { token: string; end: number } | undefined {
  if (source[start] !== '"') return undefined;
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === '\\') {
      i++;
      continue;
    }
    if (source[i] === '"') return { token: source.slice(start, i + 1), end: i + 1 };
  }
  return undefined;
}

function stripGitDstPrefix(raw: string): string | undefined {
  return raw.startsWith('b/') ? raw.slice(2) : undefined;
}

/** Unified-diff paths end at the first TAB (timestamp / empty terminator). */
function stripUnifiedDiffTab(pathWithOptionalTab: string): string {
  const tab = pathWithOptionalTab.indexOf('\t');
  return tab === -1 ? pathWithOptionalTab : pathWithOptionalTab.slice(0, tab);
}

function decodeGitPathToken(raw: string): string | undefined {
  const trimmed = stripUnifiedDiffTab(raw);
  if (trimmed.startsWith('"')) return unquoteCStyleGitToken(trimmed);
  return trimmed;
}

/**
 * Destination path from `diff --git a/<src> b/<dst>`.
 *
 * Same-path headers recover `name` from `a/${name} b/${name}` so a dest that
 * itself contains ` b/` is not split at the last occurrence. C-quoted tokens
 * (default `core.quotePath`) are decoded. Renames that the greedy split would
 * mis-parse stay a best-effort dest; `rename to` / `+++` correct them.
 */
function takeGitHeaderPathToken(
  source: string,
  start: number,
): { path: string; end: number } | undefined {
  if (start >= source.length) return undefined;
  if (source[start] === '"') {
    const tok = takeCQuotedToken(source, start);
    if (!tok) return undefined;
    const path = unquoteCStyleGitToken(tok.token);
    if (path === undefined) return undefined;
    return { path, end: tok.end };
  }
  if (source.startsWith('b/', start)) {
    return { path: stripUnifiedDiffTab(source.slice(start)), end: source.length };
  }
  if (source.startsWith('a/', start)) {
    for (let i = start + 2; i < source.length; i++) {
      if (source.startsWith(' b/', i) || source.startsWith(' "', i)) {
        return { path: source.slice(start, i), end: i };
      }
    }
  }
  return undefined;
}

function filePathFromGitHeader(line: string): string | undefined {
  if (!line.startsWith(DIFF_GIT_PREFIX)) return undefined;
  const rest = line.slice(DIFF_GIT_PREFIX.length);

  if (rest.startsWith('a/')) {
    for (let i = 2; i < rest.length; i++) {
      if (!rest.startsWith(' b/', i)) continue;
      const nameA = rest.slice(2, i);
      const nameB = rest.slice(i + 3);
      if (nameA.length > 0 && nameA === nameB) return nameA;
    }
  }

  const src = takeGitHeaderPathToken(rest, 0);
  if (!src) return undefined;
  let i = src.end;
  while (rest[i] === ' ') i++;
  const dest = takeGitHeaderPathToken(rest, i);
  return dest ? stripGitDstPrefix(dest.path) : undefined;
}

function pathFromPlusPlusPlus(line: string): string | undefined {
  if (!line.startsWith('+++ ')) return undefined;
  const raw = decodeGitPathToken(line.slice(4));
  if (!raw || raw === '/dev/null') return undefined;
  return stripGitDstPrefix(raw);
}

function pathFromRenameTo(line: string): string | undefined {
  if (!line.startsWith('rename to ')) return undefined;
  return decodeGitPathToken(line.slice('rename to '.length));
}

/**
 * Parse unified diff output (with -U0) into per-file hunk ranges.
 * Extracts the new-file line ranges from @@ hunk headers.
 *
 * The `diff --git` header is also retained as a file entry. This matters for
 * binary, rename-only, and mode-only changes, which have no `+++ b/` header.
 * Such entries intentionally have no hunks: callers can count the changed
 * path without pretending that a symbol line range was touched.
 *
 * A pure deletion adds no new lines, and unified diff spells that empty range
 * as the line BEFORE it: `@@ -4,2 +3,0 @@` removed old lines 4–5 from between
 * new lines 3 and 4 (git emits `+0,0` when the deletion is at the head of the
 * file). The hunk still says WHERE the change landed, so it becomes the
 * one-line range at that anchor rather than being dropped. Dropping it left the
 * file entry with no hunks at all, so `detect_changes` contributed no bound for
 * the path, issued no query, and reported "No changes detected." for a commit
 * that deleted a function (#2915 review).
 *
 * The anchor line only, not the pair straddling the gap: a symbol that
 * contained the deleted text still contains the anchor, whereas extending to
 * the following line would also claim a symbol that merely STARTS after the
 * gap — the widening {@link coalesceHunks} is careful never to do.
 */
export function parseDiffHunks(diffOutput: string): FileDiff[] {
  return parseDiffHunksResult(diffOutput).files;
}

/**
 * Same as {@link parseDiffHunks}, plus a count of `diff --git` lines that
 * could not be decoded. `detect_changes` uses the count to fail closed
 * (`partial` + `risk_level:'unknown'`) instead of attaching later hunks to a
 * previous file.
 */
export function parseDiffHunksResult(diffOutput: string): DiffHunkParseResult {
  const { files, unparsedGitHeaders } = parseDiffWithPreImage(diffOutput);
  return { files, unparsedGitHeaders };
}

/**
 * Same as {@link parseDiffHunksResult}, plus every file's old side (see
 * {@link FileDiffPreImage}). `detect_changes` maps a file with those ranges
 * when the index holds its pre-image (#4136).
 */
export function parseDiffWithPreImage(diffOutput: string): DiffParseWithPreImage {
  const state: DiffParseState = {
    files: [],
    preImages: new Map(),
    current: null,
    unparsedGitHeaders: 0,
    inHunk: false,
    currentFileDeleted: false,
  };
  for (const line of diffOutput.split('\n')) applyDiffLine(state, line);
  return {
    files: state.files,
    unparsedGitHeaders: state.unparsedGitHeaders,
    preImages: state.preImages,
  };
}

interface DiffParseState {
  files: FileDiff[];
  preImages: Map<FileDiff, FileDiffPreImage>;
  current: FileDiff | null;
  unparsedGitHeaders: number;
  // `+++` after the first `@@` of a file is hunk body (`+` plus source text
  // that itself starts `++ …`), not another file header.
  inHunk: boolean;
  // A deleted file has no new-side coordinates. Its indexed symbols still use
  // the pre-delete file, so map those hunks with the old-side range instead.
  currentFileDeleted: boolean;
}

function openFileDiff(state: DiffParseState, filePath: string): void {
  state.current = { filePath, hunks: [] };
  state.files.push(state.current);
}

function preImageOf(state: DiffParseState, file: FileDiff): FileDiffPreImage {
  let preImage = state.preImages.get(file);
  if (!preImage) {
    preImage = { hunks: [] };
    state.preImages.set(file, preImage);
  }
  return preImage;
}

function applyDiffLine(state: DiffParseState, line: string): void {
  if (line.startsWith(DIFF_GIT_PREFIX)) {
    applyGitHeader(state, line);
  } else if (state.inHunk) {
    if (line.startsWith('@@')) applyHunkHeader(state, line);
  } else if (line.startsWith('rename from ')) {
    applyRenameFrom(state, line);
  } else if (line.startsWith('rename to ')) {
    applyRenameTo(state, line);
  } else if (line.startsWith('index ')) {
    applyIndexLine(state, line);
  } else if (line === '+++ /dev/null') {
    state.currentFileDeleted = true;
  } else if (line.startsWith('+++ ')) {
    applyPlusPlusPlus(state, line);
  } else if (line.startsWith('@@')) {
    applyHunkHeader(state, line);
  }
}

function applyGitHeader(state: DiffParseState, line: string): void {
  // Drop the previous file first: an unparsed header must not leave
  // `current` live for a later `@@` / quoted `+++` to steal.
  state.current = null;
  state.inHunk = false;
  state.currentFileDeleted = false;
  const filePath = filePathFromGitHeader(line);
  if (filePath) openFileDiff(state, filePath);
  else state.unparsedGitHeaders++;
}

function applyRenameFrom(state: DiffParseState, line: string): void {
  const oldFilePath = decodeGitPathToken(line.slice('rename from '.length));
  if (state.current && oldFilePath) state.current.oldFilePath = oldFilePath;
}

function applyRenameTo(state: DiffParseState, line: string): void {
  const filePath = pathFromRenameTo(line);
  if (!filePath) return;
  if (state.current) state.current.filePath = filePath;
  else openFileDiff(state, filePath);
}

function applyIndexLine(state: DiffParseState, line: string): void {
  const blobs = state.current ? /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line) : null;
  if (!state.current || !blobs) return;
  const preImage = preImageOf(state, state.current);
  preImage.oldBlob = blobs[1];
  preImage.newBlob = blobs[2];
}

function applyPlusPlusPlus(state: DiffParseState, line: string): void {
  const filePath = pathFromPlusPlusPlus(line);
  if (!filePath) return;
  if (state.current?.filePath !== filePath) openFileDiff(state, filePath);
}

function applyHunkHeader(state: DiffParseState, line: string): void {
  const current = state.current;
  if (!current) return;
  state.inHunk = true;
  const match = /@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (!match) return;
  const sideOffset = state.currentFileDeleted ? 1 : 3;
  const start = Number.parseInt(match[sideOffset], 10);
  const rawCount = match[sideOffset + 1];
  const count = rawCount !== undefined ? Number.parseInt(rawCount, 10) : 1;
  if (count > 0) {
    current.hunks.push({ startLine: start, endLine: start + count - 1 });
  } else {
    // Deletion: anchor on the line the removed text followed, clamped to
    // 1 for a `+0,0` deletion at the head of the file (see above).
    const anchor = Math.max(start, 1);
    current.hunks.push({ startLine: anchor, endLine: anchor });
  }
  const oldStart = Number.parseInt(match[1], 10);
  const oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
  const oldHunks = preImageOf(state, current).hunks;
  if (oldCount > 0) {
    oldHunks.push({ startLine: oldStart, endLine: oldStart + oldCount - 1 });
  } else if (oldStart > 0) {
    oldHunks.push({ startLine: oldStart + 1, endLine: oldStart });
  }
}

/**
 * Merge a file's hunks into sorted, non-touching ranges.
 *
 * `detect_changes` used to fold one `(n.startLine <= $hunkEndI AND n.endLine >=
 * $hunkStartI)` pair per hunk into a single Cypher `WHERE` clause. A
 * machine-generated file (a cache JSON, a lockfile, a golden fixture) diffs at
 * thousands of hunks with `-U0`, and the resulting expression tree is deep
 * enough that LadybugDB's recursive evaluator copy overflows its worker-thread
 * stack: a bare SIGBUS with no error output where secondary threads get 512 KB
 * (macOS), and a swallowed 30s query timeout where they get more (#2915).
 *
 * Only ranges that overlap or ABUT (`next.startLine <= current.endLine + 1`)
 * are merged, so the union covers exactly the lines the raw hunks covered —
 * coalescing can never widen a range into a symbol the hunks did not touch.
 */
export function coalesceHunks(hunks: readonly GraphLineRange[]): GraphLineRange[] {
  if (hunks.length === 0) return [];
  // Ties put an empty range (a pre-image insertion gap, see FileDiffPreImage)
  // first, so endLine stays ascending for the binary search in hunksOverlapRange.
  const sorted = [...hunks].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  let last: GraphLineRange = { ...sorted[0] };
  const merged: GraphLineRange[] = [last];
  for (let i = 1; i < sorted.length; i++) last = appendRange(merged, last, sorted[i]);
  return merged;
}

const isEmptyRange = (range: GraphLineRange): boolean => range.startLine > range.endLine;

/**
 * A gap after line g is spanned only by symbols containing g. If `last`
 * already covers g (or is the same gap), those symbols overlap `last`.
 */
function gapCovered(last: GraphLineRange, g: number): boolean {
  return isEmptyRange(last) ? last.endLine === g : last.startLine <= g && g <= last.endLine;
}

function pushRange(merged: GraphLineRange[], range: GraphLineRange): GraphLineRange {
  const copy = { ...range };
  merged.push(copy);
  return copy;
}

/** Fold `next` into `merged`, whose last range is `last`; returns the new last. */
function appendRange(
  merged: GraphLineRange[],
  last: GraphLineRange,
  next: GraphLineRange,
): GraphLineRange {
  if (isEmptyRange(next)) {
    return gapCovered(last, next.endLine) ? last : pushRange(merged, next);
  }
  if (isEmptyRange(last)) {
    // Abutting an empty gap must not widen it into the line before: replace
    // the gap only when `next` starts right after it, where every symbol
    // spanning the gap also overlaps `next`.
    if (next.startLine === last.startLine) merged.pop();
    return pushRange(merged, next);
  }
  if (next.startLine > last.endLine + 1) return pushRange(merged, next);
  last.endLine = Math.max(last.endLine, next.endLine);
  return last;
}

/**
 * An inclusive line range in the GRAPH's 0-based space, not git's 1-based one.
 *
 * A separate type from {@link DiffHunk} on purpose: the two carry the same two
 * fields in different bases, and mixing them is exactly the #2377 bug — every
 * symbol shifts one line and an edit to a symbol's last line reports nothing
 * changed. The phantom `lineBase` field is what makes that distinction real to
 * the compiler: two OPTIONAL properties with incompatible literal types are
 * mutually unassignable, so a value typed {@link DiffHunk} cannot reach
 * {@link hunksOverlapRange} without a conversion in between, while a bare
 * `{ startLine, endLine }` literal still satisfies both and no construction
 * site needs a cast. The brand catches plumbing that passes the wrong array,
 * not a range a caller built by hand out of 1-based numbers.
 */
export interface GraphLineRange {
  startLine: number;
  endLine: number;
  /** Phantom brand, never set — see above. */
  readonly lineBase?: 'graph0';
}

/**
 * Group a diff's hunks by file, converted into the graph's 0-based line space.
 *
 * The conversion lives here, at the parse boundary, rather than in each
 * consumer: `parseDiffHunks` stays faithful to git (1-based, like the `@@`
 * headers it reads) and everything downstream compares graph-native values.
 *
 * A path can appear twice in one diff (e.g. a rename reported alongside an
 * edit), so hunks accumulate per path instead of the later entry winning —
 * accumulated raw first, coalesced once, so a path repeated K times costs one
 * sort rather than K.
 */
export function coalesceHunksByPath(fileDiffs: FileDiff[]): Map<string, GraphLineRange[]> {
  const rawByPath = new Map<string, GraphLineRange[]>();
  for (const fileDiff of fileDiffs) {
    const ranges = rawByPath.get(fileDiff.filePath) ?? [];
    for (const hunk of fileDiff.hunks) {
      ranges.push({
        startLine: toZeroBasedLine(hunk.startLine),
        endLine: toZeroBasedLine(hunk.endLine),
      });
    }
    if (ranges.length > 0) rawByPath.set(fileDiff.filePath, ranges);
  }

  const byPath = new Map<string, GraphLineRange[]>();
  for (const [filePath, ranges] of rawByPath) byPath.set(filePath, coalesceHunks(ranges));
  return byPath;
}

/**
 * Does any hunk overlap the inclusive line range [startLine, endLine]?
 *
 * `coalesced` must come from {@link coalesceHunks} — sorted and disjoint, which
 * is what makes the binary search valid — and both sides must use the same line
 * base.
 */
export function hunksOverlapRange(
  coalesced: GraphLineRange[],
  startLine: number,
  endLine: number,
): boolean {
  // Lower bound: first hunk ending at or after startLine. `lo === length` means
  // every hunk ends before the range starts (and covers the empty list).
  let lo = 0;
  let hi = coalesced.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (coalesced[mid].endLine >= startLine) hi = mid;
    else lo = mid + 1;
  }
  return lo < coalesced.length && coalesced[lo].startLine <= endLine;
}
