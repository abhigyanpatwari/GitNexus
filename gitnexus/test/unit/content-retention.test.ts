import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyContentRetention,
  contentRetentionFromEnvironment,
  contentRetentionFromMeta,
  contentRetentionMismatch,
  ftsProfileForContentRetention,
} from '../../src/core/content-retention.js';
import { springConfigPhase } from '../../src/core/ingestion/pipeline-phases/spring-config.js';
import { streamAllCSVsToDisk } from '../../src/core/lbug/csv-generator.js';
import { getFtsIndexes } from '../../src/core/search/fts-schema.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
import { buildTestGraph } from '../helpers/test-graph.js';

const savedRetention = process.env.GITNEXUS_CONTENT_RETENTION;

afterEach(() => {
  if (savedRetention === undefined) delete process.env.GITNEXUS_CONTENT_RETENTION;
  else process.env.GITNEXUS_CONTENT_RETENTION = savedRetention;
});

const contentGraph = () =>
  buildTestGraph([
    {
      id: 'File:src/index.ts',
      label: 'File',
      name: 'index.ts',
      filePath: 'src/index.ts',
      extra: { content: 'const retainedFileText = true;' },
    },
    {
      id: 'Function:src/index.ts:run:1',
      label: 'Function',
      name: 'run',
      filePath: 'src/index.ts',
      startLine: 1,
      endLine: 3,
      extra: {
        content: 'function run() { return retainedSymbolText; }',
        description: 'source comment',
      },
    },
    {
      id: 'BasicBlock:src/index.ts:run:1:0',
      label: 'BasicBlock',
      name: 'block',
      filePath: 'src/index.ts',
      startLine: 1,
      endLine: 1,
      extra: { text: 'return retainedBlockText;', description: 'block annotation' },
    },
  ]);

describe('content retention profiles', () => {
  const repos = createTempDirPool('gn-retention-');

  it.each(['full', 'symbol'] as const)(
    'keeps Spring properties key-only when writing %s CSVs',
    async (retention) => {
      const repoPath = repos.dir();
      const filePath = 'application-dev.properties';
      const config = 'theme=blue';
      await writeFile(join(repoPath, filePath), config);
      await writeFile(join(repoPath, 'settings.ts'), 'theme = 1;');
      const graph = buildTestGraph([
        { id: 'File:' + filePath, label: 'File', name: filePath, filePath },
        {
          id: 'Property:settings.ts:theme',
          label: 'Property',
          name: 'theme',
          filePath: 'settings.ts',
          startLine: 0,
          endLine: 0,
        },
      ]);
      const scannedFiles = [{ path: filePath, size: config.length }];
      const structure = { phaseName: 'structure', durationMs: 0, output: { scannedFiles } };
      await springConfigPhase.execute(
        { repoPath, graph, onProgress: () => {}, pipelineStart: 0 },
        new Map([['structure', structure]]),
      );
      applyContentRetention(graph, retention);
      const csvDir = join(repoPath, 'csv');
      await streamAllCSVsToDisk(graph, repoPath, csvDir, undefined, retention);

      const properties = await readFile(join(csvDir, 'property.csv'), 'utf8');
      expect(properties).toContain('"theme","application-dev.properties",0,0,,');
      expect(properties).not.toContain('blue');
      expect(properties).toContain('theme = 1;');
      const files = await readFile(join(csvDir, 'file.csv'), 'utf8');
      expect(files.includes(config)).toBe(retention === 'full');
    },
  );

  it('uses full when the environment is absent or blank and rejects explicit invalid values', () => {
    delete process.env.GITNEXUS_CONTENT_RETENTION;
    expect(contentRetentionFromEnvironment()).toBe('full');
    process.env.GITNEXUS_CONTENT_RETENTION = '  ';
    expect(contentRetentionFromEnvironment()).toBe('full');
    process.env.GITNEXUS_CONTENT_RETENTION = 'archive';
    expect(() => contentRetentionFromEnvironment()).toThrow(/GITNEXUS_CONTENT_RETENTION/);
  });

  it('keeps every existing text field in the full profile', () => {
    const graph = contentGraph();
    applyContentRetention(graph, 'full');

    expect(graph.getNode('File:src/index.ts')?.properties.content).toContain('retainedFileText');
    expect(graph.getNode('Function:src/index.ts:run:1')?.properties.content).toContain(
      'retainedSymbolText',
    );
    expect(graph.getNode('BasicBlock:src/index.ts:run:1:0')?.properties.text).toContain(
      'retainedBlockText',
    );
  });

  it('removes file text but preserves symbol spans in the symbol profile', () => {
    const graph = contentGraph();
    applyContentRetention(graph, 'symbol');

    expect(graph.getNode('File:src/index.ts')?.properties.content).toBeUndefined();
    expect(graph.getNode('Function:src/index.ts:run:1')?.properties.content).toContain(
      'retainedSymbolText',
    );
    expect(graph.getNode('Function:src/index.ts:run:1')?.properties.description).toBe(
      'source comment',
    );
    expect(graph.getNode('BasicBlock:src/index.ts:run:1:0')?.properties.text).toBeUndefined();
  });

  it('removes every source-derived text field in the none profile', () => {
    const graph = contentGraph();
    applyContentRetention(graph, 'none');

    for (const node of graph.nodes) {
      expect(node.properties.content).toBeUndefined();
      expect(node.properties.description).toBeUndefined();
    }
    expect(graph.getNode('BasicBlock:src/index.ts:run:1:0')?.properties.text).toBeUndefined();
  });

  it('treats legacy metadata as full and forces a rebuild for changed retention metadata', () => {
    expect(contentRetentionFromMeta({})).toBe('full');
    expect(contentRetentionFromMeta({ contentRetention: 'corrupt' } as never)).toBe('none');
    expect(contentRetentionMismatch({}, 'full')).toBe(false);
    expect(contentRetentionMismatch({}, 'symbol')).toBe(true);
    expect(contentRetentionMismatch({ contentRetention: 'full' }, 'full')).toBe(true);
    expect(contentRetentionMismatch({ contentRetention: 'symbol' }, 'symbol')).toBe(true);
    expect(
      contentRetentionMismatch(
        {
          contentRetention: 'symbol',
          contentRetentionSchemaVersion: 1,
          ftsProfile: 'symbol-no-file-content',
        },
        'symbol',
      ),
    ).toBe(false);
    expect(
      contentRetentionMismatch(
        {
          contentRetention: 'symbol',
          contentRetentionSchemaVersion: 2,
          ftsProfile: 'symbol-no-file-content',
        },
        'symbol',
      ),
    ).toBe(true);
    expect(
      contentRetentionMismatch(
        {
          contentRetention: 'symbol',
          contentRetentionSchemaVersion: 1,
        },
        'symbol',
      ),
    ).toBe(true);
  });

  it('selects FTS columns that never require discarded text', () => {
    expect(ftsProfileForContentRetention('full')).toBe('full');
    expect(ftsProfileForContentRetention('symbol')).toBe('symbol-no-file-content');
    expect(ftsProfileForContentRetention('none')).toBe('name-only');
    expect(getFtsIndexes('full').find((index) => index.table === 'File')?.properties).toEqual([
      'name',
      'content',
    ]);
    expect(
      getFtsIndexes('symbol-no-file-content').find((index) => index.table === 'File')?.properties,
    ).toEqual(['name']);
    expect(getFtsIndexes('name-only').every((index) => index.properties.length === 1)).toBe(true);
  });
});
