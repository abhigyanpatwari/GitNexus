/**
 * The complete request the wiki generator hands the provider must fit the
 * configured window (#4200 review): the user prompt, the system prompt and the
 * completion reserve together, including when a reference block alone is
 * larger than the room left, when the text is CJK, and at the smallest window
 * the configuration accepts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WikiGenerator, type ModuleTreeNode } from '../../src/core/wiki/generator.js';
import type { LLMConfig } from '../../src/core/wiki/llm-client.js';
import { fillTemplate, formatCallEdges } from '../../src/core/wiki/prompts.js';
import {
  TRUNCATION_NOTICE,
  estimateTokensSafe,
  minContextWindow,
  promptTokenBudget,
} from '../../src/core/wiki/prompt-budget.js';

const {
  callLLMMock,
  getIntraModuleCallEdgesMock,
  getProcessesForFilesMock,
  getInterModuleEdgesForOverviewMock,
  getAllProcessesMock,
} = vi.hoisted(() => ({
  callLLMMock: vi.fn(),
  getIntraModuleCallEdgesMock: vi.fn(),
  getProcessesForFilesMock: vi.fn(),
  getInterModuleEdgesForOverviewMock: vi.fn(),
  getAllProcessesMock: vi.fn(),
}));

vi.mock('../../src/core/wiki/graph-queries.js', () => ({
  initWikiDb: vi.fn().mockResolvedValue(undefined),
  closeWikiDb: vi.fn().mockResolvedValue(undefined),
  touchWikiDb: vi.fn(),
  pinWikiDb: vi.fn(() => vi.fn()),
  getFilesWithExports: vi.fn().mockResolvedValue([]),
  getAllFiles: vi.fn().mockResolvedValue([]),
  getIntraModuleCallEdges: getIntraModuleCallEdgesMock,
  getInterModuleCallEdges: vi.fn().mockResolvedValue({ incoming: [], outgoing: [] }),
  getProcessesForFiles: getProcessesForFilesMock,
  getAllProcesses: getAllProcessesMock,
  getInterModuleEdgesForOverview: getInterModuleEdgesForOverviewMock,
}));

vi.mock('../../src/core/wiki/llm-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/wiki/llm-client.js')>()),
  callLLM: callLLMMock,
}));

const MODULES = 40;
let repo: string;
let wikiDir: string;

/** 200 module-to-module edges with long names, strongest first. */
const edges = Array.from({ length: 200 }, (_, i) => ({
  from: `packages/service-${i}/src/handlers/very-long-module-name-${i}`,
  to: `packages/service-${i + 1}/src/handlers/very-long-module-name-${i + 1}`,
  count: 1000 - i,
}));

const tree: ModuleTreeNode[] = Array.from({ length: MODULES }, (_, i) => ({
  name: `Module ${i}`,
  slug: `module-${i}`,
  files: [`src/m${i}.ts`],
}));

function generator(contextWindow: number, maxTokens: number, lang?: string): WikiGenerator {
  const config: LLMConfig = {
    apiKey: 'test-key',
    baseUrl: 'https://test.local',
    model: 'test-model',
    maxTokens,
    contextWindow,
    temperature: 0,
    provider: 'openai',
  };
  return new WikiGenerator(repo, path.join(repo, '.gitnexus'), '/dummy/lbug', config, { lang });
}

/**
 * Tokens measured without the estimator under test: a token per UTF-8 byte
 * outside ASCII, which no byte-level tokenizer exceeds (cl100k spends 2-3 on
 * less common CJK characters), and ASCII at three characters per token.
 */
function measuredTokens(text: string): number {
  let ascii = 0;
  for (const ch of text) if (ch.charCodeAt(0) < 0x80) ascii++;
  return Math.ceil((ascii + 3 * (Buffer.byteLength(text) - ascii)) / 3);
}

/** Every provider call fits the window the generator was configured with. */
function expectEveryRequestWithin(contextWindow: number, maxTokens: number): void {
  expect(callLLMMock).toHaveBeenCalled();
  for (const [prompt, , systemPrompt] of callLLMMock.mock.calls as [string, unknown, string][]) {
    expect(measuredTokens(prompt)).toBeLessThanOrEqual(
      promptTokenBudget(contextWindow, maxTokens, systemPrompt),
    );
  }
}

async function writePages(body: (i: number) => string): Promise<void> {
  for (let i = 0; i < MODULES; i++)
    await fs.writeFile(path.join(wikiDir, `module-${i}.md`), `# Module ${i}\n\n${body(i)}`);
}

beforeEach(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-assembly-'));
  wikiDir = path.join(repo, '.gitnexus', 'wiki');
  await fs.mkdir(wikiDir, { recursive: true });
  await fs.writeFile(
    path.join(repo, 'README.md'),
    `# Project\n\n${'A project description that goes on. '.repeat(2_000)}`,
  );
  callLLMMock.mockReset();
  callLLMMock.mockResolvedValue({ content: '## Overview\n\nGenerated.' });
  getIntraModuleCallEdgesMock.mockResolvedValue([]);
  getProcessesForFilesMock.mockResolvedValue([]);
  getInterModuleEdgesForOverviewMock.mockResolvedValue(edges);
  getAllProcessesMock.mockResolvedValue([]);
});

