import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  WikiGenerator,
  type ModuleTreeNode,
  type WikiOptions,
} from '../../src/core/wiki/generator.js';

const {
  callLLMMock,
  getAllFilesMock,
  getIntraModuleCallEdgesMock,
  getProcessesForFilesMock,
  getInterModuleEdgesForOverviewMock,
  getAllProcessesMock,
} = vi.hoisted(() => ({
  callLLMMock: vi.fn(),
  getAllFilesMock: vi.fn().mockResolvedValue([]),
  getIntraModuleCallEdgesMock: vi.fn().mockResolvedValue([]),
  getProcessesForFilesMock: vi.fn().mockResolvedValue([]),
  getInterModuleEdgesForOverviewMock: vi.fn().mockResolvedValue([]),
  getAllProcessesMock: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../src/core/wiki/graph-queries.js', () => ({
  initWikiDb: vi.fn().mockResolvedValue(undefined),
  closeWikiDb: vi.fn().mockResolvedValue(undefined),
  touchWikiDb: vi.fn(),
  pinWikiDb: vi.fn(() => vi.fn()),
  getFilesWithExports: vi.fn().mockResolvedValue([]),
  getAllFiles: getAllFilesMock,
  getIntraModuleCallEdges: getIntraModuleCallEdgesMock,
  getInterModuleCallEdges: vi.fn().mockResolvedValue({ incoming: [], outgoing: [] }),
  getProcessesForFiles: getProcessesForFilesMock,
  getAllProcesses: getAllProcessesMock,
  getInterModuleEdgesForOverview: getInterModuleEdgesForOverviewMock,
}));

vi.mock('../../src/core/wiki/llm-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/wiki/llm-client.js')>();
  return {
    ...actual,
    callLLM: callLLMMock,
  };
});

