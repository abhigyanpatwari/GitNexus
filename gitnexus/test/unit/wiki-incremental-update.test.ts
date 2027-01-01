import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getAllFiles } from '../../src/core/wiki/graph-queries.js';
import {
  WikiGenerator,
  type ModuleTreeNode,
  type WikiOptions,
} from '../../src/core/wiki/generator.js';

vi.mock('../../src/core/wiki/graph-queries.js', () => ({
  initWikiDb: vi.fn().mockResolvedValue(undefined),
  closeWikiDb: vi.fn().mockResolvedValue(undefined),
  touchWikiDb: vi.fn(),
  pinWikiDb: vi.fn(() => vi.fn()),
  getFilesWithExports: vi.fn().mockResolvedValue([]),
  getAllFiles: vi.fn(),
  getIntraModuleCallEdges: vi.fn().mockResolvedValue([]),
  getInterModuleCallEdges: vi.fn().mockResolvedValue({ incoming: [], outgoing: [] }),
  getProcessesForFiles: vi.fn().mockResolvedValue([]),
  getAllProcesses: vi.fn().mockResolvedValue([]),
  getInterModuleEdgesForOverview: vi.fn().mockResolvedValue([]),
}));

/** One request the fake provider received: the page it was asked for and its prompt. */
interface PageRequest {
  page: string;
  prompt: string;
}