afterEach(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

describe('wiki prompt assembly within the context window', () => {
  it('keeps the overview request within an 8,000-token window with 200 edges', async () => {
    await writePages((i) => `Module ${i} handles requests. `.repeat(60));
    await (
      generator(8_000, 1_000) as never as { generateOverview(t: ModuleTreeNode[]): Promise<void> }
    ).generateOverview(tree);
    expectEveryRequestWithin(8_000, 1_000);
    const prompt = callLLMMock.mock.calls[0][0] as string;
    // The strongest edges and every module survive; the rest is reported.
    expect(prompt).toContain(`${edges[0].from} → ${edges[0].to}`);
    expect(prompt).toMatch(/more omitted/);
    for (let i = 0; i < MODULES; i++) expect(prompt).toContain(`module-${i}.md`);
  });

  it('keeps a parent request within budget when its call edges alone exceed it', async () => {
    // formatCallEdges keeps CALL_EDGE_LIMIT edges, so each must be long for the block to overflow.
    const calls = Array.from({ length: 3_000 }, (_, i) => ({
      fromFile: `src/child-a/file-${i}.ts`,
      fromName: `caller${'WithALongName'.repeat(40)}${i}`,
      toFile: `src/child-b/file-${i}.ts`,
      toName: `callee${'WithALongName'.repeat(40)}${i}`,
    }));
    getIntraModuleCallEdgesMock.mockResolvedValue(calls);
    await writePages((i) => `Child ${i} does work. `.repeat(40));
    const parent: ModuleTreeNode = {
      name: 'Parent',
      slug: 'parent',
      files: [],
      children: tree.slice(0, 2),
    };
    await (
      generator(8_000, 1_000) as never as { generateParentPage(n: ModuleTreeNode): Promise<void> }
    ).generateParentPage(parent);
    expectEveryRequestWithin(8_000, 1_000);
    const [[prompt, , systemPrompt]] = callLLMMock.mock.calls as [string, unknown, string][];
    expect(estimateTokensSafe(formatCallEdges(calls))).toBeGreaterThan(
      promptTokenBudget(8_000, 1_000, systemPrompt),
    );
    expect(prompt).toContain(`${calls[0].fromName} (`);
    expect(prompt).toContain(TRUNCATION_NOTICE.trim());
    expect(prompt).toContain('module-0.md');
    expect(prompt).toContain('module-1.md');
  });

  it('counts CJK text at a token per UTF-8 byte', async () => {
    await writePages((i) => `模組 ${i} 負責處理請求與回應，並記錄每一次呼叫的結果。`.repeat(40));
    await (
      generator(8_000, 1_000, 'Traditional Chinese') as never as {
        generateOverview(t: ModuleTreeNode[]): Promise<void>;
      }
    ).generateOverview(tree);
    expectEveryRequestWithin(8_000, 1_000);
    expect(estimateTokensSafe('模組')).toBe(6);
  });

  it('keeps every grouping request within budget when exports are CJK', async () => {
    const files = Array.from({ length: 120 }, (_, i) => ({
      filePath: `src/模組${i}/處理器${i}.ts`,
      symbols: Array.from({ length: 8 }, (_, j) => ({
        name: `處理請求與回應的函式${i}之${j}`,
        type: 'Function',
      })),
    }));
    await (
      generator(8_000, 1_000) as never as {
        buildModuleTree(f: typeof files, groupAgain: boolean): Promise<ModuleTreeNode[]>;
      }
    ).buildModuleTree(files, true);
    expectEveryRequestWithin(8_000, 1_000);
  });

  it('inserts a README that contains a template placeholder only once', async () => {
    await writePages((i) => `Module ${i} handles requests. `.repeat(60));
    await fs.writeFile(
      path.join(repo, 'README.md'),
      `# Project\n\nUses {{MODULE_SUMMARIES}} and {{MODULE_EDGES}} in its own docs.\n`,
    );
    await (
      generator(8_000, 1_000) as never as { generateOverview(t: ModuleTreeNode[]): Promise<void> }
    ).generateOverview(tree);
    expectEveryRequestWithin(8_000, 1_000);
    const prompt = callLLMMock.mock.calls[0][0] as string;
    expect(prompt).toContain('Uses {{MODULE_SUMMARIES}} and {{MODULE_EDGES}}');
    expect(prompt.split('module-0.md').length - 1).toBe(1);
  });

  it('inserts a value that contains replacement patterns literally', () => {
    const value = "a $' b $` c $& d $$ e";
    expect(fillTemplate('[{{A}}] tail [{{B}}]', { A: value, B: 'x' })).toBe(`[${value}] tail [x]`);
  });

  it('generates at the smallest window the configuration accepts, with the longest --lang', async () => {
    const window = minContextWindow(1_000);
    await writePages((i) => `Module ${i} handles requests. `.repeat(60));
    const wiki = generator(window, 1_000, 'A'.repeat(50)) as never as {
      generateOverview(t: ModuleTreeNode[]): Promise<void>;
      generateParentPage(n: ModuleTreeNode): Promise<void>;
    };
    await wiki.generateOverview(tree);
    await wiki.generateParentPage({ name: 'Parent', slug: 'parent', files: [], children: tree });
    expectEveryRequestWithin(window, 1_000);
  });
});
