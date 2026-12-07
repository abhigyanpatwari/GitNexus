import { readFileSync } from 'node:fs';
import path from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';

const workflow = load(
  readFileSync(
    path.resolve(__dirname, '../../../.github/workflows/cancel-merged-pr-runs.yml'),
    'utf8',
  ),
) as { jobs: { cleanup: { steps: { with: { script: string } }[] } } };
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<void>;
const execute = new AsyncFunction(
  'github',
  'context',
  'core',
  workflow.jobs.cleanup.steps[0].with.script,
);

const repo = { owner: 'upstream', repo: 'project' };
const fork = { id: 2, owner: { login: 'contributor' } };
const pr = {
  number: 42,
  merged: true,
  merge_commit_sha: 'c'.repeat(40),
  created_at: '2026-01-01T00:00:00Z',
  merged_at: '2026-01-05T00:00:00Z',
  closed_at: '2026-01-05T00:00:00Z',
  head: { repo: fork, ref: 'feature', sha: 'b'.repeat(40) },
  base: { repo: { id: 1, owner: { login: repo.owner } }, ref: 'main' },
};
const check = {
  id: 123,
  path: '.github/workflows/ci.yml',
  status: 'queued',
  event: 'pull_request',
  head_repository: fork,
  head_branch: pr.head.ref,
  head_sha: 'a'.repeat(40),
  pull_requests: [] as { number: number }[],
  run_attempt: 1,
  created_at: '2026-01-02T00:00:00Z',
  run_started_at: '2026-01-02T00:05:00Z',
  html_url: 'https://github.com/upstream/project/actions/runs/123',
};
const afterMerge = '2026-01-06T00:00:00Z';
const otherPR = { ...pr, number: 43 };
type Options = {
  run?: Partial<typeof check>;
  pulls?: (typeof pr)[];
  reads?: Partial<typeof check>[];
  conflict?: boolean;
  after?: string;
  commits?: string[];
  split?: 'parent-only' | 'child-only';
};

async function cleanup({
  run,
  pulls = [pr],
  reads = [{}],
  conflict,
  after = pr.merge_commit_sha,
  commits = [],
  split,
}: Options = {}) {
  const listed = { ...check, ...run };
  const listWorkflowRunsForRepo = vi.fn(async ({ status, created, per_page }) => {
    expect(per_page).toBe(100);
    const [from, to] = created.split('..');
    const included =
      status === listed.status && from <= listed.created_at && listed.created_at <= to;
    if (split && included && from.startsWith('1970-01-01')) {
      return { data: { total_count: 101, workflow_runs: split === 'parent-only' ? [listed] : [] } };
    }
    const visible = included && split !== 'parent-only';
    return { data: { total_count: Number(visible), workflow_runs: visible ? [listed] : [] } };
  });
  const listPulls = vi.fn();
  const paginate = vi.fn(async (endpoint, params) => {
    expect(params).toMatchObject({ ...repo, per_page: 100 });
    expect(endpoint).toBe(listPulls);
    expect(params).toMatchObject({ head: 'contributor:feature', state: 'all' });
    return pulls.filter((p) => !params.base || p.base.ref === params.base);
  });
  const getWorkflowRun = vi.fn().mockResolvedValue({
    data: { ...listed, status: 'completed', conclusion: 'cancelled' },
  });
  for (const snapshot of reads)
    getWorkflowRun.mockResolvedValueOnce({ data: { ...listed, ...snapshot } });
  const cancelWorkflowRun = vi.fn().mockResolvedValue({ data: {} });
  if (conflict)
    cancelWorkflowRun.mockRejectedValueOnce(Object.assign(new Error('Conflict'), { status: 409 }));
  const github = {
    paginate,
    rest: {
      actions: { listWorkflowRunsForRepo, getWorkflowRun, cancelWorkflowRun },
      pulls: { list: listPulls },
    },
  };
  const core = { info: vi.fn(), warning: vi.fn(), setFailed: vi.fn() };
  await execute(
    github,
    { repo, payload: { after, commits: commits.map((id) => ({ id })), repository: pr.base.repo } },
    core,
  );
  return { cancellations: cancelWorkflowRun.mock.calls, failures: core.setFailed.mock.calls };
}

const cancelled = { cancellations: [[{ ...repo, run_id: check.id }]], failures: [] };
const skipped = { cancellations: [], failures: [] };