// dupe-ok: the same streamed answer as wiki-truncation-recovery.test.ts, which this PR leaves alone
function streamed(content: string, finishReason = 'stop'): Response {
  const chunk = { choices: [{ delta: { content }, finish_reason: finishReason }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('incremental wiki update of a module with sub-modules', () => {
  let repoPath: string;
  let wikiPath: string;
  let requests: PageRequest[];
  /** Part of every answer, so a page shows which run wrote it. */
  let revision: number;
  /** Pages whose next answer stops at the completion-token limit. */
  let cutOff: Set<string>;

  function git(...args: string[]): void {
    execFileSync('git', args, { cwd: repoPath });
  }

  async function commitChange(...files: string[]): Promise<void> {
    for (const file of files) {
      await fs.appendFile(path.join(repoPath, file), `export const edited${revision} = true;\n`);
    }
    git('add', ...files);
    git('-c', 'user.name=Wiki Test', '-c', 'user.email=wiki@example.test', 'commit', '-qm', 'edit');
  }

  function run(options: WikiOptions = {}) {
    return new WikiGenerator(
      repoPath,
      path.join(repoPath, '.gitnexus'),
      '/unused/lbug',
      {
        apiKey: 'test',
        baseUrl: 'https://wiki.example.test/v1',
        model: 'test-model',
        maxTokens: 4_096,
        temperature: 0,
        provider: 'custom',
      },
      { concurrency: 1, ...options },
    ).run();
  }

  const page = (slug: string) => fs.readFile(path.join(wikiPath, `${slug}.md`), 'utf8');

  beforeEach(async () => {
    repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-incremental-'));
    wikiPath = path.join(repoPath, '.gitnexus', 'wiki');
    await fs.mkdir(wikiPath, { recursive: true });
    for (const file of ['billing.ts', 'shipping.ts', 'notes.ts']) {
      await fs.writeFile(path.join(repoPath, file), `export const ${file.slice(0, -3)} = 1;\n`);
    }
    git('init', '-q');
    git('config', 'commit.gpgsign', 'false');
    git('add', 'billing.ts', 'shipping.ts', 'notes.ts');
    vi.mocked(getAllFiles).mockResolvedValue(['billing.ts', 'shipping.ts', 'notes.ts']);
    git('-c', 'user.name=Wiki Test', '-c', 'user.email=wiki@example.test', 'commit', '-qm', 'init');
    // A large module split into sub-modules, next to a module without any.
    await fs.writeFile(
      path.join(wikiPath, 'module_tree.json'),
      JSON.stringify([
        {
          name: 'Commerce',
          slug: 'commerce',
          files: [],
          children: [
            { name: 'Billing', slug: 'billing', files: ['billing.ts'] },
            { name: 'Shipping', slug: 'shipping', files: ['shipping.ts'] },
          ],
        },
        { name: 'Notes', slug: 'notes', files: ['notes.ts'] },
      ]),
    );

    requests = [];
    revision = 1;
    cutOff = new Set();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const { messages } = JSON.parse(String(init.body));
        const prompt: string = messages.at(-1).content;
        const page = prompt.match(/^Write documentation for the \*\*(.+?)\*\* module/)?.[1];
        requests.push({ page: page ?? 'overview', prompt });
        if (page && cutOff.has(page)) return streamed('cut off', 'length');
        return streamed(`${page ?? 'Overview'} page, revision ${revision}.`);
      }),
    );

    expect((await run()).mode).toBe('full');
    expect(requests.map((r) => r.page)).toEqual([
      'Billing',
      'Shipping',
      'Notes',
      'Commerce',
      'overview',
    ]);
    requests = [];
    revision = 2;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(repoPath, { recursive: true, force: true });
  });

  it('rejects a relative custom Git path', () => {
    vi.stubEnv('GITNEXUS_WIKI_GIT_PATH', 'git');
    expect(() => run()).toThrow(/GITNEXUS_WIKI_GIT_PATH must be the absolute path/);
  });

  it('does not report an up-to-date wiki when neither revision is known', async () => {
    await fs.rename(path.join(repoPath, '.git'), path.join(repoPath, 'saved-git'));
    const metaPath = path.join(wikiPath, 'meta.json');
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    await fs.writeFile(metaPath, JSON.stringify({ ...meta, fromCommit: '' }));
    expect((await run()).mode).toBe('full');
  });

  it('restores a missing module page without a new commit', async () => {
    await fs.unlink(path.join(wikiPath, 'billing.md'));

    expect(await run()).toEqual({ pagesGenerated: 3, mode: 'incremental', failedModules: [] });
    expect(requests.map((request) => request.page)).toEqual(['Billing', 'Commerce', 'overview']);
    expect(requests[1].prompt).toContain('Billing page, revision 2.');
    expect(await page('billing')).toContain('Billing page, revision 2.');
    expect(await page('shipping')).toContain('Shipping page, revision 1.');
    expect(await page('notes')).toContain('Notes page, revision 1.');

    requests = [];
    expect((await run()).mode).toBe('up-to-date');
    expect(requests).toEqual([]);
  });

  it('restores a missing overview without rewriting module pages', async () => {
    await fs.unlink(path.join(wikiPath, 'overview.md'));

    expect(await run()).toEqual({ pagesGenerated: 1, mode: 'incremental', failedModules: [] });
    expect(requests.map((request) => request.page)).toEqual(['overview']);
    expect(await page('overview')).toContain('Overview page, revision 2.');
    expect(await page('billing')).toContain('Billing page, revision 1.');
  });

  it('restores missing pages alongside ordinary changes', async () => {
    await fs.unlink(path.join(wikiPath, 'shipping.md'));
    await commitChange('notes.ts');

    expect(await run()).toEqual({ pagesGenerated: 4, mode: 'incremental', failedModules: [] });
    expect(requests.map((request) => request.page)).toEqual([
      'Shipping',
      'Notes',
      'Commerce',
      'overview',
    ]);
    expect(await page('billing')).toContain('Billing page, revision 1.');
  });

  it('regenerates the sub-module page of a changed file before its parent page', async () => {
    await commitChange('billing.ts');
    // Git discovery during wiki generation must be independent of the checkout and PATH.
    vi.stubEnv('PATH', repoPath);

    expect(await run()).toEqual({ pagesGenerated: 3, mode: 'incremental', failedModules: [] });

    expect(requests.map((r) => r.page)).toEqual(['Billing', 'Commerce', 'overview']);
    expect(requests[0].prompt).toContain('export const edited2 = true;');
    expect(await page('billing')).toContain('Billing page, revision 2.');
    // The parent page is written from the new sub-module page.
    expect(requests[1].prompt).toContain('Billing page, revision 2.');
    expect(await page('commerce')).toContain('Commerce page, revision 2.');
    expect(await page('shipping')).toContain('Shipping page, revision 1.');
    expect(await page('notes')).toContain('Notes page, revision 1.');
    // A file listed under two modules is a known file, not a new one.
    const meta = JSON.parse(await fs.readFile(path.join(wikiPath, 'meta.json'), 'utf8'));
    expect(Object.keys(meta.moduleFiles)).toEqual(['Commerce', 'Billing', 'Shipping', 'Notes']);
  });

  it('regenerates the parent page once when files of two sub-modules change', async () => {
    await commitChange('billing.ts', 'shipping.ts');

    expect(await run()).toEqual({ pagesGenerated: 4, mode: 'incremental', failedModules: [] });

    expect(requests.map((r) => r.page)).toEqual(['Billing', 'Shipping', 'Commerce', 'overview']);
    expect(requests[2].prompt).toContain('Billing page, revision 2.');
    expect(requests[2].prompt).toContain('Shipping page, revision 2.');
    expect(await page('notes')).toContain('Notes page, revision 1.');
  });

  it('leaves the module tree alone when the changed file is in a module without sub-modules', async () => {
    await commitChange('notes.ts');

    expect(await run()).toEqual({ pagesGenerated: 2, mode: 'incremental', failedModules: [] });

    expect(requests.map((r) => r.page)).toEqual(['Notes', 'overview']);
    expect(await page('billing')).toContain('Billing page, revision 1.');
    expect(await page('commerce')).toContain('Commerce page, revision 1.');
  });

  it('tracks only paths relative to the indexed subdirectory', async () => {
    const root = repoPath;
    const api = path.join(root, 'api');
    const wiki = path.join(api, '.gitnexus', 'wiki');
    await fs.mkdir(wiki, { recursive: true });
    await commitChange('api/notes.ts');
    await fs.writeFile(
      path.join(wiki, 'module_tree.json'),
      JSON.stringify([{ name: 'Notes', slug: 'notes', files: ['notes.ts'] }]),
    );
    try {
      repoPath = api;
      vi.mocked(getAllFiles).mockResolvedValue(['notes.ts']);
      await run();
      requests = [];

      await commitChange('../notes.ts');
      expect((await run()).pagesGenerated).toBe(0);
      expect(requests).toEqual([]);

      git('mv', 'notes.ts', 'memos.ts');
      git('-c', 'user.name=Wiki Test', '-c', 'user.email=wiki@example.test', 'commit', '-qm', 'mv');
      vi.mocked(getAllFiles).mockResolvedValue(['memos.ts']);
      await run();
      expect(requests.map((r) => r.page)).toEqual(['Other', 'overview']);
      expect(requests[0].prompt).toContain('--- memos.ts ---');
      expect(await fs.readdir(wiki)).not.toContain('notes.md');
    } finally {
      repoPath = root;
    }
  });

  describe('files that are gone', () => {
    async function commitAll(...indexed: string[]): Promise<void> {
      git('-c', 'user.name=Wiki Test', '-c', 'user.email=wiki@example.test', 'commit', '-qm', 'x');
      vi.mocked(getAllFiles).mockResolvedValue(indexed);
    }
    const json = async (file: string) =>
      JSON.parse(await fs.readFile(path.join(wikiPath, file), 'utf8'));
    const moduleFiles = async () => (await json('meta.json')).moduleFiles;
    const pages = async () => (await fs.readdir(wikiPath)).filter((f) => f.endsWith('.md')).sort();
    const pagesAsked = () => requests.map((request) => request.page);

    afterEach(async () => {
      // The viewer and the next run read the same tree.
      expect(await json('module_tree.json')).toEqual((await json('meta.json')).moduleTree);
      expect(requests.filter(({ prompt }) => prompt.includes('not readable'))).toEqual([]);
      requests = [];
      expect((await run()).mode).toBe('up-to-date');
    });

    it('removes the page of a module whose only file was deleted', async () => {
      git('rm', '-q', 'notes.ts');
      await commitAll('billing.ts', 'shipping.ts');

      expect(await run()).toEqual({ pagesGenerated: 1, mode: 'incremental', failedModules: [] });

      expect(pagesAsked()).toEqual(['overview']);
      expect(await pages()).toEqual(['billing.md', 'commerce.md', 'overview.md', 'shipping.md']);
      expect(Object.keys(await moduleFiles())).toEqual(['Commerce', 'Billing', 'Shipping']);
    });

    it('moves a renamed file out of the page that listed its old path', async () => {
      git('mv', 'notes.ts', 'memos.ts');
      await commitAll('billing.ts', 'shipping.ts', 'memos.ts');

      await run();

      expect(pagesAsked()).toEqual(['Other', 'overview']);
      expect(await pages()).not.toContain('notes.md');
      expect(await moduleFiles()).toMatchObject({ Other: ['memos.ts'] });
      expect(await moduleFiles()).not.toHaveProperty('Notes');
    });

    it('does not advance the saved commit if Git cannot classify a rename', async () => {
      const previous = await json('meta.json');
      git('mv', 'notes.ts', 'memos.ts');
      await commitAll('billing.ts', 'shipping.ts', 'memos.ts');

      // An unreadable order file fails git diff but leaves revision lookup intact.
      git('config', 'diff.orderFile', 'missing-order-file');
      try {
        await expect(run()).rejects.toThrow();
      } finally {
        git('config', '--unset', 'diff.orderFile');
      }
      expect(await json('meta.json')).toEqual(previous);
      expect(requests).toEqual([]);

      await run();
      expect(await moduleFiles()).toMatchObject({ Other: ['memos.ts'] });
      expect(await pages()).not.toContain('notes.md');
    });

    it('takes back a new catch-all page when the old page cannot be removed', async () => {
      git('mv', 'notes.ts', 'memos.ts');
      await commitAll('billing.ts', 'shipping.ts', 'memos.ts');
      const rm = fs.rm.bind(fs);
      const spy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (target === path.join(wikiPath, 'notes.md')) throw new Error('cannot remove notes');
        return rm(target, options);
      });
      try {
        await expect(run()).rejects.toThrow('cannot remove notes');
      } finally {
        spy.mockRestore();
      }
      expect(await pages()).not.toContain('other.md');

      await run();
      expect(await pages()).toEqual([
        'billing.md',
        'commerce.md',
        'other.md',
        'overview.md',
        'shipping.md',
      ]);
      expect(await moduleFiles()).toMatchObject({ Other: ['memos.ts'] });
    });

    it('drops a moved path when many additions reuse a reviewed tree', async () => {
      const [commerce, notes] = await json('module_tree.json');
      commerce.name = 'Shop';
      await fs.writeFile(
        path.join(wikiPath, 'module_tree.json'),
        JSON.stringify([commerce, notes]),
      );
      git('mv', 'notes.ts', 'memos.ts');
      const added = Array.from({ length: 5 }, (_, i) => `extra${i}.ts`);
      await commitChange(...added);
      vi.mocked(getAllFiles).mockResolvedValue(['billing.ts', 'shipping.ts', 'memos.ts', ...added]);

      await run();

      expect(pagesAsked()).toEqual(['Shop', 'overview']);
      expect(await json('module_tree.json')).toEqual([commerce]);
      expect(await moduleFiles()).not.toHaveProperty('Notes');
      expect(await pages()).not.toContain('notes.md');
    });

    it('rewrites a parent page without its deleted sub-module, then removes the parent', async () => {
      git('rm', '-q', 'billing.ts');
      await commitAll('shipping.ts', 'notes.ts');
      await run();

      expect(pagesAsked()).toEqual(['Commerce', 'overview']);
      expect(requests[0].prompt).not.toContain('Billing');
      expect(await pages()).toEqual(['commerce.md', 'notes.md', 'overview.md', 'shipping.md']);

      git('rm', '-q', 'shipping.ts');
      await commitAll('notes.ts');
      await run();

      expect(await pages()).toEqual(['notes.md', 'overview.md']);
      expect(await moduleFiles()).toEqual({ Notes: ['notes.ts'] });
    });

    it('keeps the catch-all page when its only file is replaced', async () => {
      git('mv', 'notes.ts', 'memos.ts');
      await commitAll('billing.ts', 'shipping.ts', 'memos.ts');
      await run();
      requests = [];
      git('mv', 'memos.ts', 'letters.ts');
      await commitAll('billing.ts', 'shipping.ts', 'letters.ts');

      await run();

      expect(pagesAsked()).toEqual(['Other', 'overview']);
      expect(requests[0].prompt).not.toContain('memos.ts');
      expect(await pages()).toContain('other.md');
      expect(await moduleFiles()).toMatchObject({ Other: ['letters.ts'] });
    });
  });

  it('takes a deleted file out of a tree that waits to be applied', async () => {
    const treePath = path.join(wikiPath, 'module_tree.json');
    const tree: ModuleTreeNode[] = JSON.parse(await fs.readFile(treePath, 'utf8'));
    tree[0].name = 'Shop';
    tree[1].files.push('billing.ts');
    await fs.writeFile(treePath, JSON.stringify(tree));
    git('rm', '-q', 'notes.ts');
    git('-c', 'user.name=Wiki Test', '-c', 'user.email=wiki@example.test', 'commit', '-qm', 'x');
    vi.mocked(getAllFiles).mockResolvedValue(['billing.ts', 'shipping.ts']);

    await run();

    tree[1].files = ['billing.ts'];
    expect(JSON.parse(await fs.readFile(treePath, 'utf8'))).toEqual(tree);
  });

  /** Runs an update whose Billing answer is cut off, so Commerce is held back. */
  async function failBilling(): Promise<void> {
    await commitChange('billing.ts');
    cutOff.add('Billing');
    expect(await run()).toEqual({
      pagesGenerated: 0,
      mode: 'incremental',
      failedModules: ['Billing', 'Commerce'],
    });
    expect(requests.map((r) => r.page)).toEqual(['Billing']);
    requests = [];
    revision = 3;
    cutOff.clear();
  }

  const pageOrNothing = (slug: string) => page(slug).catch(() => '');

  it('holds the parent page back until a failed sub-module page is retried', async () => {
    await commitChange('billing.ts');
    cutOff.add('Billing');

    expect(await run()).toEqual({
      pagesGenerated: 0,
      mode: 'incremental',
      failedModules: ['Billing', 'Commerce'],
    });
    expect(requests.map((r) => r.page)).toEqual(['Billing']);
    // The held-back parent keeps its last page; only the failed page is gone.
    expect(await pageOrNothing('billing')).toBe('');
    expect(await page('commerce')).toContain('Commerce page, revision 1.');
    expect(await page('shipping')).toContain('Shipping page, revision 1.');
    expect(await page('notes')).toContain('Notes page, revision 1.');

    requests = [];
    revision = 3;
    cutOff.clear();
    expect(await run()).toEqual({ pagesGenerated: 3, mode: 'incremental', failedModules: [] });

    expect(requests.map((r) => r.page)).toEqual(['Billing', 'Commerce', 'overview']);
    expect(requests[1].prompt).toContain('Billing page, revision 3.');
    expect(await page('billing')).toContain('Billing page, revision 3.');
    expect(await page('commerce')).toContain('Commerce page, revision 3.');
  });

  it('removes a parent page whose own answer is cut off, and retries it', async () => {
    await commitChange('billing.ts');
    cutOff.add('Commerce');

    // Billing and the overview.
    expect(await run()).toEqual({
      pagesGenerated: 2,
      mode: 'incremental',
      failedModules: ['Commerce'],
    });
    expect(await page('billing')).toContain('Billing page, revision 2.');
    expect(await pageOrNothing('commerce')).toBe('');

    requests = [];
    revision = 3;
    cutOff.clear();
    expect(await run()).toMatchObject({ failedModules: [] });
    expect(requests.map((r) => r.page)).toEqual(['Commerce', 'overview']);
    expect(await page('commerce')).toContain('Commerce page, revision 3.');
  });

  it('retries a held-back parent when the branch has diverged since the failed run', async () => {
    await failBilling();
    // Leave the commit the failed run documented: its history is no longer ours.
    git('reset', '-q', '--hard', 'HEAD~1');
    await commitChange('notes.ts');

    expect(await run()).toMatchObject({ mode: 'incremental', failedModules: [] });

    expect(requests.map((r) => r.page)).toEqual(['Billing', 'Commerce', 'overview']);
    expect(await page('billing')).toContain('Billing page, revision 3.');
    expect(await page('commerce')).toContain('Commerce page, revision 3.');
  });

  it('leaves no page of a held-back parent behind when many new files arrive', async () => {
    await failBilling();
    const added = Array.from({ length: 6 }, (_, i) => `extra${i}.ts`);
    for (const file of added) {
      await fs.writeFile(path.join(repoPath, file), `export const ${file.slice(0, -3)} = 1;\n`);
    }
    // The graph indexes the new files, as it does once analyze has run.
    vi.mocked(getAllFiles).mockResolvedValue(['billing.ts', 'shipping.ts', 'notes.ts', ...added]);
    git('add', ...added);
    git('-c', 'user.name=Wiki Test', '-c', 'user.email=wiki@example.test', 'commit', '-qm', 'add');

    expect(await run()).toMatchObject({ mode: 'incremental', failedModules: [] });

    // The full generation this falls back to keeps existing pages: the page
    // from before the failure must be written again, not kept.
    expect(await pageOrNothing('commerce')).not.toContain('revision 1.');
  });

  /** Generates the wiki again from module_tree.json as `edit` changes it, as --review allows. */
  async function regenerateWith(edit: (tree: ModuleTreeNode[]) => void): Promise<void> {
    const treePath = path.join(wikiPath, 'module_tree.json');
    const tree = JSON.parse(await fs.readFile(treePath, 'utf8'));
    edit(tree);
    await fs.writeFile(treePath, JSON.stringify(tree));
    expect(await run({ force: true })).toMatchObject({ mode: 'full', failedModules: [] });
    requests = [];
    revision = 3;
  }

  it('regenerates the pages of modules whose page names do not come from their names', async () => {
    await regenerateWith((tree) => {
      tree[0] = {
        name: 'Commerce',
        slug: 'shop',
        files: [],
        children: [
          { name: 'Billing', slug: 'payments', files: ['billing.ts'] },
          { name: 'Shipping', slug: 'shipping', files: ['shipping.ts'] },
        ],
      };
    });
    await commitChange('billing.ts');

    expect(await run()).toEqual({ pagesGenerated: 3, mode: 'incremental', failedModules: [] });

    expect(requests.map((r) => r.page)).toEqual(['Billing', 'Commerce', 'overview']);
    expect(await page('payments')).toContain('Billing page, revision 3.');
    expect(await page('shop')).toContain('Commerce page, revision 3.');
  });

  it("finds a module by its name before the page another module's name gives", async () => {
    // Shipping renamed Notes, and Notes renamed Journal: both keep their pages.
    await regenerateWith((tree) => {
      tree[0].children = [
        { name: 'Billing', slug: 'billing', files: ['billing.ts'] },
        { name: 'Notes', slug: 'shipping', files: ['shipping.ts'] },
      ];
      tree[1] = { name: 'Journal', slug: 'notes', files: ['notes.ts'] };
    });
    await commitChange('shipping.ts');

    await run();

    expect(requests.map((r) => r.page)).toEqual(['Notes', 'Commerce', 'overview']);
    expect(await page('shipping')).toContain('Notes page, revision 3.');
  });

  it('retries a held-back parent whose page name does not come from its module name', async () => {
    await regenerateWith((tree) => {
      tree[0].slug = 'shop';
    });
    await failBilling();
    expect(await page('shop')).toContain('Commerce page, revision 2.');
    git('reset', '-q', '--hard', 'HEAD~1');
    await commitChange('notes.ts');

    expect(await run()).toMatchObject({ mode: 'incremental', failedModules: [] });

    expect(requests.map((r) => r.page)).toEqual(['Billing', 'Commerce', 'overview']);
    expect(await page('shop')).toContain('Commerce page, revision 3.');
  });

  it('resolves an existing file recorded under its module’s old name', async () => {
    await regenerateWith((tree) => {
      tree[1] = { name: 'Misc', slug: 'other', files: ['notes.ts'] };
    });
    const metaPath = path.join(wikiPath, 'meta.json');
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    meta.moduleFiles.Other = meta.moduleFiles.Misc;
    delete meta.moduleFiles.Misc;
    await fs.writeFile(metaPath, JSON.stringify(meta));
    await commitChange('notes.ts');

    expect(await run()).toEqual({ pagesGenerated: 2, mode: 'incremental', failedModules: [] });
    expect(requests.map((r) => r.page)).toEqual(['Misc', 'overview']);
    expect(requests[0].prompt).toContain('--- notes.ts ---');
  });
});