describe('WikiGenerator slug propagation in prompts', () => {
  let tmpRepoDir: string;
  let tmpStorageDir: string;
  let tmpWikiDir: string;

  beforeEach(async () => {
    tmpRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-slugs-repo-'));
    tmpStorageDir = path.join(tmpRepoDir, '.gitnexus');
    tmpWikiDir = path.join(tmpStorageDir, 'wiki');
    await fs.mkdir(tmpWikiDir, { recursive: true });

    await fs.writeFile(
      path.join(tmpRepoDir, 'package.json'),
      JSON.stringify({ name: 'test-project', description: 'Test project description' }),
      'utf-8',
    );

    callLLMMock.mockReset();
    callLLMMock.mockResolvedValue({
      content: '## Overview\n\nGenerated documentation content.',
    });
    getAllFilesMock.mockResolvedValue([]);
    getIntraModuleCallEdgesMock.mockResolvedValue([]);
    getProcessesForFilesMock.mockResolvedValue([]);
    getInterModuleEdgesForOverviewMock.mockResolvedValue([]);
    getAllProcessesMock.mockResolvedValue([]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRepoDir, { recursive: true, force: true });
  });

  function createGenerator(): WikiGenerator {
    return new WikiGenerator(tmpRepoDir, tmpStorageDir, '/dummy/lbug', {
      apiKey: 'test-key',
      baseUrl: 'https://test.local',
      model: 'test-model',
      maxTokens: 1000,
      temperature: 0,
      provider: 'openai',
    });
  }

  it('generateParentPage passes each child module real slug (.md file) in the prompt context', async () => {
    const generator = createGenerator();

    const child1Slug = 'pkg-a-launch';
    const child2Slug = 'pkg-a-composition-database';

    await fs.writeFile(
      path.join(tmpWikiDir, `${child1Slug}.md`),
      '# pkg_a — launch\n\nLaunch sub-module handles startup.\n### Architecture\nStartup details...',
      'utf-8',
    );
    await fs.writeFile(
      path.join(tmpWikiDir, `${child2Slug}.md`),
      '# pkg_a — composition/database\n\nDatabase sub-module handles pooling.\n### Architecture\nPool details...',
      'utf-8',
    );

    const parentNode: ModuleTreeNode = {
      name: 'pkg_a — Launch & Database',
      slug: 'pkg-a-launch-database',
      files: [],
      children: [
        {
          name: 'pkg_a — launch',
          slug: child1Slug,
          files: ['packages/a/launch.ts'],
        },
        {
          name: 'pkg_a — composition/database',
          slug: child2Slug,
          files: ['packages/a/db.ts'],
        },
      ],
    };

    await (generator as any).generateParentPage(parentNode);

    expect(callLLMMock).toHaveBeenCalledTimes(1);
    const capturedPrompt = callLLMMock.mock.calls[0][0] as string;

    // Both real file targets must appear in the prompt so the LLM does not guess slugs
    expect(capturedPrompt).toContain(`${child1Slug}.md`);
    expect(capturedPrompt).toContain(`${child2Slug}.md`);
  });

  it('generateParentPage passes child slug even when child doc is not yet generated', async () => {
    const generator = createGenerator();

    const childSlug = 'pkg-b-use-cases-1-4';
    const parentNode: ModuleTreeNode = {
      name: 'pkg_b — Use Cases',
      slug: 'pkg-b-use-cases',
      files: [],
      children: [
        {
          name: 'pkg_b — use_cases (1/4)',
          slug: childSlug,
          files: ['packages/b/uc1.ts'],
        },
      ],
    };

    await (generator as any).generateParentPage(parentNode);

    expect(callLLMMock).toHaveBeenCalledTimes(1);
    const capturedPrompt = callLLMMock.mock.calls[0][0] as string;

    expect(capturedPrompt).toContain(`${childSlug}.md`);
  });

  it('generateOverview passes each module real slug (.md file) in the prompt context', async () => {
    const generator = createGenerator();

    const mod1Slug = 'pkg-a-launch-database';
    const mod2Slug = 'pkg-c';

    await fs.writeFile(
      path.join(tmpWikiDir, `${mod1Slug}.md`),
      '# pkg_a — Launch & Database\n\nParent module documentation.\n### Architecture\nDetails...',
      'utf-8',
    );
    await fs.writeFile(
      path.join(tmpWikiDir, `${mod2Slug}.md`),
      '# pkg_c\n\nModule C documentation.\n### Architecture\nDetails...',
      'utf-8',
    );

    const moduleTree: ModuleTreeNode[] = [
      {
        name: 'pkg_a — Launch & Database',
        slug: mod1Slug,
        files: [],
        children: [
          {
            name: 'pkg_a — launch',
            slug: 'pkg-a-launch',
            files: ['packages/a/launch.ts'],
          },
        ],
      },
      {
        name: 'pkg_c',
        slug: mod2Slug,
        files: ['packages/c/index.ts'],
      },
    ];

    await (generator as any).generateOverview(moduleTree);

    expect(callLLMMock).toHaveBeenCalledTimes(1);
    const capturedPrompt = callLLMMock.mock.calls[0][0] as string;

    // Both real file targets must appear in the prompt so the LLM does not guess slugs
    expect(capturedPrompt).toContain(`${mod1Slug}.md`);
    expect(capturedPrompt).toContain(`${mod2Slug}.md`);
  });

  it('generateOverview passes module slug even when module doc is pending', async () => {
    const generator = createGenerator();

    const modSlug = 'pkg-c-pending';
    const moduleTree: ModuleTreeNode[] = [
      {
        name: 'pkg_c pending module',
        slug: modSlug,
        files: ['packages/c/pending.ts'],
      },
    ];

    await (generator as any).generateOverview(moduleTree);

    expect(callLLMMock).toHaveBeenCalledTimes(1);
    const capturedPrompt = callLLMMock.mock.calls[0][0] as string;

    expect(capturedPrompt).toContain(`${modSlug}.md`);
  });
});

