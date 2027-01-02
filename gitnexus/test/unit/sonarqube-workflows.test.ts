import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { load } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * SonarQube Cloud analysis runs in GitHub Actions without a stored token.
 * These tests pin what keeps that safe for fork pull requests: who may ask
 * for an OIDC token, where the scanner settings and the pull request identity
 * come from, and that nothing from the analysed checkout is executed.
 */
type Step = {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string | number | boolean>;
};
type Job = {
  name?: string;
  if?: string;
  uses?: string;
  needs?: string;
  steps?: Step[];
  permissions?: Record<string, string>;
  with?: Record<string, string>;
  outputs?: Record<string, string>;
};
type Workflow = {
  name: string;
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; 'cancel-in-progress': boolean | string };
  jobs: Record<string, Job>;
};

const root = path.resolve(__dirname, '../../..');
const workflowPath = (name: string) => path.join(root, '.github/workflows', name + '.yml');
const workflowText = (name: string) => readFileSync(workflowPath(name), 'utf8');
const workflow = (name: string) => load(workflowText(name)) as Workflow;

const SCAN = 'sonarqube';
const ENTRY = 'sonarqube-analysis';
const FORK = 'sonarqube-fork';
const scanSteps = workflow(SCAN).jobs.scan.steps ?? [];
const scanStep = (name: string) => {
  const step = scanSteps.find((candidate) => candidate.name === name);
  if (!step) throw new Error(`Missing scan step: ${name}`);
  return step;
};
const sameRepository = 'github.event.pull_request.head.repo.full_name == github.repository';
const otherRepository = 'github.event.pull_request.head.repo.full_name != github.repository';

