import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * sonarqube-fork.yml analyses a fork's pull request from workflow_run. It has
 * no artifact to cross-check, so the pull request must come from the
 * GitHub-controlled workflow_run fields alone, and a head that moved or was
 * closed must not be analysed.
 */
const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../.github/scripts/resolve-workflow-run-pull-request.cjs',
);
type Authority = { head_sha: string; head_repo: string; head_branch: string; base_repo: string };
const { resolvePullRequest } = createRequire(import.meta.url)(SCRIPT) as {
  resolvePullRequest: (input: { authority: Authority; pulls: unknown }) => Record<string, string>;
};

const BASE = 'abhigyanpatwari/GitNexus';
const HEAD = 'a'.repeat(40);
const authority: Authority = {
  head_sha: HEAD,
  head_repo: 'contributor/GitNexus',
  head_branch: 'fix/routes',
  base_repo: BASE,
};
const pull = (overrides: Record<string, unknown> = {}) => ({
  number: 4396,
  state: 'open',
  head: { sha: HEAD, ref: 'fix/routes', repo: { full_name: 'contributor/GitNexus' } },
  base: { ref: 'main', repo: { full_name: BASE } },
  ...overrides,
});

let temp: string | undefined;
afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
  temp = undefined;
});

describe('resolve-workflow-run-pull-request', () => {
  it('resolves the open pull request of the fork head', () => {
    expect(resolvePullRequest({ authority, pulls: [pull()] })).toEqual({
      pr_number: '4396',
      head_sha: HEAD,
      head_ref: 'fix/routes',
      base_ref: 'main',
    });
  });

  it('ignores a same-named branch of another fork and a pull request into another repository', () => {
    const other = pull({
      number: 1,
      head: { sha: HEAD, ref: 'fix/routes', repo: { full_name: 'someone-else/GitNexus' } },
    });
    const elsewhere = pull({ number: 2, base: { ref: 'main', repo: { full_name: 'x/y' } } });
    expect(resolvePullRequest({ authority, pulls: [other, elsewhere, pull()] }).pr_number).toBe(
      '4396',
    );
    expect(resolvePullRequest({ authority, pulls: [other, elsewhere] })).toEqual({
      skipped: `No open pull request from contributor/GitNexus:fix/routes targets ${BASE}.`,
    });
  });

  it('skips a head that moved past the commit of the triggering run', () => {
    const moved = pull({
      head: { sha: 'b'.repeat(40), ref: 'fix/routes', repo: { full_name: 'contributor/GitNexus' } },
    });
    const result = resolvePullRequest({ authority, pulls: [moved] });
    expect(result.skipped).toContain('moved to ' + 'b'.repeat(40));
    expect(result).not.toHaveProperty('pr_number');
  });

  it('skips a closed pull request', () => {
    expect(resolvePullRequest({ authority, pulls: [pull({ state: 'closed' })] })).toHaveProperty(
      'skipped',
    );
  });

  it('refuses two open pull requests from the same fork head', () => {
    const second = pull({ number: 4397, base: { ref: 'release', repo: { full_name: BASE } } });
    expect(() => resolvePullRequest({ authority, pulls: [pull(), second] })).toThrow(
      /Ambiguous open pull requests .*\(4396,4397\)/,
    );
  });

  it.each([
    ['a short commit id', { head_sha: 'abc123' }],
    ['a branch name with a newline', { head_branch: 'fix\npr_number=1' }],
    ['a repository without an owner', { head_repo: 'GitNexus' }],
  ])('refuses %s in the workflow_run fields', (_name, bad) => {
    expect(() =>
      resolvePullRequest({ authority: { ...authority, ...bad }, pulls: [pull()] }),
    ).toThrow(/failed allowlist/);
  });

  it('refuses a base branch name that could break the output file', () => {
    const odd = pull({ base: { ref: 'main\nhead_sha=x', repo: { full_name: BASE } } });
    expect(() => resolvePullRequest({ authority, pulls: [odd] })).toThrow(/base_ref failed/);
  });

  describe.skipIf(process.platform === 'win32')('as the workflow runs it', () => {
    function run(pulls: unknown, ghStatus = 0) {
      temp = mkdtempSync(path.join(tmpdir(), 'gitnexus-sonar-resolve-'));
      const out = path.join(temp, 'output');
      writeFileSync(out, '');
      writeFileSync(path.join(temp, 'pulls.json'), JSON.stringify([pulls]));
      writeFileSync(
        path.join(temp, 'gh'),
        `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${temp}/gh-args"\ncat "${temp}/pulls.json"\nexit ${ghStatus}\n`,
      );
      chmodSync(path.join(temp, 'gh'), 0o755);
      const result = spawnSync(process.execPath, [SCRIPT], {
        encoding: 'utf8',
        env: {
          PATH: `${temp}${path.delimiter}${process.env.PATH}`,
          GITHUB_OUTPUT: out,
          GH_REPO: BASE,
          WF_HEAD_SHA: HEAD,
          WF_HEAD_REPO: authority.head_repo,
          WF_HEAD_BRANCH: authority.head_branch,
        },
      });
      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        output: readFileSync(out, 'utf8'),
        ghArgs: readFileSync(path.join(temp, 'gh-args'), 'utf8'),
      };
    }

    it('writes the identity for the scan job and asks GitHub by owner and branch', () => {
      const result = run([pull()]);
      expect(result.status).toBe(0);
      expect(result.output).toBe(
        `pr_number=4396\nhead_sha=${HEAD}\nhead_ref=fix/routes\nbase_ref=main\n`,
      );
      expect(result.ghArgs).toContain(`repos/${BASE}/pulls`);
      expect(result.ghArgs).toContain('head=contributor:fix/routes');
    });

    it('writes nothing and succeeds when there is nothing to analyse', () => {
      const result = run([]);
      expect(result.status).toBe(0);
      expect(result.output).toBe('');
      expect(result.stdout).toContain('::notice::No open pull request');
    });

    it('fails when the lookup fails, and does not read that as "no pull request"', () => {
      const result = run([pull()], 1);
      expect(result.status).toBe(1);
      expect(result.output).toBe('');
      expect(result.stderr).toContain('::error::GitHub pulls?head= lookup failed');
    });
  });
});