describe('WikiGenerator saved-tree slug repair on resume', () => {
  let tmpRepoDir: string;
  let tmpStorageDir: string;
  let tmpWikiDir: string;

  beforeEach(async () => {
    tmpRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-resume-slugs-'));
    tmpStorageDir = path.join(tmpRepoDir, '.gitnexus');
    tmpWikiDir = path.join(tmpStorageDir, 'wiki');
    await fs.mkdir(tmpWikiDir, { recursive: true });

    callLLMMock.mockReset();
    callLLMMock.mockResolvedValue({
      content: '## Overview\n\nGenerated documentation content.',
    });
    getAllFilesMock.mockResolvedValue([]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRepoDir, { recursive: true, force: true });
  });

  function createGenerator(options: WikiOptions = {}): WikiGenerator {
    return new WikiGenerator(
      tmpRepoDir,
      tmpStorageDir,
      '/dummy/lbug',
      {
        apiKey: 'test-key',
        baseUrl: 'https://test.local',
        model: 'test-model',
        maxTokens: 1000,
        temperature: 0,
        provider: 'openai',
      },
      { concurrency: 1, ...options },
    );
  }

  it('re-allocates empty slugs on first_module_tree.json resume and renames the existing page', async () => {
    getAllFilesMock.mockResolvedValue(['auth.ts', 'billing.ts']);
    await fs.writeFile(
      path.join(tmpWikiDir, 'first_module_tree.json'),
      JSON.stringify([
        { name: '認証', slug: '', files: ['auth.ts'] },
        { name: '認証!', slug: '', files: ['billing.ts'] },
      ]),
    );
    // Pre-#4455 crash left the second module's page in .md.
    await fs.writeFile(path.join(tmpWikiDir, '.md'), '# 認証!\n\nExisting billing docs.', 'utf-8');

    const result = await createGenerator().run();

    expect(result).toEqual({ pagesGenerated: 2, mode: 'full', failedModules: [] });

    const repairedSnapshot: ModuleTreeNode[] = JSON.parse(
      await fs.readFile(path.join(tmpWikiDir, 'first_module_tree.json'), 'utf-8'),
    );
    expect(repairedSnapshot.map((n) => [n.name, n.slug])).toEqual([
      ['認証', '認証'],
      ['認証!', '認証-2'],
    ]);

    await expect(fs.access(path.join(tmpWikiDir, '.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(tmpWikiDir, '認証.md'), 'utf-8')).toContain('# 認証');
    expect(await fs.readFile(path.join(tmpWikiDir, '認証-2.md'), 'utf-8')).toBe(
      '# 認証!\n\nExisting billing docs.',
    );

    const requestedModules = callLLMMock.mock.calls.map(
      ([prompt]) =>
        String(prompt).match(/^Write documentation for the \*\*(.+?)\*\* module/)?.[1] ??
        'overview',
    );
    expect(requestedModules).toEqual(['認証', 'overview']);
  });

  it('re-allocates repeated slugs on resume and moves a page owned by the displaced module', async () => {
    getAllFilesMock.mockResolvedValue(['v1a.ts', 'v1b.ts']);
    await fs.writeFile(
      path.join(tmpWikiDir, 'first_module_tree.json'),
      JSON.stringify([
        { name: 'API (v1)', slug: 'api-v1', files: ['v1a.ts'] },
        { name: 'API [v1]', slug: 'api-v1', files: ['v1b.ts'] },
      ]),
    );
    await fs.writeFile(
      path.join(tmpWikiDir, 'api-v1.md'),
      '# API [v1]\n\nExisting second-module docs.',
      'utf-8',
    );

    const result = await createGenerator().run();

    expect(result).toEqual({ pagesGenerated: 2, mode: 'full', failedModules: [] });

    const savedTree: ModuleTreeNode[] = JSON.parse(
      await fs.readFile(path.join(tmpWikiDir, 'module_tree.json'), 'utf-8'),
    );
    expect(savedTree.map((n) => [n.name, n.slug])).toEqual([
      ['API (v1)', 'api-v1'],
      ['API [v1]', 'api-v1-2'],
    ]);

    expect(await fs.readFile(path.join(tmpWikiDir, 'api-v1.md'), 'utf-8')).toContain('# API (v1)');
    expect(await fs.readFile(path.join(tmpWikiDir, 'api-v1-2.md'), 'utf-8')).toBe(
      '# API [v1]\n\nExisting second-module docs.',
    );
  });

  it('repairs empty, reserved, case-colliding, and max-length repeated slugs in edited module_tree.json', async () => {
    const longSlug = 'a'.repeat(60);
    getAllFilesMock.mockResolvedValue(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts']);
    await fs.writeFile(
      path.join(tmpWikiDir, 'module_tree.json'),
      JSON.stringify([
        { name: '設定', slug: '', files: ['a.ts'] },
        { name: 'Module', slug: 'module', files: ['b.ts'] },
        { name: 'Overview', slug: 'overview', files: ['c.ts'] },
        { name: 'Api', slug: 'Api', files: ['d.ts'] },
        { name: 'API', slug: 'api', files: ['e.ts'] },
        { name: `${longSlug} one`, slug: longSlug, files: ['f.ts'] },
        { name: `${longSlug} two`, slug: longSlug, files: ['g.ts'] },
      ]),
    );
    await fs.writeFile(
      path.join(tmpWikiDir, 'overview.md'),
      '# repo — Wiki\n\nExisting project overview.',
      'utf-8',
    );

    const result = await createGenerator({ reviewOnly: true }).run();

    expect(result.moduleTree?.map((n) => [n.name, n.slug])).toEqual([
      ['設定', '設定'],
      ['Module', 'module'],
      ['Overview', 'overview-2'],
      ['Api', 'Api'],
      ['API', 'api-2'],
      [`${longSlug} one`, longSlug],
      [`${longSlug} two`, `${'a'.repeat(58)}-2`],
    ]);
    expect(await fs.readFile(path.join(tmpWikiDir, 'overview.md'), 'utf-8')).toBe(
      '# repo — Wiki\n\nExisting project overview.',
    );
  });

  it('avoids existing unrelated .md files on disk when re-allocating slugs', async () => {
    getAllFilesMock.mockResolvedValue(['auth.ts']);
    await fs.writeFile(
      path.join(tmpWikiDir, 'first_module_tree.json'),
      JSON.stringify([{ name: '認証', slug: '', files: ['auth.ts'] }]),
    );
    await fs.writeFile(path.join(tmpWikiDir, '認証.md'), '# Unrelated stale page', 'utf-8');

    const result = await createGenerator().run();

    expect(result).toEqual({ pagesGenerated: 2, mode: 'full', failedModules: [] });
    const savedTree: ModuleTreeNode[] = JSON.parse(
      await fs.readFile(path.join(tmpWikiDir, 'module_tree.json'), 'utf-8'),
    );
    expect(savedTree.map((n) => [n.name, n.slug])).toEqual([['認証', '認証-2']]);
    expect(await fs.readFile(path.join(tmpWikiDir, '認証.md'), 'utf-8')).toBe(
      '# Unrelated stale page',
    );
    expect(await fs.readFile(path.join(tmpWikiDir, '認証-2.md'), 'utf-8')).toContain('# 認証');
  });

  it('stops slug repair when existing pages cannot be listed', async () => {
    getAllFilesMock.mockResolvedValue(['auth.ts']);
    const tree = JSON.stringify([{ name: 'Auth', slug: '', files: ['auth.ts'] }]);
    const treePath = path.join(tmpWikiDir, 'module_tree.json');
    const pagePath = path.join(tmpWikiDir, 'auth.md');
    await fs.writeFile(treePath, tree);
    await fs.writeFile(pagePath, '# Unrelated notes');
    const denied = Object.assign(new Error('Cannot list wiki directory'), { code: 'EACCES' });
    vi.spyOn(fs, 'readdir').mockRejectedValue(denied);

    await expect(createGenerator({ reviewOnly: true }).run()).rejects.toBe(denied);
    expect(await fs.readFile(treePath, 'utf8')).toBe(tree);
    expect(await fs.readFile(pagePath, 'utf8')).toBe('# Unrelated notes');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'stops slug repair, moving nothing, when an existing page cannot be read',
    async () => {
      getAllFilesMock.mockResolvedValue(['a.ts', 'b.ts', 'c.ts', 'd.ts']);
      const tree = JSON.stringify([
        { name: 'Auth (1)', slug: 'auth', files: ['a.ts'] },
        { name: 'Auth [1]', slug: 'auth', files: ['b.ts'] },
        { name: 'Bill (1)', slug: 'bill', files: ['c.ts'] },
        { name: 'Bill [1]', slug: 'bill', files: ['d.ts'] },
      ]);
      const treePath = path.join(tmpWikiDir, 'module_tree.json');
      const unreadable = path.join(tmpWikiDir, 'auth.md');
      const movable = path.join(tmpWikiDir, 'bill.md');
      await fs.writeFile(treePath, tree);
      await fs.writeFile(unreadable, '# Auth [1]');
      await fs.writeFile(movable, '# Bill [1]');
      await fs.chmod(unreadable, 0o000);

      await expect(createGenerator({ reviewOnly: true }).run()).rejects.toMatchObject({
        code: 'EACCES',
      });
      expect(await fs.readFile(treePath, 'utf8')).toBe(tree);
      expect(await fs.readFile(movable, 'utf8')).toBe('# Bill [1]');
      expect(await fs.readdir(tmpWikiDir)).toHaveLength(3);
    },
  );

  it('does not reassign an unowned .md file to an empty-slug module', async () => {
    getAllFilesMock.mockResolvedValue(['auth.ts', 'billing.ts']);
    await fs.writeFile(
      path.join(tmpWikiDir, 'first_module_tree.json'),
      JSON.stringify([
        { name: '認証', slug: '', files: ['auth.ts'] },
        { name: '課金', slug: '', files: ['billing.ts'] },
      ]),
    );
    await fs.writeFile(path.join(tmpWikiDir, '.md'), '# Unrelated notes', 'utf-8');

    const result = await createGenerator().run();

    expect(result).toEqual({ pagesGenerated: 3, mode: 'full', failedModules: [] });
    expect(await fs.readFile(path.join(tmpWikiDir, '.md'), 'utf-8')).toBe('# Unrelated notes');
    expect(await fs.readFile(path.join(tmpWikiDir, '認証.md'), 'utf-8')).toContain('# 認証');
    expect(await fs.readFile(path.join(tmpWikiDir, '課金.md'), 'utf-8')).toContain('# 課金');
  });

  it('repairs empty and duplicate slugs on nested child nodes', async () => {
    getAllFilesMock.mockResolvedValue(['a.ts', 'b.ts', 'c.ts']);
    await fs.writeFile(
      path.join(tmpWikiDir, 'first_module_tree.json'),
      JSON.stringify([
        {
          name: 'Backend',
          slug: 'backend',
          files: [],
          children: [
            { name: '認証', slug: '', files: ['a.ts'] },
            { name: '課金', slug: '', files: ['b.ts'] },
            { name: 'Backend!', slug: 'backend', files: ['c.ts'] },
          ],
        },
      ]),
    );

    const result = await createGenerator({ reviewOnly: true }).run();
    const children = result.moduleTree?.[0].children ?? [];
    expect(children.map((c) => [c.name, c.slug])).toEqual([
      ['認証', '認証'],
      ['課金', '課金'],
      ['Backend!', 'backend-2'],
    ]);
  });

  it('preserves valid custom slugs in edited module_tree.json without rewriting them', async () => {
    getAllFilesMock.mockResolvedValue(['billing.ts']);
    const original = [{ name: 'Billing', slug: 'payments', files: ['billing.ts'] }];
    await fs.writeFile(path.join(tmpWikiDir, 'module_tree.json'), JSON.stringify(original));

    const result = await createGenerator({ reviewOnly: true }).run();

    expect(result.moduleTree).toEqual(original);
  });
});
