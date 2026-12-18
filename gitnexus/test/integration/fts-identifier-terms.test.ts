/**
 * Integration test for #549: natural-language keyword queries must reach
 * camelCase/PascalCase symbols. The FTS tokenizer keeps `parseJSONBody` as one
 * token, so the split words live in the derived `nameTerms` column.
 *
 * Drives the real CSV emit + COPY (loadGraphToLbug) and the production
 * FTS_INDEXES, with one symbol per row-emission site: layout table (Function),
 * hand-written code-element row (Class), Method, and multi-language row
 * (Property). No source files exist, so `content` carries none of the words.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';
import { buildTestGraph } from '../helpers/test-graph.js';
import { searchFTSFromLbug } from '../../src/core/search/bm25-index.js';
import { FTS_INDEXES } from '../../src/core/search/fts-schema.js';
import { findMissingFtsColumns } from '../../src/core/search/fts-table-state.js';
import { splitIdentifierTerms } from '../../src/core/lbug/csv-generator.js';

const filesFor = async (query: string): Promise<string[]> =>
  (await searchFTSFromLbug(query, 20)).results.map((r) => r.filePath);

describe('splitIdentifierTerms', () => {
  it('splits case boundaries and acronyms, and is empty when there is nothing to split', () => {
    expect(splitIdentifierTerms('parseJSONBody')).toBe('parse JSON Body');
    expect(splitIdentifierTerms('HTTPServer')).toBe('HTTP Server');
    expect(splitIdentifierTerms('XMLHttpRequest')).toBe('XML Http Request');
    expect(splitIdentifierTerms('base64Encode')).toBe('base64 Encode');
    expect(splitIdentifierTerms('parse_json_body')).toBe('');
    expect(splitIdentifierTerms('URL')).toBe('');
    expect(splitIdentifierTerms('getÜbersicht')).toBe('get Übersicht');
    expect(splitIdentifierTerms('получитьДанные')).toBe('получить Данные');
    expect(splitIdentifierTerms('获取数据')).toBe('');
  });
});

withTestLbugDB(
  'fts-identifier-terms',
  () => {
    describe('camelCase symbols are reachable by their words (#549)', () => {
      it('finds a layout-table Function by its split words', async () => {
        expect(await filesFor('parse json body')).toContain('src/http.ts');
      });

      it('finds a Class by a stemmed word inside its name', async () => {
        expect(await filesFor('replication')).toContain('src/repl.ts');
      });

      it('finds a Method by a trailing word after an acronym', async () => {
        expect(await filesFor('server')).toContain('src/server.ts');
      });

      it('finds a Property (multi-language row)', async () => {
        expect(await filesFor('retry count')).toContain('src/config.ts');
      });

      it('still finds a symbol by its exact identifier', async () => {
        expect(await filesFor('parseJSONBody')).toContain('src/http.ts');
      });

      it('finds a non-ASCII camelCase name by one of its words', async () => {
        expect(await filesFor('übersicht')).toContain('src/i18n.ts');
      });

      it('does not widen an exact identifier query to symbols sharing one of its words', async () => {
        // `startWorker` shares "start" with `startHTTPServer` through its
        // nameTerms. The query keeps the identifier whole: splitting it too
        // made identifier queries 1.5-2.2x slower on a 166k-node index and
        // turned a single precise hit into dozens.
        expect(await filesFor('startHTTPServer')).toEqual(['src/server.ts']);
      });

      it('finds no missing FTS column on a store built by the current schema', async () => {
        // A false positive here would turn every --repair-fts into a rebuild.
        const { executeQuery } = await import('../../src/core/lbug/lbug-adapter.js');
        expect(await findMissingFtsColumns(executeQuery, FTS_INDEXES)).toEqual([]);
      });
    });
  },
  {
    ftsIndexes: FTS_INDEXES.map((i) => ({
      table: i.table,
      indexName: i.indexName,
      columns: [...i.properties],
    })),
    beforeFTS: async (dbPath) => {
      const root = path.dirname(dbPath);
      const repoDir = path.join(root, 'repo');
      const storageDir = path.join(root, 'storage');
      await fs.mkdir(repoDir, { recursive: true });
      await fs.mkdir(storageDir, { recursive: true });
      const graph = buildTestGraph([
        {
          id: 'f:parseJSONBody',
          label: 'Function',
          name: 'parseJSONBody',
          filePath: 'src/http.ts',
          startLine: 1,
          endLine: 2,
        },
        {
          id: 'c:ReplicationManager',
          label: 'Class',
          name: 'ReplicationManager',
          filePath: 'src/repl.ts',
          startLine: 1,
          endLine: 2,
        },
        {
          id: 'm:startHTTPServer',
          label: 'Method',
          name: 'startHTTPServer',
          filePath: 'src/server.ts',
          startLine: 1,
          endLine: 2,
        },
        {
          id: 'p:maxRetryCount',
          label: 'Property',
          name: 'maxRetryCount',
          filePath: 'src/config.ts',
          startLine: 1,
          endLine: 2,
        },
        {
          id: 'f:startWorker',
          label: 'Function',
          name: 'startWorker',
          filePath: 'src/worker.ts',
          startLine: 1,
          endLine: 2,
        },
        {
          id: 'f:getÜbersicht',
          label: 'Function',
          name: 'getÜbersicht',
          filePath: 'src/i18n.ts',
          startLine: 1,
          endLine: 2,
        },
      ]);
      const adapter = await import('../../src/core/lbug/lbug-adapter.js');
      await adapter.loadGraphToLbug(graph, repoDir, storageDir);
    },
  },
);
