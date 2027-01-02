/**
 * Analyze All Command (`gitnexus analyze --all`)
 *
 * Re-indexes every repository in the global registry, one at a time. Each
 * repository runs in its own `gitnexus analyze <path>` process so the
 * single-repository CLI keeps its existing exit, heap and cleanup behavior.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { hasGitDir } from '../storage/git.js';
import { STORAGE_PATH_ENV, STORAGE_ROOT_ENV } from '../storage/storage-slot.js';
import { t } from './i18n/index.js';

export interface AnalyzeAllRepo {
  name: string;
  path: string;
}

export interface AnalyzeAllDeps {
  listRepos: () => Promise<AnalyzeAllRepo[]>;
  pathExists: (repoPath: string) => boolean;
  /** Whether a repository needs `--skip-git` because its root has no `.git`. */
  needsSkipGit: (repoPath: string) => boolean;
  /** Run `gitnexus analyze <repoPath> <forwardedArgs>` and resolve its exit code. */
  runAnalyze: (repoPath: string, forwardedArgs: readonly string[]) => Promise<number>;
  /** Extra CLI arguments forwarded to every child `analyze` (without the path). */
  forwardedArgs: readonly string[];
  out: (line: string) => void;
  err: (line: string) => void;
}

/**
 * CLI arguments after the command name, without `--all` and without an
 * explicit path (each repository supplies its own).
 */
export function forwardedAnalyzeArgs(argv: readonly string[], inputPath?: string): string[] {
  const args = argv.slice(2);
  const forwarded: string[] = [];
  let first = true;
  let droppedPath = inputPath === undefined;
  for (const arg of args) {
    if (first) {
      first = false;
      if (arg === 'analyze') continue;
    }
    if (arg === '--all') continue;
    if (!droppedPath && arg === inputPath) {
      droppedPath = true;
      continue;
    }
    forwarded.push(arg);
  }
  return forwarded;
}

export interface ChildAnalyzerOptions {
  spawnFn?: typeof spawn;
  execPath?: string;
  execArgv?: readonly string[];
  argv?: readonly string[];
}

/** Run one child `gitnexus analyze <repoPath>` and resolve its exit code. */
export function createChildAnalyzer({
  spawnFn = spawn,
  execPath = process.execPath,
  execArgv = process.execArgv,
  argv = process.argv,
}: ChildAnalyzerOptions = {}): (
  repoPath: string,
  forwardedArgs: readonly string[],
) => Promise<number> {
  return (repoPath, forwardedArgs) =>
    new Promise((resolve) => {
      // Keep loader flags (e.g. `--import tsx`) but never replay --inspect,
      // which would make children fight the parent for the debug port.
      const preservedExecArgv = execArgv.filter((arg) => !arg.startsWith('--inspect'));
      const child = spawnFn(
        execPath,
        [...preservedExecArgv, argv[1] ?? '', 'analyze', repoPath, ...forwardedArgs],
        { stdio: 'inherit', windowsHide: true },
      );
      // Stay alive until an interrupted child finishes its cleanup, and pass on
      // signals sent only to the bulk supervisor.
      let forwarded: NodeJS.Signals | undefined;
      const forwardSignal = (signal: NodeJS.Signals) => {
        if (forwarded) return;
        forwarded = signal;
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      };
      const onSigint = () => forwardSignal('SIGINT');
      const onSigterm = () => forwardSignal('SIGTERM');
      const stopListening = () => {
        process.removeListener('SIGINT', onSigint);
        process.removeListener('SIGTERM', onSigterm);
      };
      process.on('SIGINT', onSigint);
      process.on('SIGTERM', onSigterm);
      child.on('error', () => {
        stopListening();
        resolve(1);
      });
      child.on('exit', (code, signal) => {
        stopListening();
        if (forwarded) {
          resolve(forwarded === 'SIGINT' ? 130 : 143);
          return;
        }
        resolve(signal ? 1 : (code ?? 1));
      });
    });
}

