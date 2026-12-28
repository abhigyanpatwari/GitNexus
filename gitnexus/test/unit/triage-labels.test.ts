import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { load } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';

const root = resolve(__dirname, '../../../.github');
const { classifyTriageLabels, syncTriageLabels } = createRequire(import.meta.url)(
  '../../../.github/scripts/triage-labels.cjs',
) as {
  classifyTriageLabels(input: { title: string; body?: string | null; files?: string[] }): string[];
  syncTriageLabels(input: { github: object; context: object; core: object }): Promise<void>;
};

it('runs the same trusted labeler under separate PR and issue write permissions', () => {
  type Job = {
    name: string;
    if: string;
    permissions: Record<string, string>;
    steps: { uses: string; if?: string; with: Record<string, unknown> }[];
  };
  const workflow = load(readFileSync(resolve(root, 'workflows/labeler.yml'), 'utf8')) as {
    name: string;
    on: Record<string, { types: string[] }>;
    jobs: Record<string, Job>;
    concurrency: { group: string };
  };
  const events = ['opened', 'edited', 'reopened'];
  expect(workflow.name).toBe('Labeler');
  expect(workflow.on.issues.types).toEqual(events);
  // A second PR trigger also registers skipped jobs under the same check names.
  expect(workflow.on).not.toHaveProperty('pull_request');
  expect(workflow.on.pull_request_target.types).toEqual([...events, 'synchronize']);
  expect(workflow.concurrency.group).toContain('github.event_name');
  expect(workflow.concurrency.group).toContain('github.event.issue.number');

  const validate = workflow.jobs['validate-title'];
  const pr = workflow.jobs.autolabel;
  const issue = workflow.jobs['label-issue'];
  expect(validate.name).toBe('Validate PR title');
  expect(validate.if).toBe("github.event_name == 'pull_request_target'");
  expect(validate.permissions).toEqual({ 'pull-requests': 'read' });
  expect(validate.steps).toHaveLength(1);
  expect(validate.steps[0].uses).toMatch(/^amannn\/action-semantic-pull-request@[0-9a-f]{40}$/);
  expect(validate.steps[0].with).toMatchObject({ requireScope: true, wip: false });
  expect(pr.if).toContain("github.event_name == 'pull_request_target'");
  expect(pr.if).toContain("github.event.pull_request.user.login != 'dependabot[bot]'");
  expect(pr.permissions).toEqual({ contents: 'read', 'pull-requests': 'write' });
  expect(pr.steps[0].uses).toContain('release-drafter/release-drafter/autolabeler@');
  expect(pr.steps[0].if).toBe("github.event.action != 'synchronize'");
  expect(issue.if).toBe("github.event_name == 'issues'");
  expect(issue.permissions).toEqual({ contents: 'read', issues: 'write' });
  expect(issue.steps).toEqual(pr.steps.slice(1));
  const [checkout, labeler] = issue.steps;
  expect(checkout.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
  // Both events supply a trusted commit. Never override it with a PR ref or repository.
  expect(checkout.with).toEqual({
    'persist-credentials': false,
    'sparse-checkout': '.github/scripts/triage-labels.cjs',
    'sparse-checkout-cone-mode': false,
  });
  expect(labeler.uses).toMatch(/^actions\/github-script@[0-9a-f]{40}$/);
  expect(labeler.with.script).toContain("require('./.github/scripts/triage-labels.cjs')");
  expect(labeler.with.script).not.toContain('${{');
});

it('requires a nonempty scope for each conventional title and generates just one for Dependabot', () => {
  const { jobs } = load(readFileSync(resolve(root, 'workflows/labeler.yml'), 'utf8')) as {
    jobs: Record<
      string,
      { steps: { with: { scopes: string; subjectPattern: string; types: string } }[] }
    >;
  };
  const { scopes, subjectPattern, types } = jobs['validate-title'].steps[0].with;
  expect(types.trim().split('\n')).toEqual(expect.arrayContaining(['fix', 'chore', 'feat']));
  // The pinned action anchors the scope regex and checks each comma-separated entry.
  const scope = new RegExp('^(?:' + scopes + ')$');
  for (const value of ['cli', 'scope-resolution', 'C++', 'deps-dev']) expect(value).toMatch(scope);
  for (const value of ['', '   ', 'deps)(deps']) expect(value).not.toMatch(scope);
  expect('MCP tool schema').toMatch(new RegExp(subjectPattern));
  expect('ab').not.toMatch(new RegExp(subjectPattern));
  const { updates } = load(readFileSync(resolve(root, 'dependabot.yml'), 'utf8')) as {
    updates: { 'commit-message': object }[];
  };
  for (const update of updates) {
    expect(update['commit-message']).toEqual({ prefix: 'chore', include: 'scope' });
  }
});

describe('triage rules', () => {
  it('uses multiple scopes and aliases when paths alone cannot identify the layers', () => {
    const labels = classifyTriageLabels({
      title: 'feat(web, api): show request timing',
      files: ['docs/timing.md'],
    });
    expect(labels.sort()).toEqual(['area:docs', 'area:web', 'layer:server', 'layer:ui']);
  });

  it('trims and deduplicates scopes around issue title separators', () => {
    const labels = classifyTriageLabels({ title: '[ JS / TS, js ] missing definitions' });
    expect(labels.filter((name) => name.startsWith('lang:')).sort()).toEqual([
      'lang:javascript',
      'lang:typescript',
    ]);
  });

  it('uses PR files and scope without matching the unchecked PR template', () => {
    const labels = classifyTriageLabels({
      title: 'fix(mcp)!: rank embedding results',
      body: readFileSync(resolve(root, 'PULL_REQUEST_TEMPLATE.md'), 'utf8'),
      files: ['gitnexus/src/mcp/tools.ts', 'gitnexus/src/core/embeddings/index.ts'],
    });
    expect(labels.sort()).toEqual(['area:gitnexus', 'layer:core', 'layer:mcp', 'topic:embeddings']);
  });

  it('allows changes across packages without treating implementation languages as providers', () => {
    const labels = classifyTriageLabels({
      title: 'refactor: migrate browser logic to TypeScript',
      files: ['gitnexus-web/src/App.tsx', 'gitnexus-shared/src/graph/nodes.ts', 'docs/graph.md'],
    });
    expect(labels.sort()).toEqual([
      'area:docs',
      'area:shared',
      'area:web',
      'layer:ui',
      'topic:graph',
    ]);
  });

  it('recognizes the supported provider IDs in scopes and directories', () => {
    for (const id of Object.values(SupportedLanguages)) {
      const label = 'lang:' + id;
      expect(classifyTriageLabels({ title: 'fix(' + id + '): imports', files: [] })).toContain(
        label,
      );
      const files = ['gitnexus/src/core/ingestion/languages/' + id + '/scope-resolver.ts'];
      const labels = classifyTriageLabels({ title: 'fix: imports', files });
      expect(labels).toContain(label);
      expect(labels).toContain('topic:scope-resolution');
    }
  });

  it('maps the vendored objc grammar to the Objective-C provider', () => {
    const labels = classifyTriageLabels({
      title: 'chore(vendor): update grammar',
      files: ['gitnexus/vendor/tree-sitter-objc/package.json'],
    });
    expect(labels.sort()).toEqual(['area:gitnexus', 'lang:objective-c', 'topic:languages']);
  });

  it('recognizes language-specific tests, provider docs and multiple scopes', () => {
    const labels = classifyTriageLabels({
      title: 'fix(C++,C#): resolve methods',
      files: [
        'gitnexus/test/unit/scope-resolution/go/methods.test.ts',
        'docs/languages/r-provider.md',
      ],
    });
    expect(labels.filter((name) => name.startsWith('lang:')).sort()).toEqual([
      'lang:cpp',
      'lang:csharp',
      'lang:go',
      'lang:r',
    ]);
  });

  it('keeps only explicitly scoped language labels for changes across many providers', () => {
    const files = Object.values(SupportedLanguages).map(
      (id) => 'gitnexus/src/core/ingestion/languages/' + id + '/index.ts',
    );
    const labels = classifyTriageLabels({ title: 'fix(swift): align provider contracts', files });
    expect(labels.filter((name) => name.startsWith('lang:'))).toEqual(['lang:swift']);
    expect(labels).toContain('topic:languages');
  });

  it.each([
    ['gitnexus/src/core/ingestion/route-extractors/nextjs.ts', 'topic:routes'],
    ['gitnexus/src/cli/detect-changes-format.ts', 'topic:impact'],
    ['gitnexus-shared/src/impact-risk.ts', 'topic:impact'],
  ])('identifies the topic from %s without a matching title', (file, topic) => {
    expect(
      classifyTriageLabels({ title: 'fix(core): handle missing values', files: [file] }),
    ).toContain(topic);
  });

  it.each([
    ['Spring routes ignore an inherited path', 'topic:routes'],
    ['detect_changes omits untracked sources', 'topic:impact'],
    ['Incremental analyze leaves stale calls', 'topic:indexing'],
    ['JS/TS: member calls have the wrong target', 'topic:scope-resolution'],
    ['R support follow-ups', 'lang:r'],
    ['Go parser fails', 'lang:go'],
  ])('recognizes a project-specific issue title like "%s"', (title, label) => {
    expect(classifyTriageLabels({ title })).toContain(label);
  });

  it('recognizes JS/TS as two languages and keeps Objective-C separate from C', () => {
    expect(classifyTriageLabels({ title: 'JS/TS: wrong target' })).toEqual(
      expect.arrayContaining(['lang:javascript', 'lang:typescript']),
    );
    const labels = classifyTriageLabels({ title: 'Objective-C support' });
    expect(labels).toContain('lang:objective-c');
    expect(labels).not.toContain('lang:c');
  });

  it.each(['bug_report', 'feature_request'])(
    'handles every %s Area option in isolation',
    (form) => {
      const template = load(
        readFileSync(resolve(root, 'ISSUE_TEMPLATE', form + '.yml'), 'utf8'),
      ) as {
        body: { id?: string; attributes: { options: string[] } }[];
      };
      const options = template.body.find((field) => field.id === 'area')?.attributes.options ?? [];
      const expected = ['area:gitnexus', 'area:web', 'area:ci', 'area:docs', undefined];
      expect(options).toHaveLength(expected.length);
      for (const [index, option] of options.entries()) {
        const body = '### Area\r\n\r\n' + option + '\r\n\r\n### Severity\r\n\r\nsev:1-critical';
        expect(classifyTriageLabels({ title: 'Unexpected result', body })).toEqual(
          expected[index] ? [expected[index]] : [],
        );
      }
    },
  );

  it('uses issue answers and skips log, environment and checklist text', () => {
    const body = [
      '### Area\n\ngitnexus (CLI / core / indexing / MCP server)',
      '### Problem or opportunity\n\nMCP returns no results for vector search.',
      '### Proposed solution\n\nReport missing embeddings.',
      '### Environment\n\nGitHub Actions, gitnexus-web, cli',
      '### Logs / screenshots\n\nrun-ci, fix-now, release, topic:other, wiki',
    ].join('\n\n');
    expect(classifyTriageLabels({ title: 'No results', body }).sort()).toEqual([
      'area:gitnexus',
      'layer:mcp',
      'topic:embeddings',
      'topic:search',
    ]);
  });

  it.each([
    ['Summary', 'C++', 'lang:cpp'],
    ['Problem or opportunity', 'C#', 'lang:csharp'],
  ])('recognizes language names with punctuation in the %s field', (field, language, label) => {
    const body = '### ' + field + '\n\n' + language + ' imports fail.\n\n### Logs\n\nC++ and C#';
    const labels = classifyTriageLabels({ title: 'Imports fail', body });
    expect(labels.filter((name) => name.startsWith('lang:'))).toEqual([label]);
  });

  it('handles blank issues and does not use arbitrary input as label names', () => {
    expect(classifyTriageLabels({ title: 'Python: missing methods', body: null }).sort()).toEqual([
      'area:gitnexus',
      'lang:python',
      'layer:core',
      'topic:languages',
    ]);
    expect(
      classifyTriageLabels({ title: 'Something broke', body: 'The web UI is blank.' }).sort(),
    ).toEqual(['area:web', 'layer:ui']);
    expect(
      classifyTriageLabels({ title: 'fix(run-ci): go to definition', body: 'fix-now' }),
    ).toEqual([]);
  });

  it('honors a selected area over incidental mentions of other packages', () => {
    const body =
      '### Area\n\nDocumentation / developer experience\n\n### Summary\n\nMissing gitnexus-web setup instructions.';
    expect(classifyTriageLabels({ title: 'Incorrect example', body })).toEqual(['area:docs']);
  });

  it('recognizes multiple options in a manually edited Area answer', () => {
    const body =
      '### Area\n\nCI / release / packaging (review agent) and Documentation / developer experience';
    expect(classifyTriageLabels({ title: 'Classify review comments', body }).sort()).toEqual([
      'area:ci',
      'area:docs',
    ]);
  });
});

function triageFixture({
  title,
  files,
  changedFiles = files?.length,
  labels = [],
  available = [],
  history = [],
}: {
  title: string;
  files?: string[];
  changedFiles?: number;
  labels?: string[];
  available?: string[];
  history?: [string, string, string][];
}) {
  const repo = { owner: 'owner', repo: 'repo' };
  const context = {
    repo,
    issue: { number: 17 },
    eventName: files ? 'pull_request_target' : 'issues',
  };
  const item = { title, changed_files: changedFiles, labels: labels.map((name) => ({ name })) };
  const issues = {
    get: vi.fn(() => ({ data: item })),
    listLabelsForRepo: vi.fn(() => ({ data: available.map((name) => ({ name })) })),
    listEvents: vi.fn(() => ({
      data: history.map(([event, name, login]) => ({ event, label: { name }, actor: { login } })),
    })),
    addLabels: vi.fn(),
    createLabel: vi.fn(),
    removeLabel: vi.fn(),
  };
  const pulls = {
    get: vi.fn(() => ({ data: item })),
    listFiles: vi.fn(() => ({ data: files?.map((filename) => ({ filename })) })),
  };
  type Page = { data: unknown[] };
  const github = {
    rest: { issues, pulls },
    paginate(request: (params: object) => Page, params: object, map?: (page: Page) => unknown[]) {
      const page = request(params);
      return map ? map(page) : page.data;
    },
  };
  const core = { warning: vi.fn() };
  return { issues, pulls, core, run: () => syncTriageLabels({ github, context, core }) };
}

describe('GitHub label changes', () => {
  it('creates only missing labels and adds them without replacing existing labels', async () => {
    const { run, issues, pulls } = triageFixture({
      title: 'fix: layout',
      files: ['gitnexus-web/src/App.tsx'],
      labels: ['bug', 'run-ci', 'topic:custom'],
      available: ['AREA:WEB'],
    });
    await run();
    expect(pulls.listFiles).toHaveBeenCalledWith(
      expect.objectContaining({ pull_number: 17, per_page: 100 }),
    );
    expect(issues.createLabel).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'layer:ui', color: expect.stringMatching(/^[0-9a-f]{6}$/) }),
    );
    expect(issues.addLabels).toHaveBeenCalledExactlyOnceWith({
      owner: 'owner',
      repo: 'repo',
      issue_number: 17,
      labels: ['area:web', 'layer:ui'],
    });
    expect(issues.removeLabel).not.toHaveBeenCalled();
  });

  it('removes stale bot labels while respecting manual additions and removals on issues', async () => {
    const { run, issues, pulls } = triageFixture({
      title: 'MCP tools missing',
      labels: ['area:gitnexus', 'layer:cli', 'area:docs', 'bug', 'sev:2-high', 'topic:custom'],
      history: [
        ['labeled', 'layer:cli', 'github-actions[bot]'],
        ['labeled', 'area:docs', 'github-actions[bot]'],
        ['unlabeled', 'area:docs', 'maintainer'],
        ['labeled', 'area:docs', 'maintainer'],
        ['unlabeled', 'layer:mcp', 'maintainer'],
      ],
    });
    await run();
    expect(pulls.get).not.toHaveBeenCalled();
    expect(pulls.listFiles).not.toHaveBeenCalled();
    expect(issues.addLabels).not.toHaveBeenCalled();
    expect(issues.removeLabel).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ issue_number: 17, name: 'layer:cli' }),
    );
  });

  it('does no writes on a repeat delivery and preserves labels on incomplete file lists', async () => {
    const first = triageFixture({
      title: 'MCP tools missing',
      labels: ['area:gitnexus', 'layer:mcp'],
    });
    await first.run();
    expect(first.issues.addLabels).not.toHaveBeenCalled();
    expect(first.issues.removeLabel).not.toHaveBeenCalled();
    const partial = triageFixture({
      title: 'chore: bulk update',
      files: [],
      changedFiles: 3001,
      labels: ['area:docs'],
      history: [['labeled', 'area:docs', 'github-actions[bot]']],
    });
    await partial.run();
    expect(partial.issues.removeLabel).not.toHaveBeenCalled();
    expect(partial.core.warning).toHaveBeenCalledOnce();
  });

  it('tolerates concurrent label creation but surfaces other validation errors', async () => {
    const race = triageFixture({ title: 'Documentation typo' });
    race.issues.createLabel.mockRejectedValue({
      status: 422,
      response: { data: { errors: [{ code: 'already_exists' }] } },
    });
    await race.run();
    expect(race.issues.addLabels).toHaveBeenCalledOnce();
    const invalid = triageFixture({ title: 'Documentation typo' });
    invalid.issues.createLabel.mockRejectedValue({ status: 422 });
    await expect(invalid.run()).rejects.toMatchObject({ status: 422 });
    expect(invalid.issues.addLabels).not.toHaveBeenCalled();
  });
});
