import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { load } from 'js-yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';

type Step = {
  name?: string;
  run?: string;
  if?: string;
  shell?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  'continue-on-error'?: boolean;
};
type Job = {
  if?: string;
  steps?: Step[];
  needs?: string | string[];
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  with?: Record<string, string>;
};

function readWorkflow(name: string) {
  const file = path.resolve(__dirname, '../../../.github/workflows', name + '.yml');
  return load(readFileSync(file, 'utf8')) as {
    on: {
      pull_request?: { branches?: string[] };
      workflow_run?: { workflows: string[]; types: string[]; branches: string[] };
    };
    jobs: Record<string, Job>;
  };
}

function namedStep(steps: Step[], name: string) {
  const step = steps.find((candidate) => candidate.name === name);
  if (!step) throw new Error(`Missing workflow step: ${name}`);
  return step;
}

const producer = readWorkflow('ci-tests').jobs['coverage-merge'].steps ?? [];
let temp: string;

afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

describe('SonarQube Cloud quality gate', () => {
  const ci = readWorkflow('ci');
  const gate = ci.jobs['ci-status'];
  const step = namedStep(gate.steps ?? [], 'Require SonarQube Cloud quality gate');
  const run = {
    id: 42,
    app: { id: 12526 },
    name: 'SonarCloud Code Analysis',
    head_sha: 'pr-head-sha',
    status: 'completed',
    conclusion: 'success',
    details_url: 'https://sonarcloud.io/dashboard?id=abhigyanpatwari_GitNexus&pullRequest=123',
  };

  it('checks every PR with read-only access and no checkout', () => {
    expect(ci.on.pull_request).toBeNull();
    expect(step.if).toBe("github.event_name == 'pull_request'");
    expect(gate.permissions).toEqual({ checks: 'read' });
    expect(gate.steps?.map((entry) => entry.name)).toEqual([
      'Check all jobs passed',
      'Require SonarQube Cloud quality gate',
    ]);
    expect(readWorkflow('publish').jobs.ci.permissions).not.toHaveProperty('id-token');
  });

  async function verify(polls: (typeof run)[][]) {
    let now = 0;
    const listForRef = vi.fn();
    const paginate = vi.fn(async () => polls.shift() ?? []);
    const setFailed = vi.fn();
    await runInNewContext('(async () => {' + step.with!.script + '})()', {
      URL,
      github: { paginate, rest: { checks: { listForRef } } },
      context: {
        repo: { owner: 'abhigyanpatwari', repo: 'GitNexus' },
        payload: { pull_request: { number: 123, head: { sha: run.head_sha } } },
      },
      core: { info: vi.fn(), setFailed },
      Date: { now: () => now },
      setTimeout: (resolve: () => void, delay: number) => {
        now += delay;
        resolve();
      },
    });
    expect(paginate).toHaveBeenCalledWith(listForRef, {
      owner: 'abhigyanpatwari',
      repo: 'GitNexus',
      ref: run.head_sha,
      app_id: run.app.id,
      check_name: run.name,
      filter: 'all',
      per_page: 100,
    });
    return { paginate, setFailed };
  }

  it('waits for the latest analysis and accepts its success', async () => {
    const queued = { ...run, id: 43, status: 'queued', details_url: '' };
    const { paginate, setFailed } = await verify([[], [run, queued], [{ ...run, id: 43 }]]);
    expect(paginate).toHaveBeenCalledTimes(3);
    expect(setFailed).not.toHaveBeenCalled();
  });

  it.each(['failure', 'cancelled', 'skipped', 'neutral', 'timed_out'])(
    'rejects a new %s result even after an older success',
    async (conclusion) => {
      const { setFailed } = await verify([[run, { ...run, id: 43, conclusion }]]);
      expect(setFailed).toHaveBeenCalledWith(expect.stringContaining(conclusion));
    },
  );

  it.each([
    { app: { id: 7 } },
    { head_sha: 'merge-sha' },
    { name: 'Another check' },
    { details_url: '' },
    { details_url: run.details_url.replace('123', '456') },
    { details_url: run.details_url.replace('GitNexus', 'AnotherProject') },
    { details_url: run.details_url.replace('sonarcloud.io', 'example.com') },
  ])(
    'blocks when the only completed check has unrelated or missing metadata (%j)',
    async (fields) => {
      const { setFailed } = await verify([[{ ...run, ...fields }]]);
      expect(setFailed).toHaveBeenCalledWith(
        expect.stringContaining('No completed SonarQube Cloud check'),
      );
    },
  );

  it('accepts the PR result when another PR on the same commit reported later', async () => {
    const otherPR = { ...run, id: 43, details_url: run.details_url.replace('123', '456') };
    const { setFailed } = await verify([[run, otherPR]]);
    expect(setFailed).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform === 'win32')('selected CI checks', () => {
  const ci = readWorkflow('ci');
  const gate = namedStep(ci.jobs['ci-status'].steps ?? [], 'Check all jobs passed');

  it('takes the required checks from the plan and the actual results from the jobs', () => {
    expect(gate.env?.PLAN_RESULT).toBe('${{ needs.plan.result }}');
    expect(gate.env?.PLAN_AVAILABLE).toBe("${{ needs.plan.outputs.checks != '' }}");
    expect(gate.env?.E2E).toBe('${{ needs.e2e.result }}');
    expect(gate.env?.E2E_REQUIRED).toContain('.run.browser');
    expect(gate.env?.QUALITY).toBe('${{ needs.quality.result }}');
    for (const lane of ['quality', 'cli', 'web', 'workflows']) {
      expect(gate.env?.QUALITY_REQUIRED).toContain('.run.' + lane);
    }
  });

  it.each([
    ['required E2E skipped', { E2E: 'skipped', E2E_REQUIRED: 'true' }, 1],
    ['optional E2E skipped', { E2E: 'skipped', E2E_REQUIRED: 'false' }, 0],
    ['required quality skipped', { QUALITY: 'skipped', QUALITY_REQUIRED: 'true' }, 1],
    ['optional quality skipped', { QUALITY: 'skipped', QUALITY_REQUIRED: 'false' }, 0],
    ['plan failed', { PLAN_RESULT: 'failure' }, 1],
    ['missing plan output', { PLAN_AVAILABLE: 'false' }, 1],
  ] as const)('%s', (_description, env, expected) => {
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', gate.run!], {
      env: {
        PLAN_RESULT: 'success',
        PLAN_AVAILABLE: 'true',
        E2E: 'success',
        QUALITY: 'success',
        TESTS: 'success',
        ...env,
      },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(expected);
  });

  it.each([
    [{}, 0],
    [{ RUN_CLI: 'true', TESTS: 'skipped' }, 1],
    [{ RUN_CONFORMANCE: 'true', CONFORMANCE: 'failure' }, 1],
    [{ RUN_CONFORMANCE: 'false', CONFORMANCE: 'skipped' }, 0],
  ] as const)('checks results before merging coverage (%j)', (env, expected) => {
    const step = namedStep(producer, 'Require selected CLI suites');
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run!], {
      env: {
        RUN_CLI: 'true',
        RUN_CONFORMANCE: 'true',
        TESTS: 'success',
        CONFORMANCE: 'success',
        ...env,
      },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(expected);
  });

  it.each([
    [{}, 0],
    [{ RUN_COVERAGE: 'true', COVERAGE: 'skipped' }, 1],
    [{ RUN_EVAL: 'true', EVAL: 'failure' }, 1],
    [{ RUN_ABI: 'true', ABI: 'cancelled' }, 1],
    [{ RUN_ABI: 'false', ABI: 'success' }, 1],
  ] as const)('checks results of each selected PR suite (%j)', (env, expected) => {
    const audit = readWorkflow('ci-tests').jobs['test-completeness'];
    const step = namedStep(audit.steps ?? [], 'Require every selected PR suite to pass');
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run!], {
      env: {
        RUN_COVERAGE: 'false',
        COVERAGE: 'skipped',
        RUN_EVAL: 'false',
        EVAL: 'skipped',
        RUN_ABI: 'false',
        ABI: 'skipped',
        ...env,
      },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(expected);
  });

  it('grants release planning access to PR and Actions evidence through both workflow calls', () => {
    for (const job of [ci.jobs.plan, readWorkflow('publish').jobs.ci]) {
      expect(job.permissions).toMatchObject({ 'pull-requests': 'read', actions: 'read' });
    }
  });

  it('pins each cross-run download to the PR run the release planner verified', () => {
    const audit = readWorkflow('ci-tests').jobs['test-completeness'].steps ?? [];
    for (const step of [
      namedStep(producer, 'Download verified PR package reports'),
      namedStep(audit, 'Download verified PR pytest receipt'),
      namedStep(audit, 'Download verified PR preflight receipt'),
    ]) {
      expect(step.with?.['run-id']).toBe('${{ fromJSON(inputs.plan).source }}');
    }
  });
});

describe('GitHub Actions coverage reports', () => {
  it('enforces package thresholds and publishes LCOV on all PRs', () => {
    const step = (name: string) => namedStep(producer, name);
    const merge = step('Merge coverage + enforce thresholds');
    const conformance = step('Add compiler conformance to the CLI LCOV report');
    const web = step('Run gitnexus-web unit tests');
    const upload = step('Upload LCOV reports');
    expect(merge['continue-on-error']).toBeUndefined();
    expect(web['continue-on-error']).toBeUndefined();
    for (const name of [
      'Download Java conformance LCOV',
      'Download TypeScript conformance LCOV',
      'Add compiler conformance to the CLI LCOV report',
      'Install gitnexus-web dependencies',
      'Run gitnexus-web unit tests',
    ]) {
      expect(step(name).if).toContain('!cancelled()');
    }
    for (const provider of ['Java', 'TypeScript']) {
      const download = step('Download ' + provider + ' conformance LCOV');
      expect(download.if).toContain('fromJSON(inputs.plan).run.conformance');
      expect(download.if).toContain("needs.compiler-conformance.result == 'success'");
    }
    expect(producer.indexOf(conformance)).toBeGreaterThan(producer.indexOf(merge));
    expect(upload.if).toBe("${{ !cancelled() && steps.stage-lcov.outcome == 'success' }}");
    expect(upload['continue-on-error']).toBeUndefined();
    expect(upload.with).toMatchObject({ name: 'lcov', path: '${{ runner.temp }}/lcov/' });
    const stage = step('Stage LCOV reports');
    expect(stage.if).toContain('fromJSON(inputs.plan).coverage');
    expect(stage.if).not.toContain('github.');
    const evidence = step('Stage selected package evidence');
    expect(stage.run).toMatch(/copy-ci-reports\.sh .* lcov$/);
    expect(evidence.run).toMatch(/copy-ci-reports\.sh .* evidence$/);
    for (const source of [stage, evidence]) {
      expect(source.env).toMatchObject({
        CLI: "${{ contains(fromJSON(inputs.plan).packages, 'cli') }}",
        WEB: "${{ contains(fromJSON(inputs.plan).packages, 'web') }}",
      });
    }
    expect(producer.indexOf(upload)).toBeGreaterThan(
      producer.indexOf(step('Run docker-server integration tests')),
    );
  });

  it.skipIf(process.platform === 'win32')(
    'appends Java and TypeScript hits and requires the CLI report',
    () => {
      temp = mkdtempSync(path.join(tmpdir(), 'sonar-conformance-coverage-'));
      const coverage = path.join(temp, 'coverage');
      const java = path.join(temp, 'java-conformance-coverage');
      mkdirSync(coverage);
      mkdirSync(java);
      const typescript = path.join(temp, 'typescript-conformance-coverage');
      mkdirSync(typescript);
      const source = 'SF:src/index.ts\nDA:1,0\nend_of_record\n';
      const javaSource = 'SF:src/ingestion.ts\nDA:2,1\nend_of_record\n';
      writeFileSync(path.join(java, 'lcov.info'), javaSource);
      const tsSource = 'SF:src/typescript.ts\nDA:3,1\nend_of_record\n';
      writeFileSync(path.join(typescript, 'lcov.info'), tsSource);
      const script = namedStep(producer, 'Add compiler conformance to the CLI LCOV report').run;
      if (!script) throw new Error('Missing compiler LCOV merge step');
      const combine = () =>
        spawnSync('bash', ['-e', '-c', script], {
          cwd: temp,
          env: { ...process.env, RUNNER_TEMP: temp },
        });
      expect(combine().status).toBe(1);
      writeFileSync(path.join(coverage, 'lcov.info'), source);
      expect(combine().status).toBe(0);
      expect(readFileSync(path.join(coverage, 'lcov.info'), 'utf8')).toBe(
        source + javaSource + tsSource,
      );
    },
  );

  it('only saves shard timings for a manual run on main', () => {
    expect(readWorkflow('ci-tests').jobs['save-shard-timings'].if).toBe(
      "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
    );
  });
});
