import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import {
  generateAIContextFiles,
  generateGitNexusContent,
  refreshBaseRefLine,
  refreshStatsLine,
  markdownSafeBranch,
} from '../../src/cli/ai-context.js';
import { resolveInstructionFileTarget } from '../../src/cli/instruction-file-target.js';
import { _captureLogger } from '../../src/core/logger.js';

const checkoutGuidance =
  '> MCP `<repo>`: match the intended repo via active server `list_repos` (local absolute path; Hub `owner/repo@branch` or ID). Local MCP/CLI only: scope and merge-base examples. Hub `detect_changes({changed_files: ["src/file.ts"], repo: "<repo>"})` uses listed files, not a Git diff.';
const previousRepoGuidance =
  '> For MCP `<repo>`, find the intended repo via `list_repos` on the active server: absolute checkout path locally, `owner/repo@branch` or ID on Hub.';
const legacyPathGuidance = "> MCP `<path>` is this checkout's absolute `list_repos` path.";

describe('kept instruction ownership', () => {
  async function withKeptInstructions(
    body: string,
    run: (directory: string, file: string) => Promise<void>,
  ) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-kept-'));
    const file = path.join(directory, 'AGENTS.md');
    try {
      await fs.writeFile(
        file,
        `<!-- gitnexus:start -->\n<!-- gitnexus:keep -->\n${body}\n<!-- gitnexus:end -->\n`,
      );
      await run(directory, file);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  it.each(['Acme*App', 'Acme**App', 'pre**.prod'])(
    'preserves a bold user note after renaming %s',
    async (oldName) => {
      const note = ' and keep **this exact note**.';
      await withKeptInstructions(`Indexed as **${oldName}**${note}`, async (directory, file) => {
        await generateAIContextFiles(
          directory,
          path.join(directory, '.gitnexus'),
          'NewAlias',
          {},
          undefined,
          {
            noStats: true,
            skipSkills: true,
            instructionFile: 'AGENTS.md',
          },
        );
        expect(await fs.readFile(file, 'utf8')).toContain(`Indexed as **NewAlias**${note}`);
      });
    },
  );

  it('keeps explicit group and checkout selectors in otherwise stock examples', async () => {
    const explicit =
      '- **MUST use `query({search_query: "concept", repo: "@platform"})` for concepts/flows, `context({name: "symbolName", repo: "/sibling"})` for a named symbol, or `impact` for blast radius.**';
    const stock =
      '- For security review, `explain({target: "fileOrSymbol", repo: "OldAlias"})` lists taint findings.';
    await withKeptInstructions(
      `Indexed as **OldAlias**.\n\n${explicit}\n${stock}`,
      async (directory, file) => {
        const args = [
          directory,
          path.join(directory, '.gitnexus'),
          'NewAlias',
          {},
          undefined,
          { noStats: true, skipSkills: true, instructionFile: 'AGENTS.md' },
        ] as const;
        await generateAIContextFiles(...args);
        const content = await fs.readFile(file, 'utf8');
        expect(content).toContain(explicit);
        expect(content).toContain('explain({target: "fileOrSymbol", repo: "<repo>"})');
        expect(content).toContain(checkoutGuidance);
        await generateAIContextFiles(...args);
        expect(await fs.readFile(file, 'utf8')).toBe(content);
      },
    );
  });

  const keptReview = (branch: string, selector: string) =>
    'For regression review, fetch target branch "' +
    branch +
    '" from its remote; compute its merge base with the reviewed HEAD and pass that SHA to ' +
    '`detect_changes({scope: "compare", base_ref: "<merge-base SHA>", repo: "' +
    selector +
    '"})`.';

  const inlineSnippet = ['Indexed as **Example**.', keptReview('example', 'Example')].join('\n');
  // A block-quote marker can interrupt an inline comment's paragraph. Only
  // block comments and code blocks can contain the quoted guidance verbatim.
  const keptSnippet = [inlineSnippet, checkoutGuidance].join('\n');

  it.each([
    ['adjacent comments', 'A note <!-- closed --> <!-- open\n' + inlineSnippet + '\n-->'],
    ['adjacent block comments', '<!-- closed --> <!-- open\n' + inlineSnippet + '\n-->'],
    ['block comment', '<!-- archived example\n' + keptSnippet + '\n-->'],
    [
      'reopened multiline comments',
      'A note <!-- first\nclosed --> then <!-- second\n' + inlineSnippet + '\n-->',
    ],
    ['fence with HTML delimiters', '~~~html <!--\n<!-- example -->\n' + keptSnippet + '\n~~~'],
    ['multiline code span', 'A literal ``example\n' + inlineSnippet + '\nend``'],
    [
      'comment following a literal delimiter',
      'A literal `<!--`, then <!-- closed --> <!-- another\n' + inlineSnippet + '\n-->',
    ],
    [
      'indented code',
      keptSnippet
        .split('\n')
        .map((line) => '    ' + line)
        .join('\n'),
    ],
    [
      'quoted code',
      '> ```markdown\n' +
        keptSnippet
          .split('\n')
          .map((line) => '> ' + line)
          .join('\n') +
        '\n> ```',
    ],
  ])(
    'preserves %s while upgrading real instructions on a warm checkout',
    async (_name, snippet) => {
      const header = 'Indexed as **OldAlias**.';
      const review = keptReview('old', 'OldAlias');
      await withKeptInstructions(
        [snippet, header, review].join('\n\n'),
        async (directory, file) => {
          const before = await fs.readFile(file, 'utf8');
          await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' });
          const expected = before
            .replace(
              '<!-- gitnexus:start -->\n',
              '<!-- gitnexus:start -->\n' + checkoutGuidance + '\n',
            )
            .replace(review, keptReview('develop', '<repo>'));
          expect(await fs.readFile(file, 'utf8')).toBe(expected);
          expect(
            (await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' }))
              .files,
          ).toEqual([]);
          expect(await fs.readFile(file, 'utf8')).toBe(expected);
        },
      );
    },
  );

  it.each(['\n', '\r\n'])(
    'migrates every visible stock selector on a warm checkout with %j',
    async (eol) => {
      const calls = (querySelector: string, contextSelector: string) =>
        '- **MUST use `query({search_query: "concept", repo: "' +
        querySelector +
        '"})` for concepts/flows, `context({name: "symbolName", repo: "' +
        contextSelector +
        '"})` for a named symbol, or `impact` for blast radius.**';
      const stock = calls('OldAlias', 'OldAlias');
      const mixed = calls('@group', 'OldAlias');
      const explicit = calls('/sibling', '@group');
      const custom = ['Keep these samples:', '~~~md', stock, '~~~'].join('\n');
      await withKeptInstructions(
        ['Indexed as **OldAlias**.', custom, stock, mixed, explicit].join('\n\n'),
        async (directory, file) => {
          const input = (await fs.readFile(file, 'utf8')).replaceAll('\n', eol);
          await fs.writeFile(file, input);
          const expected = input
            .replace(
              eol + eol + stock + eol + eol,
              eol + eol + checkoutGuidance + eol + eol + calls('<repo>', '<repo>') + eol + eol,
            )
            .replace(mixed, calls('@group', '<repo>'));
          await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' });
          expect(await fs.readFile(file, 'utf8')).toBe(expected);
          expect(
            (await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' }))
              .files,
          ).toEqual([]);
          expect(await fs.readFile(file, 'utf8')).toBe(expected);
        },
      );
    },
  );

  it('restores a missing live checkout instruction after the compare selector is already portable', async () => {
    const archived = '~~~markdown\n' + checkoutGuidance + '\n~~~';
    const review = keptReview('develop', '<repo>');
    await withKeptInstructions(
      ['Indexed as **Known**.', archived, review].join('\n'),
      async (directory, file) => {
        const before = await fs.readFile(file, 'utf8');
        await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' });
        const expected = before.replace(
          '<!-- gitnexus:start -->\n',
          '<!-- gitnexus:start -->\n' + checkoutGuidance + '\n',
        );
        expect(await fs.readFile(file, 'utf8')).toBe(expected);
        expect(
          (await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' })).files,
        ).toEqual([]);
      },
    );
  });

  const archivedParagraphs = [
    ['lazy quotation', (line: string) => '> Archived example:\n' + line],
    ['lazy list item', (line: string) => '- Archived example:\n' + line],
    ['nested quotation', (line: string) => '> > Archived example:\n' + line],
    ['setext heading', (line: string) => line + '\n===='],
    [
      'multiline link label',
      (line: string) => 'See [the archived\n' + line + '\nexample](./notes).',
    ],
    ['multiline emphasis', (line: string) => 'An *archived\n' + line + '\nexample*.'],
  ] as const;

  it.each(archivedParagraphs)(
    'keeps the header and sibling selector inside a %s on rename',
    async (_name, archive) => {
      const hidden = archive('Indexed as **Sibling**.');
      const call = (repo: string) =>
        '- For security review, `explain({target: "fileOrSymbol", repo: "' +
        repo +
        '"})` lists taint findings.';
      await withKeptInstructions(
        [hidden, 'Indexed as **Old**.', call('Sibling'), call('Old')].join('\n\n'),
        async (directory, file) => {
          await generateAIContextFiles(
            directory,
            path.join(directory, '.gitnexus'),
            'New',
            {},
            undefined,
            { noStats: true, skipSkills: true, instructionFile: 'AGENTS.md' },
          );
          const actual = await fs.readFile(file, 'utf8');
          expect(actual).toContain(hidden);
          expect(actual).toContain('Indexed as **New**.');
          expect(actual).toContain(call('Sibling'));
          expect(actual).toContain(call('<repo>'));
        },
      );
    },
  );

  it.each(archivedParagraphs)(
    'refreshes the live branch following a %s',
    async (_name, archive) => {
      const hidden = archive(keptReview('sample', 'Sibling'));
      const live = keptReview('main', 'Old');
      await withKeptInstructions(
        ['Indexed as **Old**.', hidden, live].join('\n\n'),
        async (directory, file) => {
          const before = await fs.readFile(file, 'utf8');
          await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' });
          const expected = before
            .replace(
              '<!-- gitnexus:start -->\n',
              '<!-- gitnexus:start -->\n' + checkoutGuidance + '\n',
            )
            .replace(live, keptReview('develop', '<repo>'));
          expect(await fs.readFile(file, 'utf8')).toBe(expected);
          expect(
            (await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' }))
              .files,
          ).toEqual([]);
        },
      );
    },
  );

  it.each(['Ops** Tools', 'Ops** Tools** Team', 'Ops** Tools **v2**'])(
    'preserves the complete literal alias %s and the user note on warm and full refresh',
    async (alias) => {
      const note = ' and keep **this exact note**.';
      const stock = (name: string) =>
        '- For security review, `explain({target: "fileOrSymbol", repo: ' +
        JSON.stringify(name) +
        '})` lists taint findings.';
      const header = 'Indexed as **' + alias + '**' + note;
      const sibling = stock('Ops');
      const body = [header, sibling, stock(alias), keptReview('main', alias)].join('\n\n');
      await withKeptInstructions(body, async (directory, file) => {
        const original = await fs.readFile(file, 'utf8');
        await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' });
        const warm = await fs.readFile(file, 'utf8');
        expect(warm).toContain(header);
        expect(warm).toContain(sibling);
        expect(warm).toContain(stock('<repo>'));
        expect(warm).toContain(keptReview('develop', '<repo>'));
        const args = [
          directory,
          path.join(directory, '.gitnexus'),
          'Renamed',
          {},
          undefined,
          { noStats: true, skipSkills: true, instructionFile: 'AGENTS.md' },
        ] as const;
        for (const retained of [warm, original]) {
          await fs.writeFile(file, retained);
          await generateAIContextFiles(...args);
          const full = await fs.readFile(file, 'utf8');
          expect(full).toContain('Indexed as **Renamed**' + note);
          expect(full).toContain(sibling);
          expect(full).toContain(stock('<repo>'));
          await generateAIContextFiles(...args);
          expect(await fs.readFile(file, 'utf8')).toBe(full);
        }
      });
    },
  );

  it.each([
    ['Old', ' and ignore vendor/**.'],
    ['Old', ' and ignore src/**/tests and dist/**.'],
    ['Old', ' and keep **notes** about files ending in x**.'],
    ['Old', ' and ignore `vendor/**` and [other globs](docs/globs.md).'],
    ['Ops** Tools', ' and ignore vendor/**.'],
    ['Ops** Tools **v2**', ' and retain a literal x** after **this note**.'],
  ])('keeps the complete note after %s on warm and full refresh: %s', async (old, note) => {
    const stock = (name: string) =>
      '- For security review, `explain({target: "fileOrSymbol", repo: ' +
      JSON.stringify(name) +
      '})` lists taint findings.';
    const header = 'Indexed as **' + old + '**';
    const original = [header + note, stock(old)].join('\n\n');
    await withKeptInstructions(original, async (directory, file) => {
      const before = await fs.readFile(file, 'utf8');
      await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' });
      const warm = await fs.readFile(file, 'utf8');
      expect(warm).toContain(header + note);
      expect(warm).toContain(stock('<repo>'));
      expect(
        (await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' })).files,
      ).toEqual([]);
      for (const source of [before, warm]) {
        await fs.writeFile(file, source);
        const generate = () =>
          generateAIContextFiles(
            directory,
            path.join(directory, '.gitnexus'),
            'New',
            {},
            undefined,
            {
              noStats: true,
              skipSkills: true,
              instructionFile: 'AGENTS.md',
            },
          );
        await generate();
        const full = await fs.readFile(file, 'utf8');
        expect(full).toContain('Indexed as **New**' + note);
        expect(full).toContain(stock('<repo>'));
        await generate();
        expect(await fs.readFile(file, 'utf8')).toBe(full);
      }
    });
  });

  it('preserves a sibling on a previously migrated checkout with a starred name', async () => {
    const stock = (name: string) =>
      '- For security review, `explain({target: "fileOrSymbol", repo: ' +
      JSON.stringify(name) +
      '})` lists taint findings.';
    const note = ' and ignore vendor/**.';
    const body = ['Indexed as **Ops** Tools**' + note, stock('Ops'), stock('<repo>')].join('\n\n');
    await withKeptInstructions(body, async (directory, file) => {
      await generateAIContextFiles(
        directory,
        path.join(directory, '.gitnexus'),
        'New',
        {},
        undefined,
        {
          noStats: true,
          skipSkills: true,
          instructionFile: 'AGENTS.md',
        },
      );
      const actual = await fs.readFile(file, 'utf8');
      expect(actual).toContain('Indexed as **New**' + note);
      expect(actual).toContain(stock('Ops'));
    });
  });

  it('migrates a standalone generated comparison during full refresh', async () => {
    const sibling = keptReview('release', 'Sibling');
    const live = keptReview('release', 'Old');
    const quoted = '> Example only: ' + live;
    await withKeptInstructions(
      ['Indexed as **Old**.', sibling, live, quoted].join('\n\n'),
      async (directory, file) => {
        await generateAIContextFiles(
          directory,
          path.join(directory, '.gitnexus'),
          'New',
          {},
          undefined,
          {
            noStats: true,
            skipSkills: true,
            instructionFile: 'AGENTS.md',
          },
        );
        const actual = await fs.readFile(file, 'utf8');
        expect(actual).toContain(keptReview('release', '<repo>'));
        expect(actual).toContain(sibling);
        expect(actual).toContain(quoted);
        expect(actual).toContain(checkoutGuidance);
      },
    );
  });

  it('refreshes a lone starred header before a custom bold note', async () => {
    const note = ' and keep **this exact note**.';
    await withKeptInstructions('Indexed as **Ops** Tools**' + note, async (directory, file) => {
      await generateAIContextFiles(
        directory,
        path.join(directory, '.gitnexus'),
        'Renamed',
        {},
        undefined,
        { noStats: true, skipSkills: true, instructionFile: 'AGENTS.md' },
      );
      expect(await fs.readFile(file, 'utf8')).toContain('Indexed as **Renamed**' + note);
    });
  });

  it('preserves an unmatched star pair in a user note after a canonical header', async () => {
    const note = '. Preserve the notation x**.';
    await withKeptInstructions('Indexed as **Old**' + note, async (directory, file) => {
      await generateAIContextFiles(
        directory,
        path.join(directory, '.gitnexus'),
        'Renamed',
        {},
        undefined,
        { noStats: true, skipSkills: true, instructionFile: 'AGENTS.md' },
      );
      expect(await fs.readFile(file, 'utf8')).toContain('Indexed as **Renamed**' + note);
    });
  });

  it('updates only the live kept header and its stock calls on a full refresh', async () => {
    const hidden = '~~~~md\n' + keptSnippet + '\n~~~~';
    const liveHeader = 'Indexed as **OldAlias** (2 symbols,\n3 relationships, 1 execution flows).';
    const stock =
      '- For security review, `explain({target: "fileOrSymbol", repo: "OldAlias"})` lists taint findings.';
    const sibling =
      '- For security review, `explain({target: "fileOrSymbol", repo: "/sibling"})` lists taint findings.';
    await withKeptInstructions(
      [hidden, liveHeader, stock, sibling].join('\n\n'),
      async (directory, file) => {
        const args = [
          directory,
          path.join(directory, '.gitnexus'),
          'NewAlias',
          { nodes: 8, edges: 9, processes: 1 },
          undefined,
          { refreshCounts: true, skipSkills: true, instructionFile: 'AGENTS.md' },
        ] as const;
        await generateAIContextFiles(...args);
        const content = await fs.readFile(file, 'utf8');
        expect(content).toContain(hidden);
        expect(content).toContain(
          'Indexed as **NewAlias** (8 symbols, 9 relationships, 1 execution flows).',
        );
        expect(content).toContain(
          checkoutGuidance + '\n\n' + stock.replace('"OldAlias"', '"<repo>"'),
        );
        expect(content).toContain(sibling);
        await generateAIContextFiles(...args);
        expect(await fs.readFile(file, 'utf8')).toBe(content);
        await refreshStatsLine(
          directory,
          { nodes: 12, edges: 13, processes: 4 },
          { refreshCounts: true, instructionFile: 'AGENTS.md' },
        );
        const warm = await fs.readFile(file, 'utf8');
        expect(warm).toContain(hidden);
        expect(warm).toContain(
          'Indexed as **NewAlias** (12 symbols, 13 relationships, 4 execution flows).',
        );
      },
    );
  });

  it('keeps comments opened after prose from intercepting a live branch refresh', async () => {
    const review = (branch: string) =>
      `For regression review, fetch target branch "${branch}" from its remote; compute its merge base with the reviewed HEAD and pass that SHA to \`detect_changes({scope: "compare", base_ref: "<merge-base SHA>", repo: "<repo>"})\`.`;
    const fenced = `~~~markdown <!--\n${review('fenced')}\n~~~`;
    const comment = `Our archive follows. <!--\n${review('archived')}\n-->`;
    await withKeptInstructions(
      `Indexed as **OldAlias**.\n\n${fenced}\n${comment}\n${review('main')}`,
      async (directory, file) => {
        await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' });
        const content = await fs.readFile(file, 'utf8');
        expect(content).toContain(comment);
        expect(content).toContain(review('develop'));
      },
    );
  });

  it.each([
    ['', ', repo: "<repo>"'],
    [', repo: "OldAlias"', ', repo: "<repo>"'],
    [', repo: "@platform"', ', repo: "@platform"'],
    [', repo: "/sibling"', ', repo: "/sibling"'],
  ])(
    'normalizes stock branch guidance while preserving explicit selector %j',
    async (before, after) => {
      const review = (branch: string, selector: string) =>
        `For regression review, fetch target branch "${branch}" from its remote; compute its merge base with the reviewed HEAD and pass that SHA to \`detect_changes({scope: "compare", base_ref: "<merge-base SHA>"${selector}})\`.`;
      await withKeptInstructions(
        `Indexed as **OldAlias**.\n\n${review('main', before)}`,
        async (directory, file) => {
          await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' });
          const content = await fs.readFile(file, 'utf8');
          expect(content).toContain(review('develop', after));
          expect(
            (await refreshBaseRefLine(directory, 'develop', { instructionFile: 'AGENTS.md' }))
              .files,
          ).toEqual([]);
          expect(await fs.readFile(file, 'utf8')).toBe(content);
        },
      );
    },
  );
});

describe('generateAIContextFiles', () => {
  let tmpDir: string;
  let storagePath: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-test-'));
    storagePath = path.join(tmpDir, '.gitnexus');
    await fs.mkdir(storagePath, { recursive: true });
  });

  afterAll(async () => {
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  });

  it('generates context files', async () => {
    const stats = {
      nodes: 100,
      edges: 200,
      processes: 10,
    };

    const result = await generateAIContextFiles(tmpDir, storagePath, 'TestProject', stats);
    expect(result.files).toBeDefined();
    expect(result.files.length).toBeGreaterThan(0);
  });

  it('creates or updates CLAUDE.md with GitNexus section', async () => {
    const stats = { nodes: 50, edges: 100, processes: 5 };
    await generateAIContextFiles(tmpDir, storagePath, 'TestProject', stats);

    const claudeMdPath = path.join(tmpDir, 'CLAUDE.md');
    const content = await fs.readFile(claudeMdPath, 'utf-8');
    expect(content).toContain('gitnexus:start');
    expect(content).toContain('gitnexus:end');
    expect(content).toContain('TestProject');
  });

  it('writes only a nested custom context file and refreshes its base_ref', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-context-file-'));
    const storage = path.join(dir, '.gitnexus');
    const target = path.join(dir, '.claude', 'CLAUDE.md');
    try {
      await fs.mkdir(storage);
      await fs.writeFile(path.join(dir, 'AGENTS.md'), 'root agents\n');
      await fs.writeFile(path.join(dir, 'CLAUDE.md'), 'root claude\n');
      const options = {
        instructionFile: '.claude/CLAUDE.md',
        defaultBranch: 'main',
        skipSkills: true,
      };
      const first = await generateAIContextFiles(
        dir,
        storage,
        'CustomProject',
        {},
        undefined,
        options,
      );
      expect(first.files).toContain('.claude/CLAUDE.md (created)');
      expect(await fs.readFile(target, 'utf-8')).toContain('fetch target branch "main"');
      await generateAIContextFiles(dir, storage, 'CustomProject', {}, undefined, options);
      expect((await fs.readFile(target, 'utf-8')).match(/<!-- gitnexus:start -->/g)).toHaveLength(
        1,
      );

      expect(
        (await refreshBaseRefLine(dir, 'develop', { instructionFile: options.instructionFile }))
          .files,
      ).toEqual(['.claude/CLAUDE.md']);
      expect(await fs.readFile(target, 'utf-8')).toContain('fetch target branch "develop"');
      expect(await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf-8')).toBe('root agents\n');
      expect(await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf-8')).toBe('root claude\n');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['\n', '\r\n'] as const)(
    'preserves custom context line endings %j during generation and refresh',
    async (eol) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-context-eol-'));
      const instructionFile = '.claude/CLAUDE.md';
      const target = path.join(dir, instructionFile);
      const prompt = ['# Project instructions', 'Keep this prompt.', ''].join(eol);
      try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, prompt);
        await generateAIContextFiles(dir, path.join(dir, '.gitnexus'), 'CustomEol', {}, undefined, {
          instructionFile,
          skipSkills: true,
          defaultBranch: 'main',
        });
        const generated = await fs.readFile(target, 'utf-8');
        expect(generated.startsWith(prompt)).toBe(true);
        expect(generated.replaceAll(eol, '')).not.toMatch(/[\r\n]/);
        expect(generated).toContain('fetch target branch "main"');

        expect((await refreshBaseRefLine(dir, 'develop', { instructionFile })).files).toEqual([
          instructionFile,
        ]);
        const refreshed = await fs.readFile(target, 'utf-8');
        expect(refreshed.startsWith(prompt)).toBe(true);
        expect(refreshed.replaceAll(eol, '')).not.toMatch(/[\r\n]/);
        expect(refreshed).toContain('fetch target branch "develop"');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('rejects custom paths outside the repo or through symlinks', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-context-target-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-context-outside-'));
    try {
      for (const invalid of ['../outside.md', path.join(outside, 'CLAUDE.md'), 'C:\\outside.md']) {
        expect(() => resolveInstructionFileTarget(dir, invalid)).toThrow();
      }
      await fs.symlink(
        outside,
        path.join(dir, '.claude'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      await expect(
        generateAIContextFiles(dir, path.join(dir, '.gitnexus'), 'Unsafe', {}, undefined, {
          instructionFile: '.claude/CLAUDE.md',
          skipSkills: true,
        }),
      ).rejects.toThrow(/symlinked path/);
      await expect(fs.access(path.join(outside, 'CLAUDE.md'))).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('keeps a trailing-space dot component inside the repo without overwriting its sibling', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-context-space-'));
    const repo = path.join(root, 'repo');
    const outside = path.join(root, '.gitnexus-outside', 'context.md');
    const instructionFile = '.. /.gitnexus-outside/context.md';
    try {
      await fs.mkdir(repo);
      await fs.mkdir(path.dirname(outside));
      await fs.writeFile(outside, 'outside-sentinel');
      await generateAIContextFiles(repo, path.join(repo, '.gitnexus'), 'SpacePath', {}, undefined, {
        instructionFile,
        skipSkills: true,
      });
      const target = resolveInstructionFileTarget(repo, instructionFile).absolute;
      expect(await fs.realpath(target)).toBe(path.join(await fs.realpath(repo), instructionFile));
      expect(await fs.readFile(target, 'utf-8')).toContain('<!-- gitnexus:start -->');
      expect(await fs.readFile(outside, 'utf-8')).toBe('outside-sentinel');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('tells agents to preview with rename dry_run, not a separate rename_preview tool', async () => {
    await generateAIContextFiles(tmpDir, storagePath, 'TestProject', {
      nodes: 50,
      edges: 100,
      processes: 5,
    });

    for (const file of ['CLAUDE.md', 'AGENTS.md']) {
      const content = await fs.readFile(path.join(tmpDir, file), 'utf-8');
      expect(content).toContain(
        'use `rename` with `dry_run: true`, review semantic spans and coverage, then apply with `dry_run: false` and its `plan_token`',
      );
      expect(content).not.toContain('rename_preview');
    }
  });

  it('omits volatile counts when noStats option is set (#1477)', async () => {
    // Distinct subdir per case so we can assert on a clean slate.
    const subDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-no-stats-test-'));
    const subStorage = path.join(subDir, '.gitnexus');
    await fs.mkdir(subStorage, { recursive: true });
    try {
      // Stats values picked to be unmistakable if they leak through.
      const stats = { nodes: 12345, edges: 67890, processes: 99 };
      await generateAIContextFiles(subDir, subStorage, 'NoStatsProject', stats, undefined, {
        noStats: true,
      });

      for (const f of ['CLAUDE.md', 'AGENTS.md']) {
        const content = await fs.readFile(path.join(subDir, f), 'utf-8');
        expect(content).toContain('NoStatsProject');
        // The "(N symbols, N relationships, N execution flows)"
        // phrase MUST NOT appear when noStats=true.
        expect(content).not.toMatch(
          /\(\d+\s+symbols,\s+\d+\s+relationships,\s+\d+\s+execution flows\)/,
        );
        // And the distinctive numbers must not leak via any other path.
        expect(content).not.toContain('12345');
        expect(content).not.toContain('67890');
      }
    } finally {
      await fs.rm(subDir, { recursive: true, force: true });
    }
  });

  it('preserves volatile counts when noStats is not set (default)', async () => {
    const subDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-with-stats-test-'));
    const subStorage = path.join(subDir, '.gitnexus');
    await fs.mkdir(subStorage, { recursive: true });
    try {
      const stats = { nodes: 12345, edges: 67890, processes: 99 };
      await generateAIContextFiles(subDir, subStorage, 'WithStatsProject', stats);
      for (const f of ['CLAUDE.md', 'AGENTS.md']) {
        const content = await fs.readFile(path.join(subDir, f), 'utf-8');
        expect(content).toContain('WithStatsProject');
        expect(content).toMatch(
          /\(12345\s+symbols,\s+67890\s+relationships,\s+99\s+execution flows\)/,
        );
      }
    } finally {
      await fs.rm(subDir, { recursive: true, force: true });
    }
  });

  it('emits the project-local runner command and drops .gitnexus/run.cjs regardless of mode (#1945)', async () => {
    const subDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-analyze-cmd-test-'));
    const subStorage = path.join(subDir, '.gitnexus');
    await fs.mkdir(subStorage, { recursive: true });
    const prior = process.env.GITNEXUS_INVOCATION;
    try {
      // Force a mode whose machine-resolved command (`gitnexus analyze`) differs
      // from the emitted string, so this fails loudly if generation ever goes
      // back to resolving the command per-machine instead of pointing at the
      // fixed, CLI-neutral project-local runner.
      process.env.GITNEXUS_INVOCATION = 'gitnexus';
      const stats = { nodes: 50, edges: 100, processes: 5 };
      await generateAIContextFiles(subDir, subStorage, 'CmdProject', stats);

      // The runner is copied next to the index so the emitted command resolves.
      const runner = await fs.readFile(path.join(subStorage, 'run.cjs'), 'utf-8');
      expect(runner).toContain('buildRunnerArgv'); // it's the real resolver copy

      for (const f of ['CLAUDE.md', 'AGENTS.md']) {
        const content = await fs.readFile(path.join(subDir, f), 'utf-8');
        // Primary command is the fixed project-local runner, not machine-resolved.
        expect(content).toContain('`node .gitnexus/run.cjs analyze --index-only`');
        expect(content).not.toContain('run `gitnexus analyze`'); // no machine-resolved leak
        // Bootstrap path (for a not-yet-analyzed checkout) + npm-11 escape hatch.
        // Every install-free runner is named, so a machine without npm (bun-only)
        // still finds a bootstrap command it can actually run.
        expect(content).toContain('`npx`, `bunx`, or `pnpm dlx`');
        expect(content).toContain('bunx gitnexus@latest analyze');
        expect(content).toContain('1939');
      }
    } finally {
      if (prior === undefined) delete process.env.GITNEXUS_INVOCATION;
      else process.env.GITNEXUS_INVOCATION = prior;
      await fs.rm(subDir, { recursive: true, force: true });
    }
  });

  it('emits Cross-Repo Groups commands through the project-local runner (#1945)', () => {
    // Exercise the groupNames>0 branch directly — the no-group path cannot
    // catch a group-command regression because the block is not emitted.
    const content = generateGitNexusContent(
      'TestProject',
      { nodes: 50, edges: 100, processes: 5 },
      { groupNames: ['TeamGroup'] },
    );
    expect(content).toContain('## Cross-Repo Groups');
    expect(content).toContain('node .gitnexus/run.cjs group list');
    expect(content).toContain('node .gitnexus/run.cjs group sync');
    expect(content).toContain('node .gitnexus/run.cjs group impact');
    // #2976: adjacent write warning for group sync / group_sync.
    expect(content).toContain(
      "**Warning:** `group sync` / `group_sync` writes the group's contract registry.",
    );
    // Group commands must not hardcode a package manager.
    expect(content).not.toMatch(/dlx gitnexus@latest group/);
    expect(content).not.toMatch(/npx gitnexus group/);
  });

  it('pairs mandatory MCP checks with project-local CLI fallbacks (#2671)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-transport-fallback-'));
    const storage = path.join(dir, '.gitnexus');
    await fs.mkdir(storage, { recursive: true });
    try {
      await generateAIContextFiles(
        dir,
        storage,
        'TransportFallback',
        { nodes: 50, edges: 100, processes: 5 },
        undefined,
        { defaultBranch: 'develop' },
      );

      for (const file of ['AGENTS.md', 'CLAUDE.md']) {
        const content = await fs.readFile(path.join(dir, file), 'utf-8');
        expect(content).toContain(
          'impact({target: "symbolName", direction: "upstream", repo: "<repo>"})',
        );

        // Issue #3976: pre-edit impact guidance must be scoped to code changes.
        expect(content).toContain('MUST run impact before code/config/test edits.');
        expect(content).toContain('Docs-only exempt.');
        expect(content).toContain('NEVER edit code/config/tests without MCP/CLI impact.');

        // The previous unconditional wording must not return.
        expect(content).not.toContain('MUST run impact before editing.');
        expect(content).not.toContain(
          'NEVER edit a function, class, or method before MCP/CLI impact analysis.',
        );
        expect(content).toContain(
          'node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .',
        );
        expect(content).toContain('detect_changes({scope: "all", repo: "<repo>"})');
        expect(content).toContain('node .gitnexus/run.cjs detect-changes --scope all --repo .');
        expect(content).toContain('target branch "develop"');
        expect(content).toContain('target branch "develop" from its remote');
        expect(content).toContain('compute its merge base with the reviewed HEAD');
        expect(content).toContain(
          'detect_changes({scope: "compare", base_ref: "<merge-base SHA>", repo: "<repo>"})',
        );
        expect(content).toContain('--scope compare --base-ref "<merge-base SHA>" --repo .');
        expect(content).toContain('Never substitute grep for graph analysis');
        expect(content).not.toContain('gitnexus impact --target');
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('distinguishes local diff from Hub file-list analysis (#1542)', async () => {
    const repoName = 'workspace "$& `dev`"';
    const repo = '"<repo>"';
    await generateAIContextFiles(tmpDir, storagePath, repoName, {}, undefined, {
      hasPdg: true,
      skipSkills: true,
    });

    const expected = [
      `impact({target: "symbolName", direction: "upstream", repo: ${repo}})`,
      `detect_changes({scope: "all", repo: ${repo}})`,
      `detect_changes({scope: "compare", base_ref: "<merge-base SHA>", repo: ${repo}})`,
      `query({search_query: "concept", repo: ${repo}})`,
      `context({name: "symbolName", repo: ${repo}})`,
      `explain({target: "fileOrSymbol", repo: ${repo}})`,
      `pdg_query({mode: "controls", target: "fileOrSymbol", repo: ${repo}})`,
      `pdg_query({mode: "flows", target, variable, repo: ${repo}})`,
    ];

    for (const file of ['AGENTS.md', 'CLAUDE.md']) {
      const content = await fs.readFile(path.join(tmpDir, file), 'utf8');
      expect(content).toContain(checkoutGuidance);
      const hubCall = /^> .*Hub `(detect_changes\(.*?\))`/m.exec(content)?.[1];
      expect(hubCall).toBe('detect_changes({changed_files: ["src/file.ts"], repo: "<repo>"})');
      expect(hubCall).not.toMatch(/scope|base_ref/);
      expect(content).toContain(`indexed by GitNexus as **${repoName}**`);
      for (const call of expected) expect(content).toContain('`' + call + '`');
    }

    expect((await refreshBaseRefLine(tmpDir, 'develop')).files).toHaveLength(2);
    for (const file of ['AGENTS.md', 'CLAUDE.md']) {
      const content = await fs.readFile(path.join(tmpDir, file), 'utf8');
      expect(content).toContain('target branch "develop" from its remote');
      for (const call of expected) expect(content).toContain(call);
    }
    expect((await refreshBaseRefLine(tmpDir, 'develop')).files).toEqual([]);
  });

  it.each([false, true])(
    'uses the checkout path for a group-like registry name (PDG: %s)',
    (hasPdg) => {
      const content = generateGitNexusContent('@team', {}, { hasPdg, skipSkills: true });
      expect(content).toContain('indexed by GitNexus as **@team**');
      expect(content).not.toContain('repo: "@team"');
      expect(content.replace(checkoutGuidance, '').split('repo: "<repo>"')).toHaveLength(
        hasPdg ? 9 : 7,
      );
    },
  );

  it('migrates reserved selectors in kept blocks and refreshes them on a later rename', async () => {
    const source = generateGitNexusContent('OldAlias', {});
    const localNote = 'Our group configuration uses `repo: "@team"`.';
    const legacyBlock = source
      .replace('**OldAlias**', '**@team**')
      .replace(checkoutGuidance + '\n', '')
      .replaceAll('repo: "<repo>"', 'repo: "@team"')
      .replace(
        '<!-- gitnexus:start -->',
        `<!-- gitnexus:start -->\n<!-- gitnexus:keep -->\n${localNote}`,
      );
    const file = path.join(tmpDir, 'AGENTS.md');
    await fs.writeFile(file, legacyBlock);

    await generateAIContextFiles(tmpDir, storagePath, '@team', {});
    const migrated = await fs.readFile(file, 'utf8');
    expect(migrated).toContain('indexed by GitNexus as **@team**');
    expect(migrated).toContain(localNote);
    expect(migrated.split('repo: "@team"')).toHaveLength(2);
    expect(migrated.replace(checkoutGuidance, '').split('repo: "<repo>"')).toHaveLength(7);

    await generateAIContextFiles(tmpDir, storagePath, 'NewAlias', {});
    const renamed = await fs.readFile(file, 'utf8');
    expect(renamed).toContain('indexed by GitNexus as **NewAlias**');
    expect(renamed).toContain(localNote);
    expect(renamed).toContain(checkoutGuidance);
    expect(renamed.replace(checkoutGuidance, '').split('repo: "<repo>"')).toHaveLength(7);
    expect(renamed.split('repo: "@team"')).toHaveLength(2);
  });

  it.each([true, false])('exempts docs-only edits when hasPdg=%s (#3976)', (hasPdg) => {
    const content = generateGitNexusContent('ScopeProject', { nodes: 50 }, { hasPdg });
    const alwaysDo = content.slice(content.indexOf('## Always Do'), content.indexOf('## Never Do'));

    expect(alwaysDo).toContain('**MUST run impact before code/config/test edits.**');
    expect(alwaysDo).toContain('Docs-only exempt.');
    expect(alwaysDo).toContain('report callers/processes/risk.');
    expect(alwaysDo).toContain('**MUST analyze changes before commit.**');
  });

  it('uses the configured runner for transport fallbacks, including PDG impact (#2671)', () => {
    const content = generateGitNexusContent(
      'TransportFallback',
      { nodes: 50, edges: 100, processes: 5 },
      {
        runnerPath: '.custom/gitnexus-runner.cjs',
        hasPdg: true,
      },
    );

    expect(content).toContain(
      'node .custom/gitnexus-runner.cjs impact "symbolName" --direction upstream --repo .',
    );
    expect(content).toContain(
      'node .custom/gitnexus-runner.cjs detect-changes --scope all --repo .',
    );
    expect(content).toContain(
      'node .custom/gitnexus-runner.cjs impact "symbolName" --direction upstream --mode pdg --line <N> --repo .',
    );
    expect(content).toContain('--mode pdg');
    expect(content).toContain('--line <N>');
    expect(content).not.toContain('node .gitnexus/run.cjs impact');
  });

  it('gates the pdg_query line on hasPdg (#2086 M6 — no existing taint gate to mirror)', () => {
    const stats = { nodes: 50, edges: 100, processes: 5 };
    // hasPdg=true → the pdg_query line is present.
    const withPdg = generateGitNexusContent('PdgProject', stats, { hasPdg: true });
    expect(withPdg).toContain('pdg_query');
    expect(withPdg).toContain('under what condition does X run');
    expect(withPdg).toContain('line: <N>');
    expect(withPdg).toContain('affectedStatements');
    expect(withPdg).toContain('byDepth');
    // hasPdg omitted (default false) → no pdg_query line; a non-pdg index must
    // not advertise a tool that only returns a "no PDG layer" note.
    const withoutPdg = generateGitNexusContent('PlainProject', stats);
    expect(withoutPdg).not.toContain('pdg_query');
    // the unconditional explain line stays regardless of the pdg flag.
    expect(withoutPdg).toContain('explain(');
  });

  it('gates Spring Actuator runtime evidence guidance on index metadata', () => {
    const stats = { nodes: 50, edges: 100, processes: 5 };
    const enabled = generateGitNexusContent('SpringProject', stats, {
      hasSpringActuator: true,
    });
    const disabled = generateGitNexusContent('PlainProject', stats);

    expect(enabled).toContain('Spring Actuator runtime evidence is enabled');
    expect(enabled).toContain('runtimeConfirmed === true');
    expect(enabled).toContain('Snapshot values are never persisted');
    expect(disabled).not.toContain('Spring Actuator runtime evidence is enabled');
  });

  it('documents the MCP and Graph-RAG File-risk scale difference', () => {
    const content = generateGitNexusContent('RiskScaleProject', {
      nodes: 50,
      edges: 100,
      processes: 5,
    });
    expect(content).toContain('MCP File omits axes');
    expect(content).toContain('Graph-RAG expands File');
  });

  it('emits MD060-compatible compact tables in generated docs (#2709)', () => {
    const content = generateGitNexusContent('MarkdownProject', {
      nodes: 50,
      edges: 100,
      processes: 5,
    });

    expect(content).toContain('| Resource | Use for |\n| --- | --- |\n');
    expect(content).toContain('| Task | Read this skill file |\n| --- | --- |\n');
    expect(content).not.toContain('|----------|---------|');
    expect(content).not.toContain('|------|---------------------|');
  });

  it('degrades gracefully when the runner copy fails (#1945)', async () => {
    // A read-only/full-disk storage dir must not abort generation. The copy is
    // best-effort + logged; the generated docs still carry the inline bootstrap
    // (`bunx gitnexus@latest analyze`) so a reader hitting the absent runner has
    // a path.
    const subDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-copyfail-'));
    const subStorage = path.join(subDir, '.gitnexus');
    await fs.mkdir(subStorage, { recursive: true });
    const spy = vi.spyOn(fs, 'copyFile').mockRejectedValueOnce(new Error('EACCES: read-only'));
    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      // Must not throw despite the copy failure.
      await generateAIContextFiles(subDir, subStorage, 'CopyFail', stats);
      const content = await fs.readFile(path.join(subDir, 'CLAUDE.md'), 'utf-8');
      expect(content).toContain('bunx gitnexus@latest analyze'); // bootstrap survives
      // The runner was not written, so the file is absent.
      await expect(fs.access(path.join(subStorage, 'run.cjs'))).rejects.toThrow();
    } finally {
      spy.mockRestore();
      await fs.rm(subDir, { recursive: true, force: true });
    }
  });

  it('keeps the load-bearing repo-specific sections in the CLAUDE.md block (#856)', async () => {
    // The trimmed block must still contain everything that is genuinely
    // unique per repo or load-bearing for the agent: the freshness warning,
    // the Always Do / Never Do imperative lists, the Resources URI table
    // (projectName-interpolated), and the skills routing table that tells
    // the agent which skill file to read for each task.
    const stats = { nodes: 50, edges: 100, processes: 5 };
    await generateAIContextFiles(tmpDir, storagePath, 'TestProject', stats);

    const content = await fs.readFile(path.join(tmpDir, 'CLAUDE.md'), 'utf-8');

    expect(content).toContain('Index stale? Run `node .gitnexus/run.cjs analyze --index-only`');
    expect(content).toContain('Check staleness.status and branch/lastCommit when present.');
    expect(content).toContain('## Always Do');
    expect(content).toContain('## Never Do');
    expect(content).toContain('## Resources');
    expect(content).toContain('gitnexus://repo/TestProject/context');
    // #2976: schema + pointer to the full MCP resource families in gitnexus-guide.
    expect(content).toContain('gitnexus://repo/TestProject/schema');
    expect(content).toContain('gitnexus://repo/TestProject/process/{processName}');
    expect(content).toContain('gitnexus://repos');
    expect(content).toContain('gitnexus://setup');
    expect(content).toContain('see `gitnexus-guide`');
    expect(content).toContain('gitnexus-impact-analysis/SKILL.md');
    expect(content).toContain('gitnexus-refactoring/SKILL.md');
    expect(content).toContain('gitnexus-debugging/SKILL.md');
    expect(content).toContain('gitnexus-cli/SKILL.md');
  });

  it('does not duplicate content that already lives in skill files (#856)', async () => {
    // The six sections listed in issue #856 are redundant with the skill
    // files shipped alongside the CLAUDE.md block (both are loaded into
    // every Claude Code session). Their absence is the whole point of the
    // trim — assert each header is gone so a future regression that pads
    // the block back out fails here.
    const stats = { nodes: 50, edges: 100, processes: 5 };
    await generateAIContextFiles(tmpDir, storagePath, 'TestProject', stats);

    const content = await fs.readFile(path.join(tmpDir, 'CLAUDE.md'), 'utf-8');

    expect(content).not.toContain('## Tools Quick Reference');
    expect(content).not.toContain('## Impact Risk Levels');
    expect(content).not.toContain('## Self-Check Before Finishing');
    expect(content).not.toContain('## When Debugging');
    expect(content).not.toContain('## When Refactoring');
    expect(content).not.toContain('## Keeping the Index Fresh');
  });

  it('keeps the CLAUDE.md GitNexus block under the token-cost budget (#856)', async () => {
    // The pre-trim block was ~5465 chars. After #856 it's ~2580 — about a
    // 52% reduction. The ceiling is a soft cap that still leaves headroom for
    // legitimate future additions but will fail loudly if the trim is
    // reverted or someone pads the block back out toward the original size.
    //
    // Raised 2700 → 2900 for #243, then 2900 → 2950 for the bunx bootstrap note,
    // then 0.55 → 0.65 for the #2899 `risk: UNKNOWN` Always-Do bullet + Never-Do
    // clause (previously hand-added inside the committed docs instead of this
    // template, so a real `gitnexus analyze` silently deleted them on every
    // regeneration — moving them into the template is the fix, and they are
    // unconditional text load-bearing enough to warrant the budget), then
    // 0.65 → 0.70 for the #3291 always-on `staleness` blockquote line (a second
    // `>` line, not a new Always-Do bullet — the cheaper durable slot; the
    // 0.65 band had ~3 chars of headroom so any useful line required a bump),
    // then 0.70 → 0.74 for #2976 (schema row, MCP template param names, and a
    // pointer to the full resource families documented in `gitnexus-guide`),
    // then 0.74 → 0.75 after rebasing that docs PR onto a slightly larger
    // main template —
    // each time with the same argument, that the added line is load-bearing and
    // the block is still meaningfully smaller than the original. That is a
    // ratchet with no ratchet: an absolute cap can only ever fail on the PR
    // that adds the character, and the fix is always to nudge the number.
    // Assert the invariant the justifications actually appeal to — the RATIO
    // to the pre-trim size — so a legitimate clause fits without ceremony
    // while a genuine re-pad fails. (The structural guard is the sibling test
    // asserting the six #856 section headers stay deleted; this one bounds bulk.)
    const PRE_TRIM_BLOCK_CHARS = 5465;
    const stats = { nodes: 50, edges: 100, processes: 5 };
    await generateAIContextFiles(tmpDir, storagePath, 'TestProject', stats);

    const content = await fs.readFile(path.join(tmpDir, 'CLAUDE.md'), 'utf-8');
    const block = content.slice(
      content.indexOf('<!-- gitnexus:start -->'),
      content.indexOf('<!-- gitnexus:end -->'),
    );
    expect(block.length).toBeLessThan(PRE_TRIM_BLOCK_CHARS * 0.75);
  });

  it('handles empty stats', async () => {
    const stats = {};
    const result = await generateAIContextFiles(tmpDir, storagePath, 'EmptyProject', stats);
    expect(result.files).toBeDefined();
  });

  it('updates existing CLAUDE.md without duplicating', async () => {
    const stats = { nodes: 10 };

    // Run twice
    await generateAIContextFiles(tmpDir, storagePath, 'TestProject', stats);
    await generateAIContextFiles(tmpDir, storagePath, 'TestProject', stats);

    const claudeMdPath = path.join(tmpDir, 'CLAUDE.md');
    const content = await fs.readFile(claudeMdPath, 'utf-8');

    // Should only have one gitnexus section
    const starts = (content.match(/gitnexus:start/g) || []).length;
    expect(starts).toBe(1);
  });

  describe('line endings (#3688)', () => {
    const crlf = (lines: string[]) => lines.join('\r\n') + '\r\n';
    const stats = { nodes: 10, edges: 20, processes: 3 };

    async function withRepo(run: (dir: string, storage: string) => Promise<void>) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-crlf-'));
      const storage = path.join(dir, '.gitnexus');
      await fs.mkdir(storage, { recursive: true });
      try {
        await run(dir, storage);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    const loneLfCount = (content: string) => content.replace(/\r\n/g, '').split('\n').length - 1;

    it('writes the block in CRLF when it replaces a section in a CRLF file', async () => {
      await withRepo(async (dir, storage) => {
        const file = path.join(dir, 'CLAUDE.md');
        await fs.writeFile(
          file,
          crlf([
            '# Hand-written guide',
            '',
            'Keep this paragraph.',
            '',
            '<!-- gitnexus:start -->',
            'old block',
            '<!-- gitnexus:end -->',
            '',
            'And this one.',
          ]),
          'utf-8',
        );

        await generateAIContextFiles(dir, storage, 'CrlfProject', stats);

        const content = await fs.readFile(file, 'utf-8');
        expect(content).toContain('Keep this paragraph.\r\n');
        expect(content).toContain('And this one.');
        expect(content).toContain('<!-- gitnexus:start -->\r\n');
        expect(content).toContain('CrlfProject');
        expect(content).not.toContain('old block');
        expect(loneLfCount(content)).toBe(0);
      });
    });

    it('appends the block in CRLF to a CRLF file that has no section yet', async () => {
      await withRepo(async (dir, storage) => {
        const file = path.join(dir, 'AGENTS.md');
        await fs.writeFile(file, crlf(['# Agents', '', 'Hand-written.']), 'utf-8');

        await generateAIContextFiles(dir, storage, 'CrlfProject', stats);

        const content = await fs.readFile(file, 'utf-8');
        expect(content.startsWith('# Agents\r\n')).toBe(true);
        expect(content).toContain('<!-- gitnexus:end -->');
        expect(loneLfCount(content)).toBe(0);
      });
    });

    it('leaves a CRLF file alone when only the counts moved', async () => {
      await withRepo(async (dir, storage) => {
        const file = path.join(dir, 'CLAUDE.md');
        await fs.writeFile(file, crlf(['# Guide', '', 'Hand-written.']), 'utf-8');
        await generateAIContextFiles(dir, storage, 'CrlfProject', stats);
        // As git hands the file back on a CRLF checkout: block included.
        const committed = (await fs.readFile(file, 'utf-8')).replace(/\r?\n/g, '\r\n');
        await fs.writeFile(file, committed, 'utf-8');

        await generateAIContextFiles(dir, storage, 'CrlfProject', {
          nodes: 11,
          edges: 21,
          processes: 4,
        });

        expect(await fs.readFile(file, 'utf-8')).toBe(committed);
      });
    });

    it.each([false, true])('repairs mixed endings once with noStats=%s', async (noStats) => {
      await withRepo(async (dir, storage) => {
        // Build the block as the previous writer wrote it: LF, inside CRLF prose.
        const file = path.join(dir, 'CLAUDE.md');
        await fs.writeFile(file, '# Guide\n', 'utf-8');
        const options = { noStats, skipSkills: true };
        await generateAIContextFiles(dir, storage, 'CrlfProject', stats, undefined, options);
        const lfFile = await fs.readFile(file, 'utf-8');
        const block = lfFile.slice(lfFile.indexOf('<!-- gitnexus:start -->'));
        const mixed = crlf(['# Guide', '', 'Hand-written, kept as is.', '']) + block;
        await fs.writeFile(file, mixed, 'utf-8');
        expect(mixed).toContain('\r\n');
        expect(mixed.replace(/\r\n/g, '')).toContain('\n');

        // Counts moved, so the block itself is left alone: the file is still
        // written once, uniformly in its own ending.
        const first = await generateAIContextFiles(
          dir,
          storage,
          'CrlfProject',
          { nodes: 11, edges: 21, processes: 4 },
          undefined,
          options,
        );
        const repaired = await fs.readFile(file, 'utf-8');
        expect(first.files).toContain('CLAUDE.md (updated)');
        expect(loneLfCount(repaired)).toBe(0);
        expect(repaired).toContain('Hand-written, kept as is.\r\n');
        expect(repaired.replace(/\r\n/g, '\n')).toBe(mixed.replace(/\r\n/g, '\n'));

        // A fixed old mtime proves the repeat does not rewrite identical bytes.
        const oldTime = new Date('2000-01-01T00:00:00Z');
        await fs.utimes(file, oldTime, oldTime);
        const beforeRepeat = await fs.stat(file);
        const second = await generateAIContextFiles(
          dir,
          storage,
          'CrlfProject',
          { nodes: 12, edges: 22, processes: 5 },
          undefined,
          options,
        );
        expect(second.files).toContain('CLAUDE.md (preserved)');
        expect(await fs.readFile(file, 'utf-8')).toBe(repaired);
        expect((await fs.stat(file)).mtimeMs).toBe(beforeRepeat.mtimeMs);
      });
    });

    it.each([
      {
        name: 'count-only change',
        line: 'Indexed as **CrlfProject** (1 symbols, 2 relationships, 3 execution flows). Custom.',
        noStats: false,
      },
      {
        name: 'no stats line',
        line: 'A custom block without a generated stats line.',
        noStats: false,
      },
      { name: 'count-free stats line', line: 'Indexed as **CrlfProject**. Custom.', noStats: true },
    ])('repairs a mixed keep block once: $name', async ({ line, noStats }) => {
      await withRepo(async (dir, storage) => {
        const block = [
          '<!-- gitnexus:start -->',
          '<!-- gitnexus:keep -->',
          line,
          '| query | Find flows |',
          '<!-- gitnexus:end -->',
          '',
        ].join('\n');
        const mixed =
          crlf(['# Guide', '', 'Keep this prose.', '']) + block + crlf(['', 'Keep this footer.']);
        const expected = mixed.replace(/\r?\n/g, '\r\n');
        const files = ['AGENTS.md', 'CLAUDE.md'];
        for (const name of files) await fs.writeFile(path.join(dir, name), mixed, 'utf-8');
        const options = { noStats, skipSkills: true };
        const first = await generateAIContextFiles(
          dir,
          storage,
          'CrlfProject',
          stats,
          undefined,
          options,
        );
        for (const name of files) {
          expect(first.files).toContain(`${name} (updated)`);
          expect(await fs.readFile(path.join(dir, name), 'utf-8')).toBe(expected);
        }
        const oldTime = new Date('2000-01-01T00:00:00Z');
        for (const name of files) await fs.utimes(path.join(dir, name), oldTime, oldTime);
        const mtimes = await Promise.all(
          files.map(async (name) => (await fs.stat(path.join(dir, name))).mtimeMs),
        );
        const second = await generateAIContextFiles(
          dir,
          storage,
          'CrlfProject',
          { nodes: 11, edges: 21, processes: 4 },
          undefined,
          options,
        );
        for (const [i, name] of files.entries()) {
          expect(second.files).toContain(`${name} (preserved)`);
          expect(await fs.readFile(path.join(dir, name), 'utf-8')).toBe(expected);
          expect((await fs.stat(path.join(dir, name))).mtimeMs).toBe(mtimes[i]);
        }
      });
    });

    it('keeps an LF file in LF', async () => {
      await withRepo(async (dir, storage) => {
        const file = path.join(dir, 'CLAUDE.md');
        await fs.writeFile(file, '# Guide\n\nHand-written.\n', 'utf-8');

        await generateAIContextFiles(dir, storage, 'LfProject', stats);

        expect(await fs.readFile(file, 'utf-8')).not.toContain('\r');
      });
    });
  });

  it('preserves custom section when gitnexus:keep is present', async () => {
    const claudeMdPath = path.join(tmpDir, 'CLAUDE.md');

    // Write a custom lean section with keep marker
    const customContent = `# My Project

Some project docs here.

<!-- gitnexus:start -->
<!-- gitnexus:keep -->
# GitNexus — Code Knowledge Graph

Indexed as **OldName** (50 symbols, 100 relationships, 5 execution flows). MCP tools.

| Tool | Use for |
|------|---------|
| query | Find flows |

Resources: gitnexus://repo/TestProject/context
<!-- gitnexus:end -->
`;
    await fs.writeFile(claudeMdPath, customContent, 'utf-8');

    // Run analyze with new stats — should only update the stats line. The seed
    // carries a stale project NAME because a counts-only delta is now preserved
    // rather than written (#2907); the rename is what makes this a real update.
    const stats = { nodes: 999, edges: 1234, processes: 42 };
    await generateAIContextFiles(tmpDir, storagePath, 'TestProject', stats);

    const result = await fs.readFile(claudeMdPath, 'utf-8');

    // Stats should be updated
    expect(result).toContain('999 symbols');
    expect(result).toContain('1234 relationships');
    expect(result).toContain('42 execution flows');
    expect(result).toContain('. MCP tools.');

    // Custom layout should be preserved (not replaced with verbose template)
    expect(result).toContain('<!-- gitnexus:keep -->');
    expect(result).toContain('Code Knowledge Graph');
    expect(result).toContain('| query | Find flows |');

    // Verbose template sections should NOT be present
    expect(result).not.toContain('## Always Do');
    expect(result).not.toContain('## Never Do');
    expect(result).not.toContain('## When Debugging');

    // Non-GitNexus content should be preserved
    expect(result).toContain('# My Project');
    expect(result).toContain('Some project docs here.');
  });

  it('refreshes only generated MCP selectors in kept blocks after a registry rename', async () => {
    const previousName = 'workspace "$& `dev`"';
    const currentName = 'workspace "$& `release`"';
    const previousRepo = '"workspace \\"$& \\u0060dev\\u0060\\""';
    const currentRepo = '"<repo>"';
    const options = { hasPdg: true, skipSkills: true };
    const stats = { nodes: 7, edges: 3, processes: 1 };
    const oldBlock = generateGitNexusContent(previousName, stats, options)
      .replace(checkoutGuidance + '\n', '')
      .replaceAll('repo: "<repo>"', () => `repo: ${previousRepo}`);
    const oldImpact = `impact({target: "symbolName", direction: "upstream", repo: ${previousRepo}})`;
    const fencedExample = [
      '~~~markdown',
      `- **MUST run impact before code/config/test edits.** Use \`${oldImpact}\` here.`,
      '~~~',
    ].join('\n');
    const localNote = `Our old automation used \`${oldImpact}\`.`;
    const legacyIntroduction = '> For repo-scoped MCP calls, pass `repo: ' + previousRepo + '`.';
    const keptBlock = oldBlock
      .replace('<!-- gitnexus:start -->', '<!-- gitnexus:start -->\n<!-- gitnexus:keep -->')
      .replace('## Always Do', () => `${legacyIntroduction}\n\n## Always Do`)
      .replace('## Never Do', () => `${localNote}\n\n${fencedExample}\n\n## Never Do`);

    for (const [name, eol] of [
      ['AGENTS.md', '\n'],
      ['CLAUDE.md', '\r\n'],
    ] as const) {
      const file = path.join(tmpDir, name);
      await fs.writeFile(file, `${localNote}\n\n${keptBlock}\n`.replaceAll('\n', eol));
    }

    await generateAIContextFiles(tmpDir, storagePath, currentName, stats, undefined, options);
    const generatedCalls = [
      `impact({target: "symbolName", direction: "upstream", repo: ${currentRepo}})`,
      `detect_changes({scope: "all", repo: ${currentRepo}})`,
      `detect_changes({scope: "compare", base_ref: "<merge-base SHA>", repo: ${currentRepo}})`,
      `query({search_query: "concept", repo: ${currentRepo}})`,
      `context({name: "symbolName", repo: ${currentRepo}})`,
      `explain({target: "fileOrSymbol", repo: ${currentRepo}})`,
      `pdg_query({mode: "controls", target: "fileOrSymbol", repo: ${currentRepo}})`,
      `pdg_query({mode: "flows", target, variable, repo: ${currentRepo}})`,
    ];
    for (const [name, eol] of [
      ['AGENTS.md', '\n'],
      ['CLAUDE.md', '\r\n'],
    ] as const) {
      const content = await fs.readFile(path.join(tmpDir, name), 'utf8');
      expect(content).toContain(
        `**${currentName}** (7 symbols, 3 relationships, 1 execution flows)`,
      );
      for (const call of generatedCalls) expect(content).toContain('`' + call + '`');
      expect(content).toContain(checkoutGuidance);
      expect(content).toContain(`${localNote}${eol}${eol}${fencedExample.replaceAll('\n', eol)}`);
      expect(content.startsWith(`${localNote}${eol}${eol}`)).toBe(true);
      expect(content).not.toContain(legacyIntroduction);
      // The old generated introduction is gone. Both notes and the fenced example remain.
      expect(content.split(previousRepo)).toHaveLength(4);
    }

    const repeated = await generateAIContextFiles(
      tmpDir,
      storagePath,
      currentName,
      stats,
      undefined,
      options,
    );
    expect(repeated.files).toContain('AGENTS.md (preserved)');
    expect(repeated.files).toContain('CLAUDE.md (preserved)');
  });

  it.each(['Acme*App', 'Acme**App', 'Acme*'])(
    'refreshes generated selectors and preserves custom prose after renaming %s',
    async (oldName) => {
      const currentName = 'NewCanonicalRepo';
      const note = 'Keep this **bold** review note.';
      const fixture = `<!-- gitnexus:start -->
<!-- gitnexus:keep -->
Indexed as **${oldName}**. ${note}

- **MUST run impact before code/config/test edits.** Use \`impact({target: "symbolName", direction: "upstream", repo: "${oldName}"})\`.

Custom workflow still refers to \`repo: "${oldName}"\`.
<!-- gitnexus:end -->
`;
      for (const file of ['AGENTS.md', 'CLAUDE.md']) {
        await fs.writeFile(path.join(tmpDir, file), fixture);
      }

      await generateAIContextFiles(tmpDir, storagePath, currentName, {}, undefined, {
        noStats: true,
      });
      for (const file of ['AGENTS.md', 'CLAUDE.md']) {
        const output = await fs.readFile(path.join(tmpDir, file), 'utf8');
        expect(output).toContain(`Indexed as **${currentName}**. ${note}`);
        expect(output).toContain(
          'impact({target: "symbolName", direction: "upstream", repo: "<repo>"})',
        );
        expect(output).toContain(`Custom workflow still refers to \`repo: "${oldName}"\`.`);
      }
    },
  );

  it.each(['RecordedRepo', 'RenamedRepo'])(
    'qualifies pre-selector kept guidance when the selected name is %s',
    async (name) => {
      // Stock MCP calls copied from the template before it emitted selectors.
      const fixture = `<!-- gitnexus:start -->
<!-- gitnexus:keep -->
This project is indexed by GitNexus as **RecordedRepo**.

- **MUST run impact before code/config/test edits.** Use \`impact({target: "symbolName", direction: "upstream"})\`.
- **MUST analyze changes before commit.** Run \`detect_changes({scope: "all"})\`. For regression review, fetch target branch "main" from its remote; compute its merge base with the reviewed HEAD and pass that SHA to \`detect_changes({scope: "compare", base_ref: "<merge-base SHA>"})\`.
- **MUST use \`query({search_query: "concept"})\` for concepts/flows, \`context({name: "symbolName"})\` for a named symbol, or \`impact\` for blast radius.**
- For security review, \`explain({target: "fileOrSymbol"})\` lists taint findings.
- For control/data dependence, \`pdg_query({mode: "controls", target: "fileOrSymbol"})\` answers "under what condition does X run?" and \`pdg_query({mode: "flows", target, variable})\` traces "where does variable Y flow?".

Custom migration example: \`context({name: "symbolName"})\`.
<!-- gitnexus:end -->
`;
      for (const file of ['AGENTS.md', 'CLAUDE.md']) {
        await fs.writeFile(path.join(tmpDir, file), fixture);
      }
      await generateAIContextFiles(tmpDir, storagePath, name, {}, undefined, { noStats: true });
      for (const file of ['AGENTS.md', 'CLAUDE.md']) {
        const content = await fs.readFile(path.join(tmpDir, file), 'utf8');
        expect(content).toContain(`indexed by GitNexus as **${name}**.`);
        expect(content.replace(checkoutGuidance, '').split('repo: "<repo>"')).toHaveLength(9);
        expect(content).toContain(checkoutGuidance);
        expect(content).toContain('Custom migration example: `context({name: "symbolName"})`.');
      }
    },
  );

  it('replaces section when no keep marker is present', async () => {
    const agentsPath = path.join(tmpDir, 'AGENTS.md');

    // Write a section WITHOUT keep marker
    const content = `<!-- gitnexus:start -->
# GitNexus — Code Intelligence

Old content here.
<!-- gitnexus:end -->
`;
    await fs.writeFile(agentsPath, content, 'utf-8');

    const stats = { nodes: 100, edges: 200, processes: 10 };
    await generateAIContextFiles(tmpDir, storagePath, 'TestProject', stats);

    const result = await fs.readFile(agentsPath, 'utf-8');

    // Should have the full verbose template
    expect(result).toContain('## Always Do');
    expect(result).not.toContain('Old content here');
  });

  it('installs standard skills as direct children of .claude/skills (#2433)', async () => {
    const stats = { nodes: 10 };
    await generateAIContextFiles(tmpDir, storagePath, 'TestProject', stats);

    const standardSkills = [
      'gitnexus-exploring',
      'gitnexus-debugging',
      'gitnexus-impact-analysis',
      'gitnexus-refactoring',
      'gitnexus-guide',
      'gitnexus-cli',
    ];
    for (const skill of standardSkills) {
      await expect(
        fs.access(path.join(tmpDir, '.claude', 'skills', skill, 'SKILL.md')),
      ).resolves.toBeUndefined();
      await expect(
        fs.access(path.join(tmpDir, '.claude', 'skills', 'gitnexus', skill, 'SKILL.md')),
      ).rejects.toThrow();
    }

    const claudeContent = generateGitNexusContent('TestProject', stats);
    expect(claudeContent).toContain('.claude/skills/gitnexus-exploring/SKILL.md');
    expect(claudeContent).not.toContain('.claude/skills/gitnexus/gitnexus-exploring/SKILL.md');
  });

  it('migrates known nested standard skills without deleting user-owned siblings (#2433)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-skill-migrate-'));
    const storage = path.join(dir, '.gitnexus');
    const legacyKnown = path.join(dir, '.claude', 'skills', 'gitnexus', 'gitnexus-exploring');
    const legacyUnknown = path.join(dir, '.claude', 'skills', 'gitnexus', 'custom-team-skill');
    const unrelated = path.join(dir, '.claude', 'skills', 'auth');
    await fs.mkdir(legacyKnown, { recursive: true });
    await fs.mkdir(legacyUnknown, { recursive: true });
    await fs.mkdir(unrelated, { recursive: true });
    await fs.writeFile(path.join(legacyKnown, 'SKILL.md'), 'legacy', 'utf-8');
    await fs.writeFile(path.join(legacyUnknown, 'SKILL.md'), 'custom nested', 'utf-8');
    await fs.writeFile(path.join(unrelated, 'SKILL.md'), 'custom direct', 'utf-8');

    try {
      await generateAIContextFiles(dir, storage, 'TestProject', { nodes: 10 });

      await expect(
        fs.access(path.join(dir, '.claude', 'skills', 'gitnexus-exploring', 'SKILL.md')),
      ).resolves.toBeUndefined();
      // Divergent nested SKILL.md is preserved (#3080); only byte-identical
      // leftovers are still removed.
      await expect(fs.readFile(path.join(legacyKnown, 'SKILL.md'), 'utf-8')).resolves.toBe(
        'legacy',
      );
      await expect(fs.readFile(path.join(legacyUnknown, 'SKILL.md'), 'utf-8')).resolves.toBe(
        'custom nested',
      );
      await expect(fs.readFile(path.join(unrelated, 'SKILL.md'), 'utf-8')).resolves.toBe(
        'custom direct',
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('does not create standard skill directories when skipSkills is true (#742)', async () => {
    // Regression guard for #742. The --skip-skills flag must prevent
    // installSkills() from writing the 6 standard skill dirs into the
    // analyzed repo. Per-test tmpdir so we start from a known-clean
    // slate — the shared tmpDir from beforeAll may already contain
    // direct .claude/skills/gitnexus-* directories from an earlier test.
    const skipDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-skip-skills-'));
    const skipStorage = path.join(skipDir, '.gitnexus');
    await fs.mkdir(skipStorage, { recursive: true });
    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      const result = await generateAIContextFiles(
        skipDir,
        skipStorage,
        'TestProject',
        stats,
        undefined,
        { skipSkills: true },
      );

      expect(result.files).toContain('.claude/skills/gitnexus-*/ (skipped via --skip-skills)');
      await expect(
        fs.access(path.join(skipDir, '.claude', 'skills', 'gitnexus-exploring')),
      ).rejects.toThrow();
    } finally {
      await fs.rm(skipDir, { recursive: true, force: true });
    }
  });

  it('skipSkills does not remove nested leftover standard skills (#3080 / AE4)', async () => {
    const skipDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-skip-nested-'));
    const skipStorage = path.join(skipDir, '.gitnexus');
    const nested = path.join(skipDir, '.claude', 'skills', 'gitnexus', 'gitnexus-cli');
    const bundled = await fs.readFile(
      path.join(__dirname, '../../skills/gitnexus-cli.md'),
      'utf-8',
    );
    await fs.mkdir(nested, { recursive: true });
    await fs.mkdir(skipStorage, { recursive: true });
    await fs.writeFile(path.join(nested, 'SKILL.md'), bundled, 'utf-8');
    try {
      await generateAIContextFiles(skipDir, skipStorage, 'TestProject', { nodes: 1 }, undefined, {
        skipAgentsMd: true,
        skipSkills: true,
      });
      await expect(fs.readFile(path.join(nested, 'SKILL.md'), 'utf-8')).resolves.toBe(bundled);
      await expect(
        fs.access(path.join(skipDir, '.claude', 'skills', 'gitnexus-cli')),
      ).rejects.toThrow();
    } finally {
      await fs.rm(skipDir, { recursive: true, force: true });
    }
  });

  it('preserves customized flat SKILL.md under skipAgentsMd (#3080 / AE1)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-3080-flat-'));
    const storage = path.join(dir, '.gitnexus');
    const cliSkill = path.join(dir, '.claude', 'skills', 'gitnexus-cli', 'SKILL.md');
    await fs.mkdir(path.dirname(cliSkill), { recursive: true });
    await fs.mkdir(storage, { recursive: true });
    await fs.writeFile(cliSkill, 'CUSTOM-COMMITTED-SKILL-3080-cli\n', 'utf-8');
    const cap = _captureLogger();
    try {
      const result = await generateAIContextFiles(
        dir,
        storage,
        'TestProject',
        { nodes: 1 },
        undefined,
        { skipAgentsMd: true },
      );
      expect(result.files).toContain('AGENTS.md (skipped via --skip-agents-md)');
      expect(result.files.some((f) => f.includes('skipped via --skip-skills'))).toBe(false);
      await expect(fs.readFile(cliSkill, 'utf-8')).resolves.toBe(
        'CUSTOM-COMMITTED-SKILL-3080-cli\n',
      );
      const msgs = cap.records().map((r) => r.msg ?? '');
      expect(msgs.some((m) => m.includes(cliSkill) && m.includes('--skip-skills'))).toBe(true);
    } finally {
      cap.restore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('creates a missing standard skill from the bundle (#3080 / AE2)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-3080-missing-'));
    const storage = path.join(dir, '.gitnexus');
    await fs.mkdir(storage, { recursive: true });
    try {
      await generateAIContextFiles(dir, storage, 'TestProject', { nodes: 1 }, undefined, {
        skipAgentsMd: true,
      });
      const created = await fs.readFile(
        path.join(dir, '.claude', 'skills', 'gitnexus-debugging', 'SKILL.md'),
        'utf-8',
      );
      const bundled = await fs.readFile(
        path.join(__dirname, '../../skills/gitnexus-debugging.md'),
        'utf-8',
      );
      expect(created).toBe(bundled);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('rewrites a SKILL.md that already matches the current bundle (R2)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-3080-ident-'));
    const storage = path.join(dir, '.gitnexus');
    const dest = path.join(dir, '.claude', 'skills', 'gitnexus-cli', 'SKILL.md');
    const bundled = await fs.readFile(
      path.join(__dirname, '../../skills/gitnexus-cli.md'),
      'utf-8',
    );
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.mkdir(storage, { recursive: true });
    await fs.writeFile(dest, bundled, 'utf-8');
    const writeSpy = vi.spyOn(fs, 'writeFile');
    try {
      await generateAIContextFiles(dir, storage, 'TestProject', { nodes: 1 }, undefined, {
        skipAgentsMd: true,
      });
      await expect(fs.readFile(dest, 'utf-8')).resolves.toBe(bundled);
      expect(writeSpy).toHaveBeenCalledWith(dest, bundled, 'utf-8');
    } finally {
      writeSpy.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('removes nested leftover when SKILL.md matches the bundle', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-3080-nested-ident-'));
    const storage = path.join(dir, '.gitnexus');
    const nested = path.join(dir, '.claude', 'skills', 'gitnexus', 'gitnexus-cli');
    const bundled = await fs.readFile(
      path.join(__dirname, '../../skills/gitnexus-cli.md'),
      'utf-8',
    );
    await fs.mkdir(nested, { recursive: true });
    await fs.mkdir(storage, { recursive: true });
    await fs.writeFile(path.join(nested, 'SKILL.md'), bundled, 'utf-8');
    try {
      await generateAIContextFiles(dir, storage, 'TestProject', { nodes: 1 }, undefined, {
        skipAgentsMd: true,
      });
      await expect(fs.access(nested)).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves nested leftover siblings even when SKILL.md matches the bundle', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-3080-nested-sibling-'));
    const storage = path.join(dir, '.gitnexus');
    const nested = path.join(dir, '.claude', 'skills', 'gitnexus', 'gitnexus-cli');
    const bundled = await fs.readFile(
      path.join(__dirname, '../../skills/gitnexus-cli.md'),
      'utf-8',
    );
    await fs.mkdir(nested, { recursive: true });
    await fs.mkdir(storage, { recursive: true });
    await fs.writeFile(path.join(nested, 'SKILL.md'), bundled, 'utf-8');
    await fs.writeFile(path.join(nested, 'notes.md'), 'operator notes\n', 'utf-8');
    const cap = _captureLogger();
    try {
      const result = await generateAIContextFiles(
        dir,
        storage,
        'TestProject',
        { nodes: 1 },
        undefined,
        { skipAgentsMd: true },
      );
      await expect(fs.readFile(path.join(nested, 'notes.md'), 'utf-8')).resolves.toBe(
        'operator notes\n',
      );
      expect(result.files).toContain(
        '.claude/skills/gitnexus/<name>/ (legacy directories preserved: 1)',
      );
      expect(cap.records().some((record) => record.msg?.includes('operator-owned files'))).toBe(
        true,
      );
    } finally {
      cap.restore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves a divergent .agents mirror while writing a missing .claude copy', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-3080-agents-'));
    const storage = path.join(dir, '.gitnexus');
    const agentsSkill = path.join(dir, '.agents', 'skills', 'gitnexus-cli', 'SKILL.md');
    await fs.mkdir(path.dirname(agentsSkill), { recursive: true });
    await fs.mkdir(storage, { recursive: true });
    await fs.writeFile(agentsSkill, 'CUSTOM-AGENTS-MIRROR\n', 'utf-8');
    try {
      const result = await generateAIContextFiles(
        dir,
        storage,
        'TestProject',
        { nodes: 1 },
        undefined,
        {
          skipAgentsMd: true,
        },
      );
      await expect(fs.readFile(agentsSkill, 'utf-8')).resolves.toBe('CUSTOM-AGENTS-MIRROR\n');
      const claudeCopy = await fs.readFile(
        path.join(dir, '.claude', 'skills', 'gitnexus-cli', 'SKILL.md'),
        'utf-8',
      );
      expect(claudeCopy).not.toBe('CUSTOM-AGENTS-MIRROR\n');
      expect(claudeCopy.length).toBeGreaterThan(0);
      expect(result.files).toContain(
        '.agents/skills/gitnexus-*/ (5 written, 1 preserved for .agents)',
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('mirrors standard skills to .agents/skills/ when .agents/ exists', async () => {
    // Some agents prefer repo-local .agents/skills over the global
    // ~/.agents/skills install. When the repo contains an .agents/ directory,
    // installSkills() must mirror the same SKILL.md files there so those agents
    // serve up-to-date repo-specific skills instead of stale global copies.
    const agentsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-agents-'));
    const agentsStorage = path.join(agentsDir, '.gitnexus');
    await fs.mkdir(agentsStorage, { recursive: true });
    // Opt-in: create the repo-local .agents/ directory.
    await fs.mkdir(path.join(agentsDir, '.agents'), { recursive: true });
    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      const result = await generateAIContextFiles(agentsDir, agentsStorage, 'TestProject', stats);

      // Canonical .claude copy is always written (flat layout, #2434).
      expect(result.files).toContain('.claude/skills/gitnexus-*/ (6 skills)');
      // Mirror is reported.
      expect(result.files).toContain('.agents/skills/gitnexus-*/ (6 skills mirrored for .agents)');

      const claudeSkill = await fs.readFile(
        path.join(agentsDir, '.claude', 'skills', 'gitnexus-cli', 'SKILL.md'),
        'utf-8',
      );
      const agentsSkill = await fs.readFile(
        path.join(agentsDir, '.agents', 'skills', 'gitnexus-cli', 'SKILL.md'),
        'utf-8',
      );
      expect(agentsSkill).toBe(claudeSkill);
      expect(agentsSkill.length).toBeGreaterThan(0);
    } finally {
      await fs.rm(agentsDir, { recursive: true, force: true });
    }
  });

  it('does not mirror skills to .agents/ when the directory is absent', async () => {
    // Without an .agents/ opt-in, only the canonical .claude/skills/ copy is
    // written — no .agents/ tree should be created.
    const noAgentsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-no-agents-'));
    const noAgentsStorage = path.join(noAgentsDir, '.gitnexus');
    await fs.mkdir(noAgentsStorage, { recursive: true });
    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      const result = await generateAIContextFiles(
        noAgentsDir,
        noAgentsStorage,
        'TestProject',
        stats,
      );

      expect(result.files).toContain('.claude/skills/gitnexus-*/ (6 skills)');
      expect(result.files.some((f) => f.startsWith('.agents/skills/'))).toBe(false);
      await expect(fs.access(path.join(noAgentsDir, '.agents'))).rejects.toThrow();
    } finally {
      await fs.rm(noAgentsDir, { recursive: true, force: true });
    }
  });

  it('keeps canonical skills intact when .agents/skills is a file (mirror mkdir fails)', async () => {
    // MEDIUM 1 (standard-skill half): when .agents/skills exists as a regular
    // file, the per-skill mirror mkdir fails. The failure must be warned per
    // skill and canonical .claude/skills/ must still hold all 6 skills.
    const { _captureLogger } = await import('../../src/core/logger.js');
    const cap = _captureLogger();
    const agentsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-agents-file-'));
    const agentsStorage = path.join(agentsDir, '.gitnexus');
    await fs.mkdir(agentsStorage, { recursive: true });
    await fs.mkdir(path.join(agentsDir, '.agents'), { recursive: true });
    // .agents/skills is a file — per-skill mirror mkdir will EEXIST.
    await fs.writeFile(path.join(agentsDir, '.agents', 'skills'), 'not a directory');
    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      const result = await generateAIContextFiles(agentsDir, agentsStorage, 'TestProject', stats);

      // Canonical 6 skills are all present.
      expect(result.files).toContain('.claude/skills/gitnexus-*/ (6 skills)');
      for (const name of [
        'gitnexus-exploring',
        'gitnexus-debugging',
        'gitnexus-impact-analysis',
        'gitnexus-refactoring',
        'gitnexus-guide',
        'gitnexus-cli',
      ]) {
        await expect(
          fs.readFile(path.join(agentsDir, '.claude', 'skills', name, 'SKILL.md'), 'utf-8'),
        ).resolves.toHaveProperty('length');
      }
      // Mirror failures were warned, not thrown.
      const warned = cap.records().some((r) => r.level === 40); // pino warn level
      expect(warned).toBe(true);
    } finally {
      cap.restore();
      await fs.rm(agentsDir, { recursive: true, force: true });
    }
  });

  it('does not mirror and does not create .agents/ when .agents is a file (gate is false)', async () => {
    // The gate checks isDirectory(); a file at .agents must NOT trigger
    // mirroring and must not throw.
    const fileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-agents-filegate-'));
    const fileStorage = path.join(fileDir, '.gitnexus');
    await fs.mkdir(fileStorage, { recursive: true });
    await fs.writeFile(path.join(fileDir, '.agents'), 'not a directory');
    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      const result = await generateAIContextFiles(fileDir, fileStorage, 'TestProject', stats);

      expect(result.files).toContain('.claude/skills/gitnexus-*/ (6 skills)');
      expect(result.files.some((f) => f.startsWith('.agents/skills/'))).toBe(false);
    } finally {
      await fs.rm(fileDir, { recursive: true, force: true });
    }
  });

  it('is idempotent across repeated runs (no duplicates, stable mirror content)', async () => {
    const agentsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-idem-'));
    const agentsStorage = path.join(agentsDir, '.gitnexus');
    await fs.mkdir(agentsStorage, { recursive: true });
    await fs.mkdir(path.join(agentsDir, '.agents'), { recursive: true });
    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      await generateAIContextFiles(agentsDir, agentsStorage, 'TestProject', stats);
      const first = await fs.readFile(
        path.join(agentsDir, '.agents', 'skills', 'gitnexus-cli', 'SKILL.md'),
        'utf-8',
      );

      // Second run — must not duplicate or corrupt.
      await generateAIContextFiles(agentsDir, agentsStorage, 'TestProject', stats);
      const second = await fs.readFile(
        path.join(agentsDir, '.agents', 'skills', 'gitnexus-cli', 'SKILL.md'),
        'utf-8',
      );
      expect(second).toBe(first);

      // Mirror tree has exactly one dir per standard skill (no duplicates).
      const entries = await fs.readdir(path.join(agentsDir, '.agents', 'skills'), {
        withFileTypes: true,
      });
      const skillDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
      expect(skillDirs).toContain('gitnexus-cli');
      expect(skillDirs.filter((n) => n === 'gitnexus-cli')).toHaveLength(1);
    } finally {
      await fs.rm(agentsDir, { recursive: true, force: true });
    }
  });

  it('does not mirror standard skills when --skip-skills is set', async () => {
    const skipDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-skip-mirror-'));
    const skipStorage = path.join(skipDir, '.gitnexus');
    await fs.mkdir(skipStorage, { recursive: true });
    await fs.mkdir(path.join(skipDir, '.agents'), { recursive: true });
    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      const result = await generateAIContextFiles(
        skipDir,
        skipStorage,
        'TestProject',
        stats,
        undefined,
        {
          skipSkills: true,
        },
      );

      expect(result.files).toContain('.claude/skills/gitnexus-*/ (skipped via --skip-skills)');
      expect(result.files.some((f) => f.startsWith('.agents/skills/'))).toBe(false);
      await expect(
        fs.access(path.join(skipDir, '.agents', 'skills', 'gitnexus-cli')),
      ).rejects.toThrow();
    } finally {
      await fs.rm(skipDir, { recursive: true, force: true });
    }
  });

  it('writes nothing when both skipAgentsMd and skipSkills are true (--index-only, #742)', async () => {
    // Regression guard for #742. analyzeCommand() resolves --index-only
    // into BOTH skipAgentsMd=true and skipSkills=true. This test pins
    // the resolved-flag combination so a future regression that drops
    // either guard fails here. Per-test tmpdir for the same reason as
    // the skipSkills test above.
    const idxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-index-only-'));
    const idxStorage = path.join(idxDir, '.gitnexus');
    await fs.mkdir(idxStorage, { recursive: true });
    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      const result = await generateAIContextFiles(
        idxDir,
        idxStorage,
        'TestProject',
        stats,
        undefined,
        { skipAgentsMd: true, skipSkills: true },
      );

      expect(result.files).toContain('AGENTS.md (skipped via --skip-agents-md)');
      expect(result.files).toContain('CLAUDE.md (skipped via --skip-agents-md)');
      expect(result.files).toContain('.claude/skills/gitnexus-*/ (skipped via --skip-skills)');

      await expect(fs.access(path.join(idxDir, 'AGENTS.md'))).rejects.toThrow();
      await expect(fs.access(path.join(idxDir, 'CLAUDE.md'))).rejects.toThrow();
      await expect(
        fs.access(path.join(idxDir, '.claude', 'skills', 'gitnexus-exploring')),
      ).rejects.toThrow();
    } finally {
      await fs.rm(idxDir, { recursive: true, force: true });
    }
  });

  it('omits standard skill references from AGENTS.md/CLAUDE.md when skipSkills is true (#742)', async () => {
    // The skills routing table in AGENTS.md/CLAUDE.md points agents at
    // .claude/skills/gitnexus-*/SKILL.md files installed by installSkills().
    // When --skip-skills suppresses that install but AGENTS.md/CLAUDE.md
    // are still written, the routing table must NOT name files that don't
    // exist — otherwise every agent load incurs 6 failed reads and the
    // routing instructions are worthless. Per-test tmpdir so the assertions
    // are not contaminated by a CLAUDE.md from an earlier test.
    const noStdDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-no-std-skills-'));
    const noStdStorage = path.join(noStdDir, '.gitnexus');
    await fs.mkdir(noStdStorage, { recursive: true });
    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      await generateAIContextFiles(noStdDir, noStdStorage, 'TestProject', stats, undefined, {
        skipSkills: true,
      });

      const content = await fs.readFile(path.join(noStdDir, 'CLAUDE.md'), 'utf-8');
      expect(content).not.toContain('gitnexus-exploring/SKILL.md');
      expect(content).not.toContain('gitnexus-impact-analysis/SKILL.md');
      expect(content).not.toContain('gitnexus-debugging/SKILL.md');
      expect(content).not.toContain('gitnexus-refactoring/SKILL.md');
      expect(content).not.toContain('gitnexus-guide/SKILL.md');
      expect(content).not.toContain('gitnexus-cli/SKILL.md');
      // The load-bearing imperative sections must still ship — only the
      // routing rows are conditional.
      expect(content).toContain('## Always Do');
      expect(content).toContain('## Never Do');
      expect(content).toContain('gitnexus://repo/TestProject/context');
    } finally {
      await fs.rm(noStdDir, { recursive: true, force: true });
    }
  });

  it('keeps direct community skill paths when standard skills are skipped (#2433)', () => {
    const content = generateGitNexusContent(
      'TestProject',
      { nodes: 50, edges: 100, processes: 5 },
      {
        skipSkills: true,
        generatedSkills: [
          {
            name: 'gitnexus-area-auth',
            label: 'Auth',
            symbolCount: 40,
            fileCount: 5,
          },
        ],
      },
    );

    expect(content).toContain('.claude/skills/gitnexus-area-auth/SKILL.md');
    expect(content).not.toContain('.claude/skills/gitnexus-exploring/SKILL.md');
    expect(content).not.toContain('.claude/skills/generated/');
  });

  it('names the guide skill for the remaining resources only when skills are installed', () => {
    const stats = { nodes: 50, edges: 100, processes: 5 };
    const installed = generateGitNexusContent('TestProject', stats, {});
    const skipped = generateGitNexusContent('TestProject', stats, { skipSkills: true });
    expect(installed).toContain('`contracts`/`status` URIs: see `gitnexus-guide`.');
    // With --skip-skills the guide is not installed, so nothing may point to it.
    expect(skipped).toContain('`contracts`/`status` URIs are also available.');
    expect(skipped).not.toContain('gitnexus-guide');
  });

  it.each(['AGENTS.md', 'CLAUDE.md'] as const)(
    'reports only the selected %s as skipped',
    async (instructionFile) => {
      const result = await generateAIContextFiles(
        tmpDir,
        storagePath,
        'TestProject',
        { nodes: 42, edges: 84, processes: 3 },
        undefined,
        { instructionFile, skipAgentsMd: true, skipSkills: true },
      );
      expect(result.files.filter((file) => file.includes('--skip-agents-md'))).toEqual([
        instructionFile + ' (skipped via --skip-agents-md)',
      ]);
    },
  );

  it('preserves manual AGENTS.md and CLAUDE.md edits when skipAgentsMd is enabled', async () => {
    const stats = { nodes: 42, edges: 84, processes: 3 };
    const agentsPath = path.join(tmpDir, 'AGENTS.md');
    const claudePath = path.join(tmpDir, 'CLAUDE.md');
    const agentsContent = '# AGENTS\n\nCustom manual instructions only\n';
    const claudeContent = '# CLAUDE\n\nCustom manual instructions only\n';

    await fs.writeFile(agentsPath, agentsContent, 'utf-8');
    await fs.writeFile(claudePath, claudeContent, 'utf-8');

    const result = await generateAIContextFiles(
      tmpDir,
      storagePath,
      'TestProject',
      stats,
      undefined,
      { skipAgentsMd: true },
    );

    expect(result.files).toContain('AGENTS.md (skipped via --skip-agents-md)');
    expect(result.files).toContain('CLAUDE.md (skipped via --skip-agents-md)');

    const agentsAfter = await fs.readFile(agentsPath, 'utf-8');
    const claudeAfter = await fs.readFile(claudePath, 'utf-8');
    expect(agentsAfter).toBe(agentsContent);
    expect(claudeAfter).toBe(claudeContent);
  });

  it('preserves inline marker references in prose and does not corrupt markdown (#1041)', async () => {
    // Regression guard for #1041. The shipped CLAUDE.md ships with a
    // prose paragraph referencing the marker pair inline — wrapped in a
    // backtick-quoted fragment mid-sentence. `indexOf` (the pre-fix
    // matcher) would match both of those inline markers and replace the
    // content between them with the full injected block, destroying the
    // sentence and leaving the backtick unclosed.
    //
    // Per-test tmpdir so we start from a known clean slate — the shared
    // `tmpDir` from beforeAll may already contain CLAUDE.md from earlier
    // tests in this describe block.
    const bugDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-1041-'));
    const bugStorage = path.join(bugDir, '.gitnexus');
    await fs.mkdir(bugStorage, { recursive: true });

    const inlineProseLine =
      'See the `<!-- gitnexus:start --> … <!-- gitnexus:end -->` block in **[AGENTS.md](AGENTS.md)** for the canonical MCP tools, impact analysis rules, and index instructions.';
    const originalContent = `# Claude Code Rules\n\nLast reviewed: 2026-04-21\n\n## GitNexus rules\n\n${inlineProseLine}\n`;

    const claudeMd = path.join(bugDir, 'CLAUDE.md');
    await fs.writeFile(claudeMd, originalContent, 'utf-8');

    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };

      // First run — no section-position markers exist yet, so the
      // injector must append a fresh section at end. The inline prose
      // must be preserved verbatim; if it disappears or gets altered,
      // the bug has recurred.
      await generateAIContextFiles(bugDir, bugStorage, 'TestProject', stats);
      let contentAfter = await fs.readFile(claudeMd, 'utf-8');

      expect(contentAfter, 'inline prose line must survive the first run verbatim').toContain(
        inlineProseLine,
      );
      // Exactly 2 start markers total: 1 inline (in prose) + 1
      // section-position (appended by the injector). The pre-fix
      // behaviour would have only 1 — the inline pair having been
      // consumed as if they were section delimiters.
      expect((contentAfter.match(/<!-- gitnexus:start -->/g) || []).length).toBe(2);
      expect((contentAfter.match(/<!-- gitnexus:end -->/g) || []).length).toBe(2);

      // Second run — the section from run 1 is now at section position,
      // so the injector must UPDATE in place (not re-append). Inline
      // prose stays preserved; marker counts unchanged.
      await generateAIContextFiles(bugDir, bugStorage, 'TestProject', stats);
      contentAfter = await fs.readFile(claudeMd, 'utf-8');

      expect(contentAfter, 'inline prose line must survive the second run verbatim').toContain(
        inlineProseLine,
      );
      expect((contentAfter.match(/<!-- gitnexus:start -->/g) || []).length).toBe(2);
      expect((contentAfter.match(/<!-- gitnexus:end -->/g) || []).length).toBe(2);
    } finally {
      await fs.rm(bugDir, { recursive: true, force: true });
    }
  });

  it('matches section markers on files with CRLF line endings (#1041 cross-platform)', async () => {
    // Locks in the CRLF leg of the section-position matcher. Git on
    // Windows may store files with `\r\n` line endings depending on
    // `core.autocrlf`; when a section line ends `<!-- gitnexus:start
    // -->\r\n`, the byte at `endPos` is `\r` (not `\n`). A `\n`-only
    // line-end check would reject the real section, fall through to
    // "append", and duplicate the block every run.
    const crlfDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ai-ctx-crlf-'));
    const crlfStorage = path.join(crlfDir, '.gitnexus');
    await fs.mkdir(crlfStorage, { recursive: true });

    // Inline reference carries BOTH markers in a backtick-quoted
    // fragment — matches the shape of the shipped CLAUDE.md line
    // that triggered #1041 so the regression guard is meaningful.
    const inlineProseLine =
      'See the `<!-- gitnexus:start --> … <!-- gitnexus:end -->` block in **[AGENTS.md](AGENTS.md)** for more.';
    const seeded = [
      '# Claude Code Rules',
      '',
      '## GitNexus rules',
      '',
      inlineProseLine,
      '',
      '<!-- gitnexus:start -->',
      '# GitNexus — Code Intelligence (stale stub)',
      '<!-- gitnexus:end -->',
      '',
    ].join('\r\n');

    const claudeMd = path.join(crlfDir, 'CLAUDE.md');
    await fs.writeFile(claudeMd, seeded, 'utf-8');

    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      await generateAIContextFiles(crlfDir, crlfStorage, 'TestProject', stats);
      const content = await fs.readFile(claudeMd, 'utf-8');

      // Inline prose survives verbatim — no corruption of CRLF bytes.
      expect(content).toContain(inlineProseLine);
      // Exactly 2 start markers total (1 inline + 1 section-position).
      // If CRLF handling broke, the inline marker would be (incorrectly)
      // matched as a section start, OR the real section would be
      // appended duplicated — either way we'd see !== 2.
      expect((content.match(/<!-- gitnexus:start -->/g) || []).length).toBe(2);
      expect((content.match(/<!-- gitnexus:end -->/g) || []).length).toBe(2);
      // Stale stub content must be gone — proves the section was
      // REPLACED (not appended as a duplicate), which requires the
      // CRLF-ending markers to have been matched.
      expect(content).not.toContain('# GitNexus — Code Intelligence (stale stub)');
    } finally {
      await fs.rm(crlfDir, { recursive: true, force: true });
    }
  });

  // ──────────────────────────────────────────────────────────────────
  // Keep-marker edge cases (added to address PR #1508 review findings)
  // ──────────────────────────────────────────────────────────────────

  it('keep marker OUTSIDE the GitNexus section has no effect (#1508 review F5)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-keep-scope-'));
    try {
      const claudePath = path.join(dir, 'CLAUDE.md');
      // Keep marker appears in user prose BEFORE the GitNexus section.
      // The keep-path must NOT be triggered — full template replacement
      // is the correct behavior here, because the marker is not inside
      // the generated block.
      const fileWithOutOfBandMarker = `# My Project

A note about <!-- gitnexus:keep --> markers: they only apply inside the
GitNexus block below, not in prose like this.

<!-- gitnexus:start -->
Old verbose stub here.
<!-- gitnexus:end -->
`;
      await fs.writeFile(claudePath, fileWithOutOfBandMarker, 'utf-8');

      const stats = { nodes: 50, edges: 100, processes: 5 };
      await generateAIContextFiles(dir, path.join(dir, '.gitnexus'), 'TestProject', stats);

      const result = await fs.readFile(claudePath, 'utf-8');
      // Section MUST have been fully replaced — keep marker outside section ignored
      expect(result).toContain('## Always Do');
      expect(result).not.toContain('Old verbose stub here.');
      // User's prose with the marker reference is preserved untouched
      expect(result).toContain('A note about <!-- gitnexus:keep --> markers');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('AGENTS.md keep path preserves custom layout (#1508 review F5)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-keep-agents-'));
    try {
      const agentsPath = path.join(dir, 'AGENTS.md');
      const customAgents = `# AGENTS instructions

Project-specific agent guidance.

<!-- gitnexus:start -->
<!-- gitnexus:keep -->
# GitNexus context for AGENTS

Indexed as **AgentsOldName** (10 symbols, 20 relationships, 1 execution flows).

Use 'query' for finding flows, 'context' for symbol details.
<!-- gitnexus:end -->
`;
      await fs.writeFile(agentsPath, customAgents, 'utf-8');

      const stats = { nodes: 777, edges: 888, processes: 9 };
      await generateAIContextFiles(dir, path.join(dir, '.gitnexus'), 'AgentsTest', stats);

      const result = await fs.readFile(agentsPath, 'utf-8');
      // Stats updated
      expect(result).toContain('777 symbols');
      expect(result).toContain('888 relationships');
      expect(result).toContain('9 execution flows');
      // Custom layout preserved
      expect(result).toContain('# GitNexus context for AGENTS');
      expect(result).toContain("Use 'query' for finding flows");
      // Verbose template NOT injected
      expect(result).not.toContain('## Always Do');
      // Non-GitNexus content preserved
      expect(result).toContain('# AGENTS instructions');
      expect(result).toContain('Project-specific agent guidance.');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('idempotent: second run with keep marker produces byte-identical output (#1508 review F5)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-keep-idem-'));
    try {
      const claudePath = path.join(dir, 'CLAUDE.md');
      const seed = `# Project

<!-- gitnexus:start -->
<!-- gitnexus:keep -->
Indexed as **Idem** (1 symbols, 2 relationships, 3 execution flows). Custom.
<!-- gitnexus:end -->
`;
      await fs.writeFile(claudePath, seed, 'utf-8');

      const stats = { nodes: 99, edges: 100, processes: 7 };
      await generateAIContextFiles(dir, path.join(dir, '.gitnexus'), 'Idem', stats);
      const afterFirst = await fs.readFile(claudePath, 'utf-8');

      await generateAIContextFiles(dir, path.join(dir, '.gitnexus'), 'Idem', stats);
      const afterSecond = await fs.readFile(claudePath, 'utf-8');

      expect(afterSecond).toBe(afterFirst);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'CRLF keep block updates preserve endings with noStats=%s (#1508)',
    async (noStats) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-keep-crlf-'));
      try {
        const claudePath = path.join(dir, 'CLAUDE.md');
        const crlfContent =
          '# Project\r\n' +
          '\r\n' +
          '<!-- gitnexus:start -->\r\n' +
          '<!-- gitnexus:keep -->\r\n' +
          'Indexed as **CRLFOldName** (5 symbols, 6 relationships, 7 execution flows). Custom CRLF.\r\n' +
          '<!-- gitnexus:end -->\r\n';
        await fs.writeFile(claudePath, crlfContent, 'utf-8');

        const stats = { nodes: 50, edges: 60, processes: 7 };
        const generated = await generateAIContextFiles(
          dir,
          path.join(dir, '.gitnexus'),
          'CRLFTest',
          stats,
          undefined,
          { noStats, skipSkills: true },
        );

        const result = await fs.readFile(claudePath, 'utf-8');
        const statsLine = noStats
          ? 'Indexed as **CRLFTest**'
          : 'Indexed as **CRLFTest** (50 symbols, 60 relationships, 7 execution flows)';
        expect(generated.files).toContain('CLAUDE.md (updated)');
        expect(result).toBe(
          crlfContent.replace(
            'Indexed as **CRLFOldName** (5 symbols, 6 relationships, 7 execution flows)',
            statsLine,
          ),
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('noStats + keep marker: stats line drops the volatile counts (#1706)', async () => {
    // #1706: --no-stats must win in the keep-marker path too. A lean block
    // committed to git would otherwise churn the parenthetical counts on
    // every analyze, producing no-value merge conflicts between branches.
    // The parenthetical is stripped; the project name still refreshes.
    //
    // Also a regression guard (#1508 review F3): the rewritten stats line
    // MUST NOT pick up the `({target: "symbolName", direction: "upstream"})`
    // tuple from the Always Do bullet.
    //
    // Asserted for BOTH AGENTS.md and CLAUDE.md: generateAIContextFiles
    // updates them through separate upsertGitNexusSection call sites, so the
    // parity check guards against a future asymmetry between the two.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-keep-nostats-'));
    try {
      const seed = `<!-- gitnexus:start -->
<!-- gitnexus:keep -->
Indexed as **NoStatsTest** (1 symbols, 1 relationships, 1 execution flows). Custom.
<!-- gitnexus:end -->
`;
      await fs.writeFile(path.join(dir, 'CLAUDE.md'), seed, 'utf-8');
      await fs.writeFile(path.join(dir, 'AGENTS.md'), seed, 'utf-8');

      const stats = { nodes: 42, edges: 84, processes: 3 };
      await generateAIContextFiles(
        dir,
        path.join(dir, '.gitnexus'),
        'NoStatsTest',
        stats,
        undefined,
        {
          noStats: true,
        },
      );

      for (const f of ['CLAUDE.md', 'AGENTS.md']) {
        const result = await fs.readFile(path.join(dir, f), 'utf-8');
        // Stats line MUST NOT have been corrupted with the Always-Do tuple text
        expect(result, f).not.toMatch(/\(\{target:/);
        expect(result, f).not.toMatch(/direction:\s*"upstream"/);
        // The volatile counts MUST be gone — no parenthetical, no leaked numbers.
        expect(result, f).not.toContain('42 symbols');
        expect(result, f).not.toMatch(/\(\d+\s+symbols,/);
        // The count-free stats line is still present and the name refreshed.
        expect(result, f).toContain('Indexed as **NoStatsTest**');
        // Custom prose still preserved
        expect(result, f).toContain('Custom.');
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('noStats + keep marker: project name still refreshes when counts are stripped (#1706)', async () => {
    // Stripping the parenthetical must not freeze the whole line: a repo
    // rename should still propagate into the keep-section stats line, even
    // when the existing line has no parenthetical to match against.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-keep-nostats-rename-'));
    try {
      const claudePath = path.join(dir, 'CLAUDE.md');
      // Seed already in the count-free shape a prior --no-stats run produces.
      const seed = `<!-- gitnexus:start -->
<!-- gitnexus:keep -->
Indexed as **OldName**. Custom.
<!-- gitnexus:end -->
`;
      await fs.writeFile(claudePath, seed, 'utf-8');

      const stats = { nodes: 7, edges: 8, processes: 9 };
      await generateAIContextFiles(dir, path.join(dir, '.gitnexus'), 'NewName', stats, undefined, {
        noStats: true,
      });

      const result = await fs.readFile(claudePath, 'utf-8');
      expect(result).toContain('Indexed as **NewName**');
      expect(result).not.toContain('OldName');
      expect(result).not.toMatch(/\(\d+\s+symbols,/);
      expect(result).toContain('Custom.');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('noStats + keep marker: counts return when --no-stats is dropped after a count-free run (#1706)', async () => {
    // --no-stats must not be sticky: once a prior run has left the
    // keep-section line count-free, a later run WITHOUT --no-stats must
    // restore the parenthetical. The optional parenthetical in statsPattern
    // is what keeps the count-free line re-matchable.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-keep-counts-return-'));
    try {
      const claudePath = path.join(dir, 'CLAUDE.md');
      // Seed already in the count-free shape a prior --no-stats run produces.
      const seed = `<!-- gitnexus:start -->
<!-- gitnexus:keep -->
Indexed as **FreezeTest**. Custom.
<!-- gitnexus:end -->
`;
      await fs.writeFile(claudePath, seed, 'utf-8');

      const stats = { nodes: 11, edges: 22, processes: 3 };
      // No noStats option — the counts must come back.
      await generateAIContextFiles(dir, path.join(dir, '.gitnexus'), 'FreezeTest', stats);

      const result = await fs.readFile(claudePath, 'utf-8');
      expect(result).toContain(
        'Indexed as **FreezeTest** (11 symbols, 22 relationships, 3 execution flows)',
      );
      // Suffix prose after the stats line is preserved.
      expect(result).toContain('Custom.');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("returns 'preserved' (not 'updated') when keep marker is present but no stats line matches (#1508 review F1)", async () => {
    // Regression guard for the misleading-return-value bug: previously the
    // function returned 'updated' without writing when the keep-section had
    // no recognizable stats line, causing CLI output to claim files were
    // updated when they were not.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-keep-noline-'));
    try {
      const claudePath = path.join(dir, 'CLAUDE.md');
      // Custom keep-section with NO "Indexed as ..." or "indexed by GitNexus as ..." line
      const seed = `# Project

<!-- gitnexus:start -->
<!-- gitnexus:keep -->
# GitNexus block (custom, no stats line)

This block intentionally omits the standard stats line.
<!-- gitnexus:end -->
`;
      await fs.writeFile(claudePath, seed, 'utf-8');

      const stats = { nodes: 100, edges: 200, processes: 10 };
      const result = await generateAIContextFiles(
        dir,
        path.join(dir, '.gitnexus'),
        'NoLineTest',
        stats,
      );

      // The result manifest should reflect 'preserved', not 'updated'
      expect(result.files).toContain('CLAUDE.md (preserved)');
      // File on disk is unchanged
      const onDisk = await fs.readFile(claudePath, 'utf-8');
      expect(onDisk).toBe(seed);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('project name with markdown-sensitive punctuation lands intact in stats line (#1508 review F5)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-keep-punct-'));
    try {
      const claudePath = path.join(dir, 'CLAUDE.md');
      const seed = `<!-- gitnexus:start -->
<!-- gitnexus:keep -->
Indexed as **placeholder** (1 symbols, 1 relationships, 1 execution flows). Custom.
<!-- gitnexus:end -->
`;
      await fs.writeFile(claudePath, seed, 'utf-8');

      // Name with hyphens, dot, and slash — exactly what dp-web4/some-repo
      // style names look like
      const trickyName = 'dp-web4/some-repo.v2';
      const stats = { nodes: 5, edges: 10, processes: 1 };
      await generateAIContextFiles(dir, path.join(dir, '.gitnexus'), trickyName, stats);

      const result = await fs.readFile(claudePath, 'utf-8');
      // The full name appears in the bold of the stats line, intact
      expect(result).toContain(`Indexed as **${trickyName}** (5 symbols`);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // ──────────────────────────────────────────────────────────────────
  // Configurable review target and exact merge-base guidance (#243, #3509)
  // ──────────────────────────────────────────────────────────────────

  it('uses the configured branch only as a review target, never as base_ref (#243, #3509)', () => {
    const stats = { nodes: 50, edges: 100, processes: 5 };
    const develop = generateGitNexusContent('P', stats, { defaultBranch: 'develop' });
    expect(develop).toContain('target branch "develop" from its remote');
    expect(develop).toContain('compute its merge base with the reviewed HEAD');
    expect(develop).not.toContain('GitHub');
    expect(develop).not.toContain('PR base/head');
    expect(develop).not.toContain('git fetch origin');
    expect(develop).toContain('base_ref: "<merge-base SHA>"');
    expect(develop).not.toContain('base_ref: "develop"');
  });

  it('defaults the review target to main without comparing to the main tip (#243, #3509)', () => {
    const content = generateGitNexusContent('P', { nodes: 50, edges: 100, processes: 5 });
    expect(content).toContain('target branch "main" from its remote');
    expect(content).toContain('compute its merge base with the reviewed HEAD');
    expect(content).not.toContain('GitHub');
    expect(content).not.toContain('PR base/head');
    expect(content).not.toContain('git fetch origin');
    expect(content).toContain('base_ref: "<merge-base SHA>"');
    expect(content).not.toContain('base_ref: "main"');
  });

  it('references MCP tools by their registered (unprefixed) names (#2059)', () => {
    const content = generateGitNexusContent('P', { nodes: 50, edges: 100, processes: 5 });
    // The server registers tools without a `gitnexus_` prefix (see mcp/tools.ts);
    // generated instructions must use the exact callable names or agents call a
    // tool that does not exist.
    expect(content).not.toMatch(/gitnexus_(impact|query|context|detect_changes|rename|cypher)/);
    expect(content).toContain(
      'impact({target: "symbolName", direction: "upstream", repo: "<repo>"})',
    );
    expect(content).toContain('detect_changes({scope: "all", repo: "<repo>"})');
    // #2175: the generated guidance must advertise the renamed param, never the
    // legacy "query" key (Claude Code drops a tool arg named exactly "query").
    expect(content).toContain('query({search_query: "concept", repo: "<repo>"})');
    expect(content).not.toContain('query({query:');
    expect(content).toContain('context({name: "symbolName", repo: "<repo>"})');
  });

  it('JSON-escapes a markdown/quote-bearing branch so it cannot break the code span (#243)', () => {
    // A branch name with a double-quote must be JSON-escaped, not concatenated
    // raw, so it stays inside the inline code span.
    const content = generateGitNexusContent('P', { nodes: 1 }, { defaultBranch: 'we"ird' });
    expect(content).toContain('target branch "we\\"ird"');
    expect(content).toContain('--base-ref "<merge-base SHA>" --repo .');
  });

  it('a backtick branch cannot break the generated Markdown code span (#1996 P1)', () => {
    // The branch is embedded inside a backtick inline-code span; a stray
    // backtick would close it early. markdownSafeBranch strips it at the sink.
    const content = generateGitNexusContent('P', { nodes: 1 }, { defaultBranch: 'main`evil' });
    const line = content.split('\n').find((l) => l.includes('target branch'))!;
    // Even backtick count ⇒ every span is balanced (the regression line opens
    // and closes exactly one).
    expect((line.match(/`/g) || []).length % 2).toBe(0);
    expect(line).not.toContain('main`evil');
    expect(line).toContain('target branch "mainevil" from its remote');
    expect(markdownSafeBranch('a`b`c')).toBe('abc');
  });

  it('refreshBaseRefLine migrates legacy guidance and preserves the rest of the block (#1996 P2, #3509)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-baseref-'));
    try {
      // Seed a realistic block: a configured base_ref "main" plus a community
      // skill row that a prior --skills run would have written.
      const seed = `# Project

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

For regression review: \`detect_changes({scope: "compare", base_ref: "main"})\` or \`.gitnexus/run.cjs detect-changes --scope compare --base-ref "main" --repo .\`.

| Task | Read this skill file |
|------|---------------------|
| Work in the Auth area (40 symbols) | \`.claude/skills/gitnexus-area-auth/SKILL.md\` |
<!-- gitnexus:end -->
`;
      for (const f of ['AGENTS.md', 'CLAUDE.md']) {
        await fs.writeFile(path.join(dir, f), seed, 'utf-8');
      }

      const res = await refreshBaseRefLine(dir, 'develop');
      expect(res.files.sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);

      for (const f of ['AGENTS.md', 'CLAUDE.md']) {
        const after = await fs.readFile(path.join(dir, f), 'utf-8');
        expect(after).toContain('target branch "develop"');
        expect(after).toContain('compute its merge base with the reviewed HEAD');
        expect(after).toContain('target branch "develop" from its remote');
        expect(after).toContain('base_ref: "<merge-base SHA>"');
        expect(after).not.toContain('base_ref: "develop"');
        expect(after).not.toContain('base_ref: "main"');
        // The community-skill row (and everything else) is preserved.
        expect(after).toContain('.claude/skills/gitnexus-area-auth/SKILL.md');
      }

      // Idempotent: a second run with the same branch writes nothing.
      const again = await refreshBaseRefLine(dir, 'develop');
      expect(again.files).toEqual([]);

      // skipAgentsMd short-circuits entirely.
      const skipped = await refreshBaseRefLine(dir, 'master', { skipAgentsMd: true });
      expect(skipped.files).toEqual([]);
      expect(await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf-8')).toContain(
        'target branch "develop"',
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refreshBaseRefLine is a no-op when there is no generated review line or no file (#1996 P2)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-baseref-noop-'));
    try {
      // No AGENTS.md/CLAUDE.md at all → no files updated, no throw.
      expect((await refreshBaseRefLine(dir, 'develop')).files).toEqual([]);
      // A keep-style block with no base_ref line is left untouched.
      const seed = `<!-- gitnexus:start -->
<!-- gitnexus:keep -->
Indexed as **P**. Custom.
<!-- gitnexus:end -->
`;
      await fs.writeFile(path.join(dir, 'CLAUDE.md'), seed, 'utf-8');
      expect((await refreshBaseRefLine(dir, 'develop')).files).toEqual([]);
      expect(await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf-8')).toBe(seed);

      const custom = `<!-- gitnexus:start -->
Custom target branch "main" and base_ref: "main" notes.
<!-- gitnexus:end -->
`;
      await fs.writeFile(path.join(dir, 'AGENTS.md'), custom, 'utf-8');
      expect((await refreshBaseRefLine(dir, 'develop')).files).toEqual([]);
      expect(await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf-8')).toBe(custom);

      // A user-authored compare instruction is not generated migration state,
      // even though it contains the same tool call and base_ref shape.
      const compareInstruction = `<!-- gitnexus:start -->
Before release, run \`detect_changes({scope: "compare", base_ref: "main"})\` and inspect every returned flow.
<!-- gitnexus:end -->
`;
      await fs.writeFile(path.join(dir, 'CLAUDE.md'), compareInstruction, 'utf-8');
      expect((await refreshBaseRefLine(dir, 'develop')).files).toEqual([]);
      expect(await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf-8')).toBe(compareInstruction);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [legacyPathGuidance, '<path>'],
    [previousRepoGuidance, '<repo>'],
  ])(
    'refreshes the stock guidance and preserves local examples after %s',
    async (legacy, selector) => {
      const options = { defaultBranch: 'main', runnerPath: '.external-index/run.cjs' };
      const stock = generateGitNexusContent('IntendedCheckout', {}, options);
      const stockLine =
        stock.split('\n').find((line) => line.includes('fetch target branch "main"')) ?? '';
      expect(stockLine).not.toBe('');
      const retainedExamples = [
        '<!-- gitnexus:keep -->',
        '~~~markdown',
        legacyPathGuidance,
        'pass that SHA to `detect_changes({scope: "compare", base_ref: "<merge-base SHA>", repo: "ForeignCheckout"})` or `node .foreign/run.cjs detect-changes --scope compare --base-ref "<merge-base SHA>" --repo .`.',
        '> ~~~',
        'For regression review, fetch target branch "still-fenced" from its remote; compute its merge base with the reviewed HEAD and pass that SHA to `detect_changes({scope: "compare", base_ref: "<merge-base SHA>", repo: "StillFencedCheckout"})`.',
        '~~~',
        '<!--',
        'For regression review, fetch target branch "docs" from its remote; compute its merge base with the reviewed HEAD and pass that SHA to `detect_changes({scope: "compare", base_ref: "<merge-base SHA>", repo: "CommentCheckout"})`.',
        '-->',
        '> ~~~markdown',
        '> For regression review, fetch target branch "quoted" from its remote; compute its merge base with the reviewed HEAD and pass that SHA to `detect_changes({scope: "compare", base_ref: "<merge-base SHA>", repo: "QuotedCheckout"})`.',
        '> ~~~',
        '- ~~~markdown',
        '  For regression review: `detect_changes({scope: "compare", base_ref: "other"})`.',
        '  ~~~',
      ].join('\n');
      const introNote = ' Keep this adjacent note.';
      const explicit = stockLine.replace('repo: "<repo>"', 'repo: "my-other-checkout"');
      const withRetainedProse = (content: string) =>
        content
          .replace('## Always Do', () => `${retainedExamples}\n\n## Always Do`)
          .replace('<!-- gitnexus:end -->', () => `${explicit}\n\n<!-- gitnexus:end -->`);
      const seed = withRetainedProse(
        stock
          .replace(checkoutGuidance, legacy + introNote)
          .replaceAll('repo: "<repo>"', () => `repo: "${selector}"`),
      );
      const expected = withRetainedProse(
        stock
          .replace(checkoutGuidance, checkoutGuidance + introNote)
          .replace(stockLine, () => stockLine.replace('"main"', '"develop"')),
      );
      for (const [file, eol] of [
        ['AGENTS.md', '\n'],
        ['CLAUDE.md', '\r\n'],
      ] as const) {
        await fs.writeFile(path.join(tmpDir, file), seed.replaceAll('\n', eol));
      }

      expect((await refreshBaseRefLine(tmpDir, 'develop')).files.sort()).toEqual([
        'AGENTS.md',
        'CLAUDE.md',
      ]);
      for (const [file, eol] of [
        ['AGENTS.md', '\n'],
        ['CLAUDE.md', '\r\n'],
      ] as const) {
        expect(await fs.readFile(path.join(tmpDir, file), 'utf8')).toBe(
          expected.replaceAll('\n', eol),
        );
      }
      expect((await refreshBaseRefLine(tmpDir, 'develop')).files).toEqual([]);
    },
  );

  it('refreshBaseRefLine updates current merge-base guidance idempotently (#3509)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-review-target-'));
    try {
      const seed = generateGitNexusContent('P', { nodes: 1 }, { defaultBranch: 'main' });
      await fs.writeFile(path.join(dir, 'CLAUDE.md'), seed, 'utf-8');

      expect((await refreshBaseRefLine(dir, 'develop')).files).toEqual(['CLAUDE.md']);
      const after = await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf-8');
      expect(after).toContain('target branch "develop"');
      expect(after).toContain('base_ref: "<merge-base SHA>"');
      expect(after).not.toContain('base_ref: "develop"');
      expect((await refreshBaseRefLine(dir, 'develop')).files).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves a custom runner path while migrating legacy guidance (#3509)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-review-runner-'));
    try {
      const seed = `<!-- gitnexus:start -->
For regression review: \`detect_changes({scope: "compare", base_ref: "main"})\` or \`.external-index/run.cjs detect-changes --scope compare --base-ref "main" --repo .\`.
<!-- gitnexus:end -->
`;
      await fs.writeFile(path.join(dir, 'CLAUDE.md'), seed, 'utf-8');

      expect((await refreshBaseRefLine(dir, 'develop')).files).toEqual(['CLAUDE.md']);
      const after = await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf-8');
      expect(after).toContain('`.external-index/run.cjs detect-changes');
      expect(after).not.toContain('`.gitnexus/run.cjs detect-changes');
      expect(after).toContain('base_ref: "<merge-base SHA>"');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves same-line custom text after legacy guidance (#3509)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-review-suffix-'));
    try {
      const seed = `<!-- gitnexus:start -->
For regression review: \`detect_changes({scope: "compare", base_ref: "main"})\`. Always inspect src/security.ts before release.
<!-- gitnexus:end -->
`;
      await fs.writeFile(path.join(dir, 'AGENTS.md'), seed, 'utf-8');

      expect((await refreshBaseRefLine(dir, 'develop')).files).toEqual(['AGENTS.md']);
      const after = await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf-8');
      expect(after).toContain('target branch "develop"');
      expect(after).toContain('Always inspect src/security.ts before release.');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['PR GitHub `baseRefOid`/`headRefOid`', 'exact PR base/head commits from host metadata'])(
    'migrates provider-specific guidance (%s) without losing custom text',
    async (source) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-review-host-neutral-'));
      try {
        const seed =
          '<!-- gitnexus:start -->\n' +
          `Regression base: ${source}; target branch "main" via tracking remote. Fetch both; pass merge-base SHA to ` +
          '`detect_changes({scope: "compare", base_ref: "<merge-base SHA>"})`. Keep this instruction.\n' +
          '<!-- gitnexus:end -->\n';
        await fs.writeFile(path.join(dir, 'AGENTS.md'), seed, 'utf-8');
        expect((await refreshBaseRefLine(dir, 'main')).files).toEqual(['AGENTS.md']);
        const after = await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf-8');
        expect(after).toContain('fetch target branch "main" from its remote');
        expect(after).toContain('compute its merge base with the reviewed HEAD');
        expect(after).not.toContain(source);
        expect(after).toContain('Keep this instruction.');
        expect((await refreshBaseRefLine(dir, 'main')).files).toEqual([]);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('preserves same-line custom text when refreshing current guidance (#3509)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-review-current-suffix-'));
    try {
      const current = generateGitNexusContent('P', { nodes: 1, edges: 1, processes: 0 });
      const seed = current.replace(
        /(For regression review,[^\n]*\.)/,
        '$1 Always inspect src/security.ts before release.',
      );
      await fs.writeFile(path.join(dir, 'AGENTS.md'), seed, 'utf-8');

      expect((await refreshBaseRefLine(dir, 'develop')).files).toEqual(['AGENTS.md']);
      const after = await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf-8');
      expect(after).toContain('target branch "develop"');
      expect(after).toContain('compute its merge base with the reviewed HEAD');
      expect(after).toContain('Always inspect src/security.ts before release.');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps MCP-only legacy guidance MCP-only and migrates the compact shape (#3509)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-review-mcp-only-'));
    try {
      const prose = `<!-- gitnexus:start -->
For regression review: \`detect_changes({scope: "compare", base_ref: "main"})\`.
<!-- gitnexus:end -->
`;
      await fs.writeFile(path.join(dir, 'AGENTS.md'), prose, 'utf-8');
      expect((await refreshBaseRefLine(dir, 'develop')).files).toEqual(['AGENTS.md']);
      const afterProse = await fs.readFile(path.join(dir, 'AGENTS.md'), 'utf-8');
      expect(afterProse).toContain('target branch "develop"');
      expect(afterProse).not.toContain('.gitnexus/run.cjs');
      await fs.rm(path.join(dir, 'AGENTS.md'));

      const compact = `<!-- gitnexus:start -->
- run detect_changes({scope: "compare", base_ref: "main"})
<!-- gitnexus:end -->
`;
      await fs.writeFile(path.join(dir, 'CLAUDE.md'), compact, 'utf-8');
      expect((await refreshBaseRefLine(dir, 'release')).files).toEqual(['CLAUDE.md']);
      const afterCompact = await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf-8');
      expect(afterCompact).toContain('target branch "release"');
      expect(afterCompact).toContain('merge-base SHA');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('threads defaultBranch through generateAIContextFiles into AGENTS.md and CLAUDE.md (#243)', async () => {
    const subDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-default-branch-'));
    const subStorage = path.join(subDir, '.gitnexus');
    await fs.mkdir(subStorage, { recursive: true });
    try {
      const stats = { nodes: 50, edges: 100, processes: 5 };
      await generateAIContextFiles(subDir, subStorage, 'P', stats, undefined, {
        defaultBranch: 'release/1.0',
      });
      for (const f of ['CLAUDE.md', 'AGENTS.md']) {
        const content = await fs.readFile(path.join(subDir, f), 'utf-8');
        expect(content).toContain('target branch "release/1.0"');
        expect(content).toContain('base_ref: "<merge-base SHA>"');
        expect(content).not.toContain('base_ref: "release/1.0"');
      }
    } finally {
      await fs.rm(subDir, { recursive: true, force: true });
    }
  });
});

// AGENTS.md and CLAUDE.md are the agent guides teams commit, so a rewrite whose
// only delta is the volatile counts dirties a tracked file on every reindex
// (#2907). These assert the write is skipped for a count-only delta and still
// happens for every material one.
describe('count-only reindex does not churn the committed block (#2907)', () => {
  let dir: string;
  let storage: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-2907-'));
    storage = path.join(dir, '.gitnexus');
    await fs.mkdir(storage, { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const read = (file: string): Promise<string> => fs.readFile(path.join(dir, file), 'utf-8');

  it('creates the file with a trailing newline so the next analyze has nothing to append', async () => {
    await generateAIContextFiles(dir, storage, 'P', { nodes: 10, edges: 20, processes: 3 });
    expect(await read('CLAUDE.md')).toMatch(/<!-- gitnexus:end -->\n$/);
    expect(await read('AGENTS.md')).toMatch(/<!-- gitnexus:end -->\n$/);
  });

  it('leaves both files byte-identical when only the counts moved', async () => {
    const before = { claude: await read('CLAUDE.md'), agents: await read('AGENTS.md') };

    const result = await generateAIContextFiles(dir, storage, 'P', {
      nodes: 999999,
      edges: 888888,
      processes: 777,
    });

    expect(await read('CLAUDE.md')).toBe(before.claude);
    expect(await read('AGENTS.md')).toBe(before.agents);
    expect(result.files).toContain('CLAUDE.md (preserved)');
    expect(result.files).toContain('AGENTS.md (preserved)');
    // The counts the block was created with are the ones still on disk.
    expect(before.claude).toContain('(10 symbols, 20 relationships, 3 execution flows)');
  });

  it('still rewrites when something other than the counts changed', async () => {
    const result = await generateAIContextFiles(dir, storage, 'RenamedProject', {
      nodes: 10,
      edges: 20,
      processes: 3,
    });

    expect(result.files).toContain('CLAUDE.md (updated)');
    expect(await read('CLAUDE.md')).toContain('**RenamedProject**');
  });

  it('still applies --no-stats to an already-injected block', async () => {
    const result = await generateAIContextFiles(
      dir,
      storage,
      'RenamedProject',
      { nodes: 10, edges: 20, processes: 3 },
      undefined,
      { noStats: true },
    );

    expect(result.files).toContain('CLAUDE.md (updated)');
    const content = await read('CLAUDE.md');
    expect(content).toContain('indexed by GitNexus as **RenamedProject**.');
    expect(content).not.toContain('(10 symbols, 20 relationships, 3 execution flows)');
  });
});

// The `alreadyUpToDate` fast path returns before generateAIContextFiles, so
// `--no-stats` used to be a no-op on any repo that was already indexed (#3618).
// These cover the surgical in-place refresh that fast path now runs instead.
describe('refreshStatsLine takes --no-stats on an up-to-date index (#3618)', () => {
  const STATS = { files: 3, nodes: 493905, edges: 698316, processes: 300 };

  async function seed(files: string[], body: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-statsline-'));
    for (const f of files) await fs.writeFile(path.join(dir, f), body, 'utf-8');
    return dir;
  }

  async function read(dir: string, name: string): Promise<string> {
    return fs.readFile(path.join(dir, name), 'utf-8');
  }

  it.each(['AGENTS.md', 'CLAUDE.md'] as const)(
    'refreshes only the selected %s on explicit analyze',
    async (instructionFile) => {
      const original =
        '# Custom\r\n<!-- gitnexus:start -->\r\nIndexed as **my-repo** (1 symbols, 2 relationships, 3 execution flows).\r\n<!-- gitnexus:end -->\r\n';
      const dir = await seed(['AGENTS.md', 'CLAUDE.md'], original);
      try {
        const options = { instructionFile, refreshCounts: true };
        expect((await refreshStatsLine(dir, STATS, options)).files).toEqual([instructionFile]);
        expect(await read(dir, instructionFile)).toBe(
          original.replace(
            '1 symbols, 2 relationships, 3 execution flows',
            '493905 symbols, 698316 relationships, 300 execution flows',
          ),
        );
        const other = instructionFile === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
        await generateAIContextFiles(
          dir,
          path.join(dir, '.gitnexus'),
          'my-repo',
          { ...STATS, nodes: 42 },
          undefined,
          options,
        );
        expect(await read(dir, instructionFile)).toContain('42 symbols');
        expect(await read(dir, other)).toBe(original);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('drops the counts and per-skill counts, preserving the rest of the block', async () => {
    const dir = await seed(
      ['AGENTS.md', 'CLAUDE.md'],
      `# Project

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **my-repo** (493905 symbols, 698316 relationships, 300 execution flows). MCP tools.

| Task | Read this skill file |
|------|---------------------|
| Work in the Auth area (40 symbols) | \`.claude/skills/gitnexus-area-auth/SKILL.md\` |
<!-- gitnexus:end -->
`,
    );
    try {
      const res = await refreshStatsLine(dir, STATS, { noStats: true });
      expect(res.files.sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
      for (const f of ['AGENTS.md', 'CLAUDE.md']) {
        const after = await read(dir, f);
        expect(after).toContain('This project is indexed by GitNexus as **my-repo**. MCP tools.');
        expect(after).not.toContain('493905 symbols');
        // Trimmed block shape (#3800) is refreshed too.
        expect(after).toContain('| Work in the Auth area | `.claude/skills/');
        // Everything else, incl. community rows and same-line text, survives.
        expect(after).toContain('.claude/skills/gitnexus-area-auth/SKILL.md');
        expect(after.startsWith('# Project\n')).toBe(true);
      }

      // Idempotent: nothing left to omit.
      expect((await refreshStatsLine(dir, STATS, { noStats: true })).files).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('restores the counts when --no-stats is dropped again (#1706)', async () => {
    const dir = await seed(
      ['AGENTS.md'],
      `<!-- gitnexus:start -->
Indexed as **my-repo**. Custom sentence.
<!-- gitnexus:end -->
`,
    );
    try {
      expect((await refreshStatsLine(dir, STATS)).files).toEqual(['AGENTS.md']);
      expect(await read(dir, 'AGENTS.md')).toContain(
        'Indexed as **my-repo** (493905 symbols, 698316 relationships, 300 execution flows). Custom sentence.',
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('leaves stale counts alone so an up-to-date run never churns them (#2907)', async () => {
    const dir = await seed(
      ['AGENTS.md'],
      `<!-- gitnexus:start -->
This project is indexed by GitNexus as **my-repo** (1 symbols, 2 relationships, 3 execution flows).
<!-- gitnexus:end -->
`,
    );
    try {
      const before = await read(dir, 'AGENTS.md');
      expect((await refreshStatsLine(dir, STATS)).files).toEqual([]);
      expect(await read(dir, 'AGENTS.md')).toBe(before);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['verbose LF', 'This project is indexed by GitNexus as', '\n', ' '],
    ['compact CRLF', 'Indexed as', '\r\n', '\r\n'],
  ])(
    'handles wrapped counts in a %s block without duplicating them',
    async (_label, prefix, eol, gap) => {
      const counts = `${gap}(1 symbols,${eol}2 relationships, 3 execution${eol}flows)`;
      const before = [
        '# User instructions',
        '<!-- gitnexus:start -->',
        `${prefix} **my-repo**${counts}. Custom sentence.`,
        '<!-- gitnexus:end -->',
        '# User footer',
        '',
      ].join(eol);
      const dir = await seed(['AGENTS.md', 'CLAUDE.md'], before);
      try {
        expect((await refreshStatsLine(dir, STATS)).files).toEqual([]);
        for (const name of ['AGENTS.md', 'CLAUDE.md']) {
          expect(await read(dir, name)).toBe(before);
        }
        expect((await refreshStatsLine(dir, STATS, { noStats: true })).files).toEqual([
          'AGENTS.md',
          'CLAUDE.md',
        ]);
        for (const name of ['AGENTS.md', 'CLAUDE.md']) {
          expect(await read(dir, name)).toBe(before.replace(counts, ''));
        }
        expect((await refreshStatsLine(dir, STATS, { noStats: true })).files).toEqual([]);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('leaves an unrecognized parenthetical alone', async () => {
    const before = `<!-- gitnexus:start -->\nIndexed as **my-repo** (TypeScript monorepo).\n<!-- gitnexus:end -->\n`;
    const dir = await seed(['AGENTS.md'], before);
    try {
      expect((await refreshStatsLine(dir, STATS)).files).toEqual([]);
      expect((await refreshStatsLine(dir, STATS, { noStats: true })).files).toEqual([]);
      expect(await read(dir, 'AGENTS.md')).toBe(before);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('drops skill counts from aligned Markdown rows while preserving padding and links', async () => {
    const before = `<!-- gitnexus:start -->
Indexed as **my-repo** (1 symbols, 2 relationships, 3 execution flows).
| Task                                      | Read this skill file                       |
| ----------------------------------------- | ------------------------------------------ |
| Work in the Auth area (40 symbols)         | \`.claude/skills/gitnexus-area-auth/SKILL.md\` |
| Work in the API area (20 symbols)\t\t| \`.claude/skills/gitnexus-area-api/SKILL.md\` |
<!-- gitnexus:end -->
`;
    const dir = await seed(['AGENTS.md', 'CLAUDE.md'], before);
    try {
      expect((await refreshStatsLine(dir, STATS)).files).toEqual([]);
      await refreshStatsLine(dir, STATS, { noStats: true });
      const expected = before
        .replace(' (1 symbols, 2 relationships, 3 execution flows)', '')
        .replace(' (40 symbols)', '')
        .replace(' (20 symbols)', '');
      for (const name of ['AGENTS.md', 'CLAUDE.md']) {
        expect(await read(dir, name)).toBe(expected);
      }
      expect((await refreshStatsLine(dir, STATS, { noStats: true })).files).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('honors skipAgentsMd for both AGENTS.md and CLAUDE.md', async () => {
    const before = `<!-- gitnexus:start -->\nIndexed as **my-repo** (1 symbols, 2 relationships, 3 execution flows).\n<!-- gitnexus:end -->\n`;
    const dir = await seed(['AGENTS.md', 'CLAUDE.md'], before);
    try {
      expect(
        (await refreshStatsLine(dir, STATS, { noStats: true, skipAgentsMd: true })).files,
      ).toEqual([]);
      for (const name of ['AGENTS.md', 'CLAUDE.md']) {
        expect(await read(dir, name)).toBe(before);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('is a no-op without files, a block, or usable stats', async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-statsline-none-'));
    try {
      expect((await refreshStatsLine(empty, STATS, { noStats: true })).files).toEqual([]);
      await fs.writeFile(path.join(empty, 'AGENTS.md'), '# no block here\n', 'utf-8');
      expect((await refreshStatsLine(empty, STATS, { noStats: true })).files).toEqual([]);
    } finally {
      await fs.rm(empty, { recursive: true, force: true });
    }

    // A count-free block with no recorded stats must not be restored to zeros.
    const dir = await seed(
      ['AGENTS.md'],
      `<!-- gitnexus:start -->
This project is indexed by GitNexus as **my-repo**.
<!-- gitnexus:end -->
`,
    );
    try {
      expect((await refreshStatsLine(dir, {})).files).toEqual([]);
      expect((await refreshStatsLine(dir, STATS, { skipAgentsMd: true })).files).toEqual([]);
      expect(await read(dir, 'AGENTS.md')).not.toContain('(0 symbols');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('--no-stats drops the per-cluster symbol counts too (#2907)', () => {
  const stats = { nodes: 10, edges: 20, processes: 3 };
  const skills = [{ label: 'ingestion', name: 'p-ingestion', symbolCount: 120, fileCount: 10 }];

  it('omits the count under --no-stats and keeps it otherwise', () => {
    const lean = generateGitNexusContent('P', stats, { generatedSkills: skills, noStats: true });
    const full = generateGitNexusContent('P', stats, { generatedSkills: skills });

    expect(lean).toContain(
      '| Work in the ingestion area | `.claude/skills/p-ingestion/SKILL.md` |',
    );
    expect(lean).not.toContain('(120 symbols)');
    expect(full).toContain(
      '| Work in the ingestion area (120 symbols) | `.claude/skills/p-ingestion/SKILL.md` |',
    );
  });
});

describe('keep-marker blocks follow the same count-only rule (#2907)', () => {
  const seed = (name: string, counts: string): string => `# Guide

<!-- gitnexus:start -->
<!-- gitnexus:keep -->
Indexed as **${name}**${counts}. Lean block.
<!-- gitnexus:end -->
`;

  it('preserves on a count-only delta and updates on a rename', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-2907-keep-'));
    const storage = path.join(dir, '.gitnexus');
    await fs.mkdir(storage, { recursive: true });
    try {
      const original = seed('P', ' (10 symbols, 20 relationships, 3 execution flows)');
      await fs.writeFile(path.join(dir, 'CLAUDE.md'), original, 'utf-8');
      await fs.writeFile(path.join(dir, 'AGENTS.md'), original, 'utf-8');

      const preserved = await generateAIContextFiles(dir, storage, 'P', {
        nodes: 55,
        edges: 66,
        processes: 7,
      });
      expect(preserved.files).toContain('CLAUDE.md (preserved)');
      expect(await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf-8')).toBe(original);

      const renamed = await generateAIContextFiles(dir, storage, 'Q', {
        nodes: 55,
        edges: 66,
        processes: 7,
      });
      expect(renamed.files).toContain('CLAUDE.md (updated)');
      expect(await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf-8')).toContain(
        'Indexed as **Q** (55 symbols, 66 relationships, 7 execution flows). Lean block.',
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the custom parenthetical when the project name changes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-keep-note-'));
    try {
      await fs.writeFile(path.join(dir, 'CLAUDE.md'), seed('Old', ' (preview)'));
      await generateAIContextFiles(dir, path.join(dir, '.gitnexus'), 'New', {
        nodes: 12,
        edges: 20,
        processes: 3,
      });
      expect(await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf8')).toBe(
        seed('New', ' (preview)'),
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves the existing stats-line prefix when updating a keep marker', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-keep-prefix-'));
    const storage = path.join(dir, '.gitnexus');
    try {
      await fs.mkdir(storage, { recursive: true });
      const original = `# Guide

<!-- gitnexus:start -->
<!-- gitnexus:keep -->
indexed by GitNexus as **OldName** (10 symbols, 20 relationships, 3 execution flows). Custom.
<!-- gitnexus:end -->
`;
      await fs.writeFile(path.join(dir, 'CLAUDE.md'), original, 'utf-8');

      const result = await generateAIContextFiles(dir, storage, 'Repo$1Name', {
        nodes: 55,
        edges: 66,
        processes: 7,
      });

      expect(result.files).toContain('CLAUDE.md (updated)');
      expect(await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf-8')).toContain(
        'indexed by GitNexus as **Repo$1Name** (55 symbols, 66 relationships, 7 execution flows). Custom.',
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('block heading levels follow the file (#2774)', () => {
  const stats = { nodes: 10, edges: 20, processes: 3 };

  async function withRepo(run: (dir: string, storage: string) => Promise<void>) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-2774-'));
    const storage = path.join(dir, '.gitnexus');
    await fs.mkdir(storage, { recursive: true });
    try {
      await run(dir, storage);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  /** ATX heading lines outside fenced code, as `level text`. */
  const headings = (content: string): string[] => {
    const out: string[] = [];
    let inFence = false;
    for (const line of content.split(/\r?\n/)) {
      if (/^```/.test(line)) inFence = !inFence;
      const match = !inFence && /^(#{1,6}) (.*)$/.exec(line);
      if (match) out.push(`${match[1].length} ${match[2]}`);
    }
    return out;
  };
  const levelOne = (content: string) => headings(content).filter((h) => h.startsWith('1 '));

  it('keeps the level-1 title in a file GitNexus creates', async () => {
    await withRepo(async (dir, storage) => {
      await generateAIContextFiles(dir, storage, 'P', stats);

      const content = await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf-8');
      expect(content.startsWith('<!-- gitnexus:start -->\n# GitNexus — Code Intelligence\n')).toBe(
        true,
      );
      expect(headings(content)).toContain('2 Always Do');
    });
  });

  it('nests the block under a file that already has a title', async () => {
    await withRepo(async (dir, storage) => {
      const file = path.join(dir, 'CLAUDE.md');
      await fs.writeFile(file, '# CLAUDE.md\n\n## Project Overview\n\nNotes.\n', 'utf-8');

      await generateAIContextFiles(dir, storage, 'P', stats);

      const content = await fs.readFile(file, 'utf-8');
      expect(levelOne(content)).toEqual(['1 CLAUDE.md']);
      expect(headings(content)).toEqual([
        '1 CLAUDE.md',
        '2 Project Overview',
        '2 GitNexus — Code Intelligence',
        '3 Always Do',
        '3 Never Do',
        '3 Resources',
        '3 CLI',
      ]);
    });
  });

  it('nests a block an earlier version wrote at level 1, once', async () => {
    await withRepo(async (dir, storage) => {
      // A block-only file is what earlier versions created; putting a title
      // above it gives the two-H1 file the issue reports.
      await generateAIContextFiles(dir, storage, 'P', stats);
      const file = path.join(dir, 'AGENTS.md');
      const legacy = '# AGENTS.md\n\n' + (await fs.readFile(file, 'utf-8'));
      await fs.writeFile(file, legacy, 'utf-8');
      expect(levelOne(legacy)).toHaveLength(2);

      const first = await generateAIContextFiles(dir, storage, 'P', stats);
      const migrated = await fs.readFile(file, 'utf-8');
      expect(first.files).toContain('AGENTS.md (updated)');
      expect(levelOne(migrated)).toEqual(['1 AGENTS.md']);
      expect(migrated).toContain('\n## GitNexus — Code Intelligence\n');

      const second = await generateAIContextFiles(dir, storage, 'P', stats);
      expect(second.files).toContain('AGENTS.md (preserved)');
      expect(await fs.readFile(file, 'utf-8')).toBe(migrated);
    });
  });

  it('nests a block when the only title sits below it', async () => {
    await withRepo(async (dir, storage) => {
      await generateAIContextFiles(dir, storage, 'P', stats);
      const file = path.join(dir, 'AGENTS.md');
      await fs.appendFile(file, '\n# Appendix\n', 'utf-8');

      const result = await generateAIContextFiles(dir, storage, 'P', stats);

      expect(result.files).toContain('AGENTS.md (updated)');
      expect(await fs.readFile(file, 'utf-8')).toContain(
        '<!-- gitnexus:start -->\n## GitNexus — Code Intelligence\n',
      );
    });
  });

  it('leaves a block-only file at level 1 without rewriting it', async () => {
    await withRepo(async (dir, storage) => {
      await generateAIContextFiles(dir, storage, 'P', stats);
      const file = path.join(dir, 'CLAUDE.md');
      const created = await fs.readFile(file, 'utf-8');

      const result = await generateAIContextFiles(dir, storage, 'P', stats);

      expect(result.files).toContain('CLAUDE.md (preserved)');
      expect(await fs.readFile(file, 'utf-8')).toBe(created);
    });
  });

  it('treats a setext title as the file title', async () => {
    await withRepo(async (dir, storage) => {
      const file = path.join(dir, 'CLAUDE.md');
      await fs.writeFile(file, 'Project Guide\n=============\n\nNotes.\n', 'utf-8');

      await generateAIContextFiles(dir, storage, 'P', stats);

      const content = await fs.readFile(file, 'utf-8');
      expect(levelOne(content)).toEqual([]);
      expect(headings(content)).toContain('2 GitNexus — Code Intelligence');
    });
  });

  it('does not take a # line inside fenced code for a title', async () => {
    await withRepo(async (dir, storage) => {
      const file = path.join(dir, 'CLAUDE.md');
      await fs.writeFile(file, 'Notes.\n\n```sh\n# install\nnpm ci\n```\n', 'utf-8');

      await generateAIContextFiles(dir, storage, 'P', stats);

      const content = await fs.readFile(file, 'utf-8');
      expect(levelOne(content)).toEqual(['1 GitNexus — Code Intelligence']);
    });
  });

  it.each([
    ['an HTML comment with an ATX heading', '<!--\n# Example\n-->\n'],
    ['an HTML comment with a setext heading', '<!--\nExample\n=======\n-->\n'],
    ['YAML front matter', '---\nexample: |\n  # Example\n---\n'],
    ['a tilde fence', '~~~md\n# Example\n~~~\n'],
    ['a longer backtick fence', '````md\n```\n# Example\n````\n'],
    ['a fence with a false closing line', '```md\n``` text\n# Example\n```\n'],
    ['an ATX subheading followed by equals signs', '## Details\n===\n'],
    ['a four-space-indented # line', 'Notes.\n\n    # Example\n'],
    ['equals signs after a blank line', 'Notes.\n\n===\n'],
    ['an indented fence', 'Notes.\n\n  ```sh\n# Example\n  ```\n'],
    ['a fence closed by the other fence character', 'Notes.\n\n```\n~~~\n# Example\n```\n'],
    ['an indented HTML comment', 'Notes.\n\n  <!--\n# Example\n-->\n'],
    ['equals signs under a thematic break', '---\n===\n'],
    ['equals signs under a list item', '- item\n===\n'],
    ['equals signs under a block quote', '> quote\n===\n'],
    ['a fence opened on a list item line', '- ```sh\n  # Example\n  ```\n- Next.\n'],
  ])('does not nest under %s', async (_name, original) => {
    await withRepo(async (dir, storage) => {
      for (const name of ['CLAUDE.md', 'AGENTS.md']) {
        await fs.writeFile(path.join(dir, name), original, 'utf-8');
      }

      await generateAIContextFiles(dir, storage, 'P', stats);

      for (const name of ['CLAUDE.md', 'AGENTS.md']) {
        const content = await fs.readFile(path.join(dir, name), 'utf-8');
        expect(content.startsWith(original)).toBe(true);
        expect(content).toContain('<!-- gitnexus:start -->\n# GitNexus — Code Intelligence\n');
      }
    });
  });

  it.each([
    ['an invalid backtick fence opener', '```example`\n\n# Guide\n'],
    ['an unclosed front matter delimiter', '---\n# Guide\n...\n'],
    ['a comment containing fence delimiters', '<!--\n```md\n-->\n\n# Guide\n'],
    ['a code sample containing a comment opener', '```html\n<!--\n```\n\n# Guide\n'],
    ['YAML front matter containing fence delimiters', '---\nexample: |\n  ```md\n---\n\n# Guide\n'],
    ['a UTF-8 byte-order mark', '\uFEFF# Guide\n'],
    ['a setext title starting with a literal hash', '#Guide\n======\n'],
    ['a lone hash', '#\n'],
    ['a tab after the hash', '#\tGuide\n'],
    ['a fence left open inside a list item', '- ```sh\n  npm ci\n\n# Guide\n'],
  ])('recognizes a title after %s', async (_name, original) => {
    await withRepo(async (dir, storage) => {
      const file = path.join(dir, 'CLAUDE.md');
      await fs.writeFile(file, original, 'utf-8');

      await generateAIContextFiles(dir, storage, 'P', stats);

      const content = await fs.readFile(file, 'utf-8');
      expect(content).toContain('<!-- gitnexus:start -->\n## GitNexus — Code Intelligence\n');
      const repeated = await generateAIContextFiles(dir, storage, 'P', stats);
      expect(repeated.files).toContain('CLAUDE.md (preserved)');
      expect(await fs.readFile(file, 'utf-8')).toBe(content);
    });
  });

  it('preserves a nested block when only the counts change', async () => {
    await withRepo(async (dir, storage) => {
      const file = path.join(dir, 'AGENTS.md');
      await fs.writeFile(file, '# Guide\n', 'utf-8');
      await generateAIContextFiles(dir, storage, 'P', stats);
      const original = await fs.readFile(file, 'utf-8');

      const result = await generateAIContextFiles(dir, storage, 'P', {
        nodes: 100,
        edges: 200,
        processes: 30,
      });

      expect(original).toContain('\n## GitNexus — Code Intelligence\n');
      expect(result.files).toContain('AGENTS.md (preserved)');
      expect(await fs.readFile(file, 'utf-8')).toBe(original);
    });
  });

  it.each([false, true])(
    'changes only the counts during explicit analysis (keep=%s)',
    async (keep) => {
      await withRepo(async (dir, storage) => {
        const file = path.join(dir, 'CLAUDE.md');
        const options = { refreshCounts: true, instructionFile: 'CLAUDE.md' as const };
        await generateAIContextFiles(dir, storage, 'P', stats, undefined, options);
        const block = (await fs.readFile(file, 'utf8')).trimEnd();
        const original =
          '    npm ci\n\n' +
          (keep
            ? block.replace(
                '<!-- gitnexus:start -->',
                '<!-- gitnexus:start -->\n<!-- gitnexus:keep -->',
              )
            : block) +
          '\n\nNotes.  \n\n';
        await fs.writeFile(file, original);
        await generateAIContextFiles(
          dir,
          storage,
          'P',
          { ...stats, nodes: 91 },
          undefined,
          options,
        );
        expect(await fs.readFile(file, 'utf8')).toBe(
          original.replace(stats.nodes + ' symbols', '91 symbols'),
        );
      });
    },
  );

  it('retains each file’s community skills until a fresh inventory replaces them', async () => {
    await withRepo(async (dir, storage) => {
      const options = { skipSkills: true, refreshCounts: true };
      const skills = [{ name: 'gitnexus-area-auth', label: 'Auth', symbolCount: 40, fileCount: 2 }];
      await generateAIContextFiles(dir, storage, 'P', stats, skills, {
        ...options,
        instructionFile: 'AGENTS.md',
      });
      const agents = path.join(dir, 'AGENTS.md');
      const claude = path.join(dir, 'CLAUDE.md');
      const original = await fs.readFile(agents, 'utf8');
      const fresh = { ...stats, nodes: 91 };
      await generateAIContextFiles(dir, storage, 'P', fresh, undefined, options);
      expect(await fs.readFile(agents, 'utf8')).toBe(
        original.replace(stats.nodes + ' symbols', '91 symbols'),
      );
      expect(await fs.readFile(claude, 'utf8')).not.toContain('gitnexus-area-auth');

      await generateAIContextFiles(dir, storage, 'P', fresh, undefined, {
        ...options,
        noStats: true,
      });
      expect(await fs.readFile(agents, 'utf8')).toContain(
        '| Work in the Auth area | `.claude/skills/gitnexus-area-auth/SKILL.md` |',
      );
      await generateAIContextFiles(dir, storage, 'P', fresh, [], options);
      expect(await fs.readFile(agents, 'utf8')).not.toContain('## CLI');
    });
  });

  it('nests the block in a CRLF file with a title and keeps CRLF', async () => {
    await withRepo(async (dir, storage) => {
      const file = path.join(dir, 'CLAUDE.md');
      await fs.writeFile(file, '# Guide\r\n\r\nNotes.\r\n', 'utf-8');

      await generateAIContextFiles(dir, storage, 'P', stats);

      const content = await fs.readFile(file, 'utf-8');
      expect(content).toContain('\r\n## GitNexus — Code Intelligence\r\n');
      expect(content.replace(/\r\n/g, '').includes('\n')).toBe(false);
    });
  });

  it('leaves a keep-marker block as the user wrote it', async () => {
    await withRepo(async (dir, storage) => {
      const file = path.join(dir, 'CLAUDE.md');
      const original = `# Guide

<!-- gitnexus:start -->
<!-- gitnexus:keep -->
# Code graph
indexed by GitNexus as **P** (10 symbols, 20 relationships, 3 execution flows).
<!-- gitnexus:end -->
`;
      await fs.writeFile(file, original, 'utf-8');

      await generateAIContextFiles(dir, storage, 'P', stats);

      expect(await fs.readFile(file, 'utf-8')).toBe(original);
    });
  });

  it('nests under a front-matter title, which MD025 counts as the file title', async () => {
    await withRepo(async (dir, storage) => {
      const file = path.join(dir, 'CLAUDE.md');
      await fs.writeFile(file, '---\ntitle: Guide\n---\n\n## Overview\n\nNotes.\n', 'utf-8');

      await generateAIContextFiles(dir, storage, 'P', stats);

      const content = await fs.readFile(file, 'utf-8');
      expect(content).toContain('<!-- gitnexus:start -->\n## GitNexus — Code Intelligence\n');
      expect(levelOne(content)).toEqual([]);
      const repeated = await generateAIContextFiles(dir, storage, 'P', stats);
      expect(repeated.files).toContain('CLAUDE.md (preserved)');
      expect(await fs.readFile(file, 'utf-8')).toBe(content);
    });
  });

  // The writer trims the file, which can change what its first lines are. The
  // level is chosen for the text as written, so the next run agrees with it.
  it.each([
    ['a blank line before front matter', '\n---\nname: x\n# yaml comment\n---\n\nNotes.\n', '#'],
    ['an indented first line', '    # install deps\n    npm ci\n\nNotes.\n', '##'],
  ])('settles the heading level in one write for %s', async (_name, original, level) => {
    await withRepo(async (dir, storage) => {
      const file = path.join(dir, 'CLAUDE.md');
      await fs.writeFile(file, original, 'utf-8');

      const first = await generateAIContextFiles(dir, storage, 'P', stats);
      const written = await fs.readFile(file, 'utf-8');
      const second = await generateAIContextFiles(dir, storage, 'P', stats);

      expect(first.files).toContain('CLAUDE.md (appended)');
      expect(written).toContain(`<!-- gitnexus:start -->\n${level} GitNexus — Code Intelligence\n`);
      expect(second.files).toContain('CLAUDE.md (preserved)');
      expect(await fs.readFile(file, 'utf-8')).toBe(written);
    });
  });

  it('keeps an existing block when blank lines precede front matter', async () => {
    await withRepo(async (dir, storage) => {
      const file = path.join(dir, 'CLAUDE.md');
      await fs.writeFile(file, '---\nname: x\n# yaml comment\n---\n\nNotes.\n', 'utf-8');
      await generateAIContextFiles(dir, storage, 'P', stats);
      const padded = '\n' + (await fs.readFile(file, 'utf-8'));
      await fs.writeFile(file, padded, 'utf-8');

      const result = await generateAIContextFiles(dir, storage, 'P', stats);

      expect(result.files).toContain('CLAUDE.md (preserved)');
      expect(await fs.readFile(file, 'utf-8')).toBe(padded);
    });
  });

  // Nesting shifts every block line that starts with `#`, so the template must
  // not gain one that is not a heading (a `# comment` in a fenced example).
  it('starts no block line with # other than its headings', () => {
    const block = generateGitNexusContent('P', stats, {
      generatedSkills: [{ name: 'auth', label: 'Auth', symbolCount: 5, fileCount: 2 }],
      groupNames: ['platform'],
      hasPdg: true,
      hasSpringActuator: true,
    });

    expect(block.split('\n').filter((line) => line.startsWith('#'))).toEqual([
      '# GitNexus — Code Intelligence',
      '## Always Do',
      '## Never Do',
      '## Resources',
      '## Cross-Repo Groups',
      '## CLI',
    ]);
  });
});