describe('cancel merged PR checks', () => {
  it('runs only trusted metadata code for merges into main', () => {
    expect(workflow).toHaveProperty('on', {
      push: { branches: ['main'] },
    });
    expect(workflow).toHaveProperty('permissions', {});
    expect(workflow.jobs.cleanup).toHaveProperty(
      'if',
      'github.event.deleted == false && github.event.forced == false',
    );
    expect(workflow.jobs.cleanup).toHaveProperty('permissions', {
      actions: 'write',
      'pull-requests': 'read',
    });
    expect(workflow.jobs.cleanup.steps).toEqual([
      expect.objectContaining({
        uses: expect.stringMatching(/^actions\/github-script@[a-f0-9]{40}$/),
      }),
    ]);
  });

  it('skips a direct push whose commits match no merged PR', async () => {
    expect(await cleanup({ after: 'd'.repeat(40) })).toEqual(skipped);
  });

  it('recognizes a merge earlier in a batched push', async () => {
    expect(await cleanup({ after: 'd'.repeat(40), commits: [pr.merge_commit_sha] })).toEqual(
      cancelled,
    );
  });

  it('skips a matching revision merged into a different base branch', async () => {
    expect(await cleanup({ pulls: [{ ...pr, base: { ...pr.base, ref: 'release' } }] })).toEqual(
      skipped,
    );
  });

  it.each(['parent-only', 'child-only'] as const)(
    'retains a %s match when subdividing a crowded status query',
    async (split) => {
      expect(await cleanup({ split })).toEqual(cancelled);
    },
  );

  it('cancels the target-side label check', async () => {
    const run = { event: 'pull_request_target', path: '.github/workflows/pr-labeler.yml' };
    expect(await cleanup({ run })).toEqual(cancelled);
  });

  it('cancels an earlier fork SHA owned only by the merged PR when the run was created', async () => {
    const priorPR = {
      ...otherPR,
      created_at: '2025-12-01T00:00:00Z',
      merged_at: pr.created_at,
      closed_at: pr.created_at,
    };
    expect(await cleanup({ pulls: [priorPR, pr] })).toEqual(cancelled);
  });

  it('honors an explicit PR association even when branch history overlaps', async () => {
    expect(await cleanup({ run: { pull_requests: [pr] }, pulls: [otherPR, pr] })).toEqual(
      cancelled,
    );
  });

  it.each(['main', 'release'])(
    'skips an unassociated run with an overlapping PR targeting %s',
    async (ref) => {
      const overlap = { ...otherPR, base: { ...pr.base, ref } };
      expect(await cleanup({ pulls: [pr, overlap] })).toEqual(skipped);
    },
  );

  it.each([
    ['explicitly associated with another PR', { pull_requests: [otherPR] }],
    ['associated with multiple PRs', { pull_requests: [pr, otherPR] }],
    ['from another repository', { head_repository: { ...fork, id: pr.base.repo.id } }],
    ['triggered by a push', { event: 'push' }],
    ['requested by label', { path: '.github/workflows/test-scenario-map.yml' }],
    ['manually dispatched', { event: 'workflow_dispatch' }],
    ['created after merge', { created_at: afterMerge, run_started_at: afterMerge }],
    ['created at merge', { created_at: pr.merged_at, run_started_at: pr.merged_at }],
    ['rerun after merge', { run_attempt: 2, run_started_at: afterMerge }],
    ['rerun at merge', { run_attempt: 2, run_started_at: pr.merged_at }],
  ] satisfies [string, Partial<typeof check>][])('skips a run %s', async (_, run) => {
    expect(await cleanup({ run: { pull_requests: [pr], ...run } })).toEqual(skipped);
  });

  it('cancels an active rerun started before merge', async () => {
    expect(await cleanup({ run: { status: 'in_progress', run_attempt: 2 } })).toEqual(cancelled);
  });

  it.each([{ status: 'completed' }, { run_attempt: 2 }])(
    'skips a listed run that changed to %o',
    async (snapshot) => {
      expect(await cleanup({ reads: [snapshot] })).toEqual(skipped);
    },
  );

  it('accepts a 409 when the run completed during cancellation', async () => {
    expect(await cleanup({ conflict: true })).toEqual(cancelled);
  });

  it('reports a 409 when the run is still active', async () => {
    const result = await cleanup({ conflict: true, reads: [{}, { status: 'in_progress' }] });
    expect(result.cancellations).toEqual(cancelled.cancellations);
    expect(result.failures).toHaveLength(1);
  });
});
