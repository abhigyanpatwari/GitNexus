import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { load } from 'js-yaml';
import { expect, it } from 'vitest';

// Pins every place a compiler-conformance provider must appear to the list in
// .github/scripts/conformance-providers.cjs. A failure names what to add.
const root = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);
const providers = require('../../../.github/scripts/conformance-providers.cjs') as {
  id: string;
  label: string;
}[];
const plan = require('../../../.github/scripts/ci-plan.cjs') as {
  checks: Record<string, string[]>;
  affected(paths: string[]): Set<string>;
};
type Step = {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
};
type Job = {
  name?: string;
  env?: Record<string, string>;
  steps: Step[];
  strategy?: { matrix?: { include?: { provider: string; label: string }[] } };
};
const jobs = (
  load(readFileSync(path.join(root, '.github/workflows/ci-tests.yml'), 'utf8')) as {
    jobs: Record<string, Job>;
  }
).jobs;
const conformance = jobs['compiler-conformance'];
const merge = jobs['coverage-merge'];
const scripts = (
  JSON.parse(readFileSync(path.join(root, 'gitnexus/package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  }
).scripts;
const listFile = 'add it to .github/scripts/conformance-providers.cjs';

function expectNoProblems(problems: string[]) {
  expect(problems.join('\n')).toBe('');
}

it('matches the compiler-conformance matrix to the provider list', () => {
  const matrix = conformance.strategy?.matrix?.include ?? [];
  const problems = providers
    .filter(({ id, label }) => !matrix.some((m) => m.provider === id && m.label === label))
    .map(
      ({ id, label }) =>
        `Add { provider: ${id}, label: ${label} } to the compiler-conformance matrix in ci-tests.yml`,
    );
  for (const { provider } of matrix) {
    if (!providers.some(({ id }) => id === provider)) {
      problems.push(`Provider ${provider} is in the matrix: ${listFile}`);
    }
  }
  expect(conformance.name).toBe('${{ matrix.label }} compiler conformance');
  expectNoProblems(problems);
});

it('runs each compiler once and selects its own SDK', () => {
  const ids = conformance.strategy?.matrix?.include?.map(({ provider }) => provider) ?? [];
  expect(ids).toEqual(expect.arrayContaining(['kotlin', 'dart', 'objective-c', 'ruby', 'r']));
  expect(new Set(ids).size).toBe(ids.length);

  const java = conformance.steps.find((step) => step.uses?.startsWith('actions/setup-java@'));
  expect(java?.if).toBe("matrix.provider == 'java' || matrix.provider == 'kotlin'");
  expect(java?.with?.['java-version']).toBe('21');
  for (const id of ['kotlin', 'dart']) {
    const sdk = conformance.steps.find((step) => step.if === `matrix.provider == '${id}'`);
    expect(sdk?.run).toContain('curl --proto "=https"');
    expect(sdk?.run).toMatch(/[0-9a-f]{64}/);
    expect(sdk?.run).toContain('sha256sum --check');
    expect(sdk?.run).toContain('GITHUB_PATH');
  }
  const objc = conformance.steps.find((step) => step.if === "matrix.provider == 'objective-c'");
  expect(objc?.run).toContain('libclang');
  for (const [id, dependency, variable, executable] of [
    ['ruby', 'ruby', 'RUBY_BIN', 'ruby'],
    ['r', 'r-base-core', 'RSCRIPT_BIN', 'Rscript'],
  ]) {
    const setup = conformance.steps.find((step) => step.if === `matrix.provider == '${id}'`);
    expect(setup?.run).toContain(`--no-install-recommends ${dependency}`);
    expect(setup?.run).toContain(`${variable}=/usr/bin/${executable}`);
    expect(setup?.run).toContain('GITHUB_ENV');
  }
});

it('downloads each provider coverage artifact in the coverage job', () => {
  const problems: string[] = [];
  for (const { id, label } of providers) {
    const step = merge.steps.find((s) => s.name === `Download ${label} conformance coverage`);
    const expected = {
      name: `${id}-conformance-coverage`,
      path: `\${{ runner.temp }}/${id}-conformance-coverage`,
    };
    if (!step) {
      problems.push(
        `Add a "Download ${label} conformance coverage" step to coverage-merge, downloading ${expected.name} to ${expected.path}`,
      );
    } else if (step.uses !== './.github/actions/download-test-artifact') {
      problems.push(`"Download ${label} conformance coverage" must use download-test-artifact`);
    } else if (step.with?.name !== expected.name || step.with.path !== expected.path) {
      problems.push(`Download ${label} conformance coverage: expected ${JSON.stringify(expected)}`);
    }
  }
  for (const step of merge.steps) {
    const name = step.with?.name ?? '';
    const id = name.replace(/-conformance-coverage$/, '');
    if (name !== id && !providers.some((p) => p.id === id)) {
      problems.push(`coverage-merge downloads ${name}: ${listFile}`);
    }
  }
  const upload = conformance.steps.find((s) => s.name === 'Upload compiler conformance LCOV');
  expect(upload?.with).toEqual({
    name: '${{ matrix.provider }}-conformance-coverage',
    path: 'gitnexus/coverage/conformance/',
  });
  expectNoProblems(problems);
});

it('appends conformance LCOV only after every provider download succeeded', () => {
  const append = merge.steps.find(
    (s) => s.name === 'Add compiler conformance to the CLI LCOV report',
  );
  const problems: string[] = [];
  for (const { label } of providers) {
    const name = `Download ${label} conformance coverage`;
    const id = merge.steps.find((s) => s.name === name)?.id;
    if (!id) problems.push(`Give the "${name}" step an id`);
    else if (!append?.if?.includes(`steps.${id}.outcome == 'success'`)) {
      problems.push(
        `Add steps.${id}.outcome == 'success' to the condition of "Add compiler conformance to the CLI LCOV report"`,
      );
    }
  }
  expectNoProblems(problems);
});

it('uses provider ids that name a language provider directory', () => {
  const problems: string[] = [];
  for (const { id } of providers) {
    // The id is used unquoted in a shell loop and inside a pattern in ci-plan.cjs.
    if (!/^[a-z][a-z0-9-]*$/.test(id))
      problems.push(`Provider id ${id} must match [a-z][a-z0-9-]*`);
    // The conformance job requires covered lines under this directory.
    const directory = `gitnexus/src/core/ingestion/languages/${id}`;
    if (!existsSync(path.join(root, directory))) problems.push(`${directory} does not exist`);
  }
  expectNoProblems(problems);
});

it('lists the provider ids in the coverage job CONFORMANCE_PROVIDERS value', () => {
  expect(
    merge.env?.CONFORMANCE_PROVIDERS,
    `Set CONFORMANCE_PROVIDERS in coverage-merge to the provider ids of conformance-providers.cjs`,
  ).toBe(providers.map(({ id }) => id).join(' '));
});

it('derives the CI check names and input patterns in ci-plan.cjs from the list', () => {
  // Expected names come from the workflow matrix, not the list, so drift shows.
  const names = (conformance.strategy?.matrix?.include ?? []).map(
    ({ label }) => 'tests / ' + (conformance.name ?? '').replace('${{ matrix.label }}', label),
  );
  expect(
    plan.checks.conformance,
    'ci-plan.cjs checks.conformance must list each matrix job name, derived from conformance-providers.cjs',
  ).toEqual([...names, 'tests / ubuntu / coverage merge']);
  for (const { id } of providers) {
    expect(
      [...plan.affected([`gitnexus/test/integration/${id}-case.test.ts`])],
      `ci-plan.cjs must select conformance for ${id} tests`,
    ).toContain('conformance');
  }
});

it('defines a test:conformance:<id> script per provider', () => {
  expectNoProblems(
    providers
      .filter(({ id }) => !scripts[`test:conformance:${id}`])
      .map(({ id }) => `Add the npm script test:conformance:${id} to gitnexus/package.json`),
  );
});
