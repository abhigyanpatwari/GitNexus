/**
 * `gitnexus detect-changes` exits with 1 when its result is incomplete, so a
 * pre-commit hook must get 0 for a first commit it could check in full.
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { CLI_SPAWN_PREFIX, cliAnalysisEnv } from '../helpers/cli-entry.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
import { initGitRepo } from '../helpers/temp-git-repo.js';

const tempDirs = createTempDirPool('gnx-no-commits-cli-');

describe('detect-changes before the first commit', () => {
  let repoDir: string;
  let home: string;
  const run = (command: string, args: string[], timeout: number) =>
    spawnSync(command, args, {
      cwd: repoDir,
      encoding: 'utf8',
      timeout,
      env: cliAnalysisEnv({ GITNEXUS_HOME: home, GITNEXUS_WORKER_READY_TIMEOUT_MS: '60000' }),
    });
  const cli = (...args: string[]) => run(process.execPath, [...CLI_SPAWN_PREFIX, ...args], 120_000);

  beforeAll(() => {
    repoDir = tempDirs.dir();
    home = tempDirs.dir();
    initGitRepo(repoDir);
    writeFileSync(path.join(repoDir, 'app.py'), 'def greet(name):\n    return name\n');
    const added = run('git', ['add', 'app.py'], 30_000);
    expect(added.status, added.stderr).toBe(0);
    const analyzed = cli('analyze', '--skip-fts', '--skip-agents-md', '--name', 'no-commits');
    expect(analyzed.status, analyzed.stderr).toBe(0);
  }, 150_000);

  it.each(['all', 'staged'])(
    'exits with 0 for a staged Python file with scope %s',
    (scope) => {
      const result = cli('detect-changes', '--scope', scope, '--repo', 'no-commits');

      expect(result.stdout).toContain('greet');
      expect(result.status, result.stderr).toBe(0);
    },
    150_000,
  );
});