const temps: string[] = [];
function tempDir(prefix: string) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SonarQube Cloud analysis in GitHub Actions', () => {
  it('authenticates with the run identity and stores no token', () => {
    for (const name of [SCAN, ENTRY, FORK]) {
      expect(workflowText(name)).not.toMatch(/secrets\./);
      expect(workflowText(name)).not.toMatch(/SONAR_TOKEN/);
      expect(workflow(name).permissions).toEqual({});
    }
    const scan = workflow(SCAN).jobs.scan;
    expect(scan.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    expect(scanStep('Authenticate to SonarQube Cloud').uses).toMatch(
      /^SonarSource\/sonarqube-auth-action@[0-9a-f]{40}$/,
    );
    expect(existsSync(path.join(root, '.sonarcloud.properties'))).toBe(false);
  });

  it('reads the analysed revision as data', () => {
    // The settings checkout comes first, into an empty workspace: nothing a
    // fork commits can sit at its path.
    expect(scanSteps.map((step) => step.name)).toEqual([
      "Check out the scanner settings of this workflow's revision",
      'Resolve the Dart reporter dependencies from the workflow revision',
      'Move the settings out of the workspace',
      'Check out the revision to analyse',
      'Require the expected commit',
      'Refuse links that leave the checkout',
      'Supply the Dart package map to the scanner',
      'Authenticate to SonarQube Cloud',
      'Install SonarScanner',
      'SonarQube scan',
    ]);
    const uses = scanSteps.flatMap((step) => (step.uses ? [step.uses.split('@')[0]] : []));
    expect(uses).toEqual([
      'actions/checkout',
      'actions/checkout',
      'SonarSource/sonarqube-auth-action',
      'SonarSource/sonarqube-scan-action',
    ]);
    for (const step of scanSteps) {
      if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
      if (step.uses?.startsWith('actions/checkout@')) {
        expect(step.with?.['persist-credentials']).toBe(false);
      }
      // No package manager, compiler or interpreter is invoked on the checkout.
      const commands = (step.run ?? '').replace(/^\s*#.*$/gm, '');
      expect(commands).not.toMatch(
        /(^|[\s;&|(])(npm|npx|node|javac|java|mvn|gradle|pip|python3?|make|sh|bash)\s/m,
      );
    }
    // The pull request is read through this repository's ref, so origin/main
    // is this repository's main for a fork too.
    expect(scanStep('Check out the revision to analyse').with).toMatchObject({
      'fetch-depth': 0,
      ref: "${{ inputs.pr-number != '' && format('refs/pull/{0}/head', inputs.pr-number) || inputs.head-sha }}",
    });
    expect(scanStep('Check out the revision to analyse').with).not.toHaveProperty('repository');
    // actions/checkout refuses fork code under workflow_run unless a step opts
    // in. Only this step does, and only for the workflow_run caller.
    expect(scanStep('Check out the revision to analyse').with).toMatchObject({
      'allow-unsafe-pr-checkout': "${{ github.event_name == 'workflow_run' }}",
    });
    for (const name of [SCAN, ENTRY, FORK]) {
      expect(workflowText(name).match(/allow-unsafe-pr-checkout:/g) ?? []).toHaveLength(
        name === SCAN ? 1 : 0,
      );
    }
  });

  it('takes the scanner settings from the revision that owns the workflow', () => {
    expect(scanStep("Check out the scanner settings of this workflow's revision").with).toEqual({
      ref: '${{ github.sha }}',
      path: '.sonar-settings',
      'persist-credentials': false,
      'sparse-checkout': [
        'sonar-project.properties',
        'gitnexus/tools/compiler-conformance/dart/pubspec.yaml',
        'gitnexus/tools/compiler-conformance/dart/pubspec.lock',
      ].join('\n'),
      'sparse-checkout-cone-mode': false,
    });
    const move = scanStep('Move the settings out of the workspace').run ?? '';
    expect(move).toContain('"$RUNNER_TEMP/sonar-project.properties"');
    expect(move).toContain('rm -rf .sonar-settings');
    // The version check that installs the scanner starts from an empty
    // directory, so it does not look at a settings file in the analysed tree.
    expect(move).toContain('mkdir -p "$RUNNER_TEMP/sonar-empty"');
    expect(scanStep('Install SonarScanner').with).toEqual({
      args: '--version',
      projectBaseDir: '${{ runner.temp }}/sonar-empty',
    });
  });

  it('resolves the locked Dart packages before the analysed checkout exists', () => {
    const setup = scanStep('Resolve the Dart reporter dependencies from the workflow revision');
    expect(setup.run).toContain(
      '.sonar-settings/gitnexus/tools/compiler-conformance/dart/pubspec.',
    );
    expect(setup.run).toContain('cd "$RUNNER_TEMP/sonar-dart"');
    expect(setup.run).toContain('dart pub get --enforce-lockfile --no-precompile');
    const dart = workflow('ci-tests').jobs['compiler-conformance'].steps?.find(
      (step) => step.if === "matrix.provider == 'dart'",
    );
    const download = dart?.run?.split('unzip')[0].trim();
    expect(download).toContain('curl --proto "=https"');
    expect(download).toContain('sha256sum --check');
    expect(setup.run).toContain(download);
    for (const step of scanSteps.slice(scanSteps.indexOf(setup) + 1)) {
      expect(step.run ?? '').not.toMatch(/\bdart\s+pub\b/);
    }
  });

  it('analyses a pull request once: here for this repository, after the handoff for a fork', () => {
    const entry = workflow(ENTRY);
    expect(entry.on).toEqual({ pull_request: null, push: { branches: ['main'] } });
    expect(entry.concurrency).toEqual({
      group: '${{ github.workflow }}-${{ github.ref }}',
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    });
    expect(entry.jobs.repository.if).toBe(`github.event_name == 'push' || ${sameRepository}`);
    expect(entry.jobs.repository.uses).toBe('./.github/workflows/sonarqube.yml');
    expect(entry.jobs.repository.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    expect(entry.jobs.repository.with).toEqual({
      'head-sha': '${{ github.event.pull_request.head.sha || github.sha }}',
      'pr-number':
        "${{ github.event.pull_request.number && format('{0}', github.event.pull_request.number) || '' }}",
      'head-ref': "${{ github.event.pull_request.head.ref || '' }}",
      'base-ref': "${{ github.event.pull_request.base.ref || '' }}",
    });
    // A fork's job holds no permission and only has to complete.
    expect(entry.jobs.fork.if).toBe(`github.event_name == 'pull_request' && ${otherRepository}`);
    expect(entry.jobs.fork.permissions).toBeUndefined();
    expect(entry.jobs.fork.uses).toBeUndefined();
    expect(entry.jobs.fork.steps?.every((step) => !step.uses)).toBe(true);
  });

  it('analyses a fork from workflow_run with GitHub-controlled identity only', () => {
    const fork = workflow(FORK);
    expect(fork.on).toEqual({
      workflow_run: { workflows: [workflow(ENTRY).name], types: ['completed'] },
    });
    expect(fork.concurrency).toEqual({
      group:
        "${{ github.workflow }}-${{ github.event.workflow_run.pull_requests[0].number || format('{0}/{1}', github.event.workflow_run.head_repository.full_name, github.event.workflow_run.head_branch) }}",
      'cancel-in-progress': true,
    });
    const { identify, scan } = fork.jobs;
    for (const condition of [
      "github.event.workflow_run.event == 'pull_request'",
      "github.event.workflow_run.conclusion == 'success'",
      'github.event.workflow_run.head_repository.full_name != github.repository',
    ]) {
      expect(identify.if).toContain(condition);
    }
    expect(identify.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    const steps = identify.steps ?? [];
    expect(steps.map((step) => step.name)).toEqual([
      'Check out the resolver',
      'Resolve the open pull request for this head',
    ]);
    // No ref: the resolver comes from the default branch that owns this run.
    expect(steps[0].with).not.toHaveProperty('ref');
    expect(steps[0].with?.['persist-credentials']).toBe(false);
    expect(steps[1].env).toEqual({
      GH_TOKEN: '${{ github.token }}',
      GH_REPO: '${{ github.repository }}',
      WF_HEAD_SHA: '${{ github.event.workflow_run.head_sha }}',
      WF_HEAD_REPO: '${{ github.event.workflow_run.head_repository.full_name }}',
      WF_HEAD_BRANCH: '${{ github.event.workflow_run.head_branch }}',
    });
    expect(workflowText(FORK)).not.toMatch(/download-artifact/);

    expect(scan.needs).toBe('identify');
    expect(scan.if).toBe("needs.identify.outputs.pr-number != ''");
    expect(scan.name).toBe(
      "${{ needs.identify.outputs.pr-number && format('Fork PR #{0}', needs.identify.outputs.pr-number) || 'Fork' }}",
    );
    expect(scan.uses).toBe('./.github/workflows/sonarqube.yml');
    expect(scan.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    expect(scan.with).toEqual({
      'head-sha': '${{ needs.identify.outputs.head-sha }}',
      'pr-number': '${{ needs.identify.outputs.pr-number }}',
      'head-ref': '${{ needs.identify.outputs.head-ref }}',
      'base-ref': '${{ needs.identify.outputs.base-ref }}',
    });
    expect(readFileSync(path.join(root, '.github/zizmor.yml'), 'utf8')).toContain(
      '- sonarqube-fork.yml',
    );
  });

  it('keeps sources and tests in separate sets and imports no coverage', () => {
    const text = readFileSync(path.join(root, 'sonar-project.properties'), 'utf8');
    const settings = new Map(
      text
        .replace(/\\\n\s*/g, '')
        .split('\n')
        .filter((line) => line && !line.startsWith('#'))
        .map((line) => {
          const at = line.indexOf('=');
          return [line.slice(0, at), line.slice(at + 1)] as const;
        }),
    );
    const list = (key: string) => (settings.get(key) ?? '').split(',').filter(Boolean);
    expect(settings.get('sonar.organization')).toBe('abhigyanpatwari');
    expect(settings.get('sonar.projectKey')).toBe('abhigyanpatwari_GitNexus');
    expect(settings.get('sonar.sources')).toBe('.');
    expect(settings.get('sonar.tests')).toBe('.');
    expect(list('sonar.test.inclusions').length).toBeGreaterThan(0);
    for (const pattern of list('sonar.test.inclusions')) {
      expect(list('sonar.exclusions')).toContain(pattern);
    }
    expect(settings.get('sonar.coverage.exclusions')).toBe('**/*');
    expect([...settings.keys()].some((key) => key.includes('lcov'))).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('Dart package map for the scanner', () => {
  it('only writes the trusted package map to a fresh reporter directory', () => {
    const temp = tempDir('gitnexus-sonar-dart-');
    const checkout = path.join(temp, 'checkout');
    const reporter = path.join(checkout, 'gitnexus/tools/compiler-conformance/dart');
    const trusted = path.join(temp, 'sonar-dart/.dart_tool');
    mkdirSync(trusted, { recursive: true });
    writeFileSync(path.join(trusted, 'package_config.json'), 'trusted');
    mkdirSync(reporter, { recursive: true });
    const step = scanStep('Supply the Dart package map to the scanner');
    const supply = () =>
      spawnSync('bash', ['-c', step.run ?? 'exit 99'], {
        cwd: checkout,
        env: { ...process.env, RUNNER_TEMP: temp },
      }).status;
    const dest = path.join(reporter, '.dart_tool');
    expect(supply()).toBe(0);
    expect(existsSync(dest)).toBe(false);
    writeFileSync(path.join(reporter, 'report.dart'), '');
    symlinkSync('..', dest);
    expect(supply()).not.toBe(0);
    expect(existsSync(path.join(reporter, '../package_config.json'))).toBe(false);
    rmSync(dest);
    expect(supply()).toBe(0);
    expect(readFileSync(path.join(dest, 'package_config.json'), 'utf8')).toBe('trusted');
    expect(supply()).not.toBe(0);
  });
});

// The step runs on ubuntu-latest and resolves links with GNU `realpath -m`,
// which the BSD realpath on macOS rejects as an illegal option.
describe.skipIf(process.platform !== 'linux')('links in the analysed checkout', () => {
  function check(setup: (dir: string) => void) {
    const temp = tempDir('gitnexus-sonar-links-');
    const checkout = path.join(temp, 'checkout');
    mkdirSync(path.join(checkout, 'src'), { recursive: true });
    mkdirSync(path.join(checkout, '.git'));
    writeFileSync(path.join(checkout, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(path.join(temp, 'outside.txt'), 'runner file\n');
    setup(checkout);
    const step = scanStep('Refuse links that leave the checkout');
    return spawnSync('bash', ['-c', step.run ?? 'exit 99'], { cwd: checkout, encoding: 'utf8' });
  }

  it('accepts a checkout without links and a link that stays inside', () => {
    expect(check(() => {}).status).toBe(0);
    expect(check((dir) => symlinkSync('src/a.ts', path.join(dir, 'alias.ts'))).status).toBe(0);
    // Git's own directory is not analysed.
    expect(check((dir) => symlinkSync('/etc/hostname', path.join(dir, '.git', 'x'))).status).toBe(
      0,
    );
  });

  it.each([
    [
      'an absolute path on the runner',
      (dir: string) => symlinkSync('/proc/self/environ', path.join(dir, 'env.py')),
    ],
    [
      'a relative path above the checkout',
      (dir: string) => symlinkSync('../../outside.txt', path.join(dir, 'src', 'up.ts')),
    ],
    [
      'a directory outside the checkout',
      (dir: string) => symlinkSync('/etc', path.join(dir, 'etc')),
    ],
    [
      'a chain that ends outside',
      (dir: string) => {
        symlinkSync('../outside.txt', path.join(dir, 'hop'));
        symlinkSync('hop', path.join(dir, 'src', 'via.ts'));
      },
    ],
  ])('fails on a link to %s', (_name, setup) => {
    const result = check(setup);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('::error::A symbolic link resolves outside the checkout');
  });
});

describe.skipIf(process.platform === 'win32')('SonarQube scan step', () => {
  const HEAD = 'a'.repeat(40);

  function scan(env: Record<string, string>, scanner = 'printf "%s\\n" "$@"') {
    const temp = tempDir('gitnexus-sonar-scan-');
    writeFileSync(path.join(temp, 'sonar-scanner'), `#!/usr/bin/env bash\n${scanner}\n`);
    chmodSync(path.join(temp, 'sonar-scanner'), 0o755);
    const result = spawnSync('bash', ['-c', scanStep('SonarQube scan').run ?? 'exit 99'], {
      encoding: 'utf8',
      env: {
        PATH: `${temp}${path.delimiter}${process.env.PATH}`,
        RUNNER_TEMP: '/runner/temp',
        HEAD_SHA: HEAD,
        PR_NUMBER: '',
        HEAD_REF: '',
        BASE_REF: '',
        ...env,
      },
    });
    return { status: result.status, lines: result.stdout.split('\n'), output: result.stdout };
  }

  it('passes the pull request and the revision explicitly', () => {
    const branch = 'fix/a b;$(touch pwned)`id`';
    const { status, lines } = scan({ PR_NUMBER: '4396', HEAD_REF: branch, BASE_REF: 'main' });
    expect(status).toBe(0);
    expect(lines).toEqual(
      expect.arrayContaining([
        '-Dproject.settings=/runner/temp/sonar-project.properties',
        '-Dsonar.organization=abhigyanpatwari',
        '-Dsonar.projectKey=abhigyanpatwari_GitNexus',
        '-Dsonar.qualitygate.wait=true',
        '-Dsonar.java.binaries=/runner/temp/sonar-empty',
        `-Dsonar.scm.revision=${HEAD}`,
        '-Dsonar.pullrequest.key=4396',
        // One argument, whatever the fork named its branch.
        `-Dsonar.pullrequest.branch=${branch}`,
        '-Dsonar.pullrequest.base=main',
      ]),
    );
    expect(lines.some((line) => line.startsWith('-Dsonar.branch.name'))).toBe(false);
  });

  it('analyses a push as the main branch', () => {
    const { status, lines } = scan({});
    expect(status).toBe(0);
    expect(lines).toContain('-Dsonar.branch.name=main');
    expect(lines).toContain(`-Dsonar.scm.revision=${HEAD}`);
    expect(lines.some((line) => line.startsWith('-Dsonar.pullrequest'))).toBe(false);
  });

  it.each([
    ['a number that is not one', { PR_NUMBER: '12; id', HEAD_REF: 'fix', BASE_REF: 'main' }],
    ['a missing head branch', { PR_NUMBER: '12', HEAD_REF: '', BASE_REF: 'main' }],
    ['a missing base branch', { PR_NUMBER: '12', HEAD_REF: 'fix', BASE_REF: '' }],
  ])('refuses a pull request analysis with %s', (_name, env) => {
    const { status, output } = scan(env);
    expect(status).toBe(1);
    expect(output).not.toContain('-Dsonar.projectKey');
  });

  it('fails when the scanner fails or an analyzer logs an error', () => {
    expect(scan({}, 'echo "10:00:00.000 INFO  done"; exit 3').status).toBe(3);
    const logged = scan({}, 'echo "10:00:00.000 ERROR Unable to parse file"');
    expect(logged.status).toBe(1);
    expect(logged.output).toContain('::error::SonarScanner logged 1 error(s)');
    expect(scan({}, 'echo "10:00:00.000 INFO  ERROR in a message is not a level"').status).toBe(0);
  });

  it('reports the known lone-surrogate message without failing, and still counts other errors', () => {
    const known =
      'echo "10:00:00.000 ERROR Failed to deserialize Protobuf message: Protocol message had invalid UTF-8."';
    const alone = scan({}, known);
    expect(alone.status).toBe(0);
    expect(alone.output).toContain('::notice::SonarScanner logged 1 syntax tree handover error(s)');
    const mixed = scan({}, known + '; echo "10:00:01.000 ERROR Unable to parse file"');
    expect(mixed.status).toBe(1);
    expect(mixed.output).toContain('::error::SonarScanner logged 1 error(s)');
  });
});