const spawnAnalyze = createChildAnalyzer();

function defaultDeps(forwardedArgs: readonly string[]): AnalyzeAllDeps {
  return {
    listRepos: async () => {
      const { readRegistryStrict } = await import('../storage/repo-manager.js');
      // Read without validation: a missing checkout must be reported as
      // skipped, not pruned from the registry before the loop sees it.
      const entries = await readRegistryStrict();
      return entries.map((entry) => ({ name: entry.name, path: entry.path }));
    },
    pathExists: (repoPath) => existsSync(repoPath),
    needsSkipGit: (repoPath) => !hasGitDir(repoPath),
    runAnalyze: spawnAnalyze,
    forwardedArgs,
    out: (line) => console.log(line),
    err: (line) => process.stderr.write(`${line}\n`),
  };
}

export const analyzeAllCommand = async (
  inputPath?: string,
  options: { all?: boolean; watch?: boolean; skipGit?: boolean } = {},
  overrides: Partial<AnalyzeAllDeps> = {},
): Promise<void> => {
  const deps = { ...defaultDeps(forwardedAnalyzeArgs(process.argv, inputPath)), ...overrides };
  if (options.skipGit && !deps.forwardedArgs.includes('--skip-git')) {
    deps.forwardedArgs = [...deps.forwardedArgs, '--skip-git'];
  }

  if (inputPath !== undefined) {
    deps.err(
      '  --all cannot be combined with a path. Run `gitnexus analyze <path>` or `gitnexus analyze --all`.',
    );
    process.exitCode = 1;
    return;
  }
  if (options.watch) {
    deps.err('  --all cannot be combined with --watch.');
    process.exitCode = 1;
    return;
  }
  if (deps.forwardedArgs.some((arg) => arg === '--name' || arg.startsWith('--name='))) {
    deps.err('  --all cannot be combined with --name.');
    process.exitCode = 1;
    return;
  }
  if (process.env[STORAGE_PATH_ENV] !== undefined) {
    deps.err(
      `  --all cannot be used with ${STORAGE_PATH_ENV}, which points every repository at one index directory. Unset it or use ${STORAGE_ROOT_ENV} to give each repository its own slot.`,
    );
    process.exitCode = 1;
    return;
  }

  let repos: AnalyzeAllRepo[];
  try {
    repos = await deps.listRepos();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.err(`  Cannot read the repository registry: ${message}`);
    process.exitCode = 1;
    return;
  }
  if (repos.length === 0) {
    deps.out(t('common.notIndexed'));
    deps.out(t('common.runAnalyze'));
    return;
  }

  let succeeded = 0;
  let skipped = 0;
  let failed = 0;
  for (const [index, repo] of repos.entries()) {
    if (!deps.pathExists(repo.path)) {
      skipped += 1;
      deps.out(`  Skipping ${repo.name}: path does not exist (${repo.path})`);
      continue;
    }
    deps.out(`\n  [${index + 1}/${repos.length}] ${repo.name} (${repo.path})`);
    const childArgs =
      deps.needsSkipGit(repo.path) && !deps.forwardedArgs.includes('--skip-git')
        ? [...deps.forwardedArgs, '--skip-git']
        : deps.forwardedArgs;
    const code = await deps.runAnalyze(repo.path, childArgs);
    if (code === 130 || code === 143) {
      // Interrupted: the child has cleaned up, so do not start the next repository.
      process.exitCode = code;
      return;
    }
    if (code === 0) succeeded += 1;
    else {
      failed += 1;
      deps.err(`  Failed ${repo.name} (${repo.path}): analyze exited with code ${code}`);
    }
  }

  deps.out(`\n  analyze --all: ${succeeded} succeeded, ${skipped} skipped, ${failed} failed\n`);
  if (failed > 0) process.exitCode = 1;
};
