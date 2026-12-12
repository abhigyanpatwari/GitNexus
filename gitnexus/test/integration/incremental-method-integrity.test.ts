/**
 * Public-workflow regression for #3564/#3527. The reporters' private fixtures
 * and macOS environments are unavailable; passing this fixture does not
 * establish the cause of either report.
 */
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SupportedLanguages } from '../../src/config/supported-languages.js';
import * as adapter from '../../src/core/lbug/lbug-adapter.js';
import { EMBEDDING_DIMS } from '../../src/core/lbug/schema.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { isLanguageAvailable } from '../../src/core/tree-sitter/parser-loader.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { getStoragePaths, loadMeta } from '../../src/storage/repo-manager.js';
import { CLI_SPAWN_PREFIX, cliAnalysisEnv } from '../helpers/cli-entry.js';
import { createIsolatedAnalysisRepo, gitCommitAll } from '../helpers/incremental-test-repo.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

type SymbolTuple = {
  uid: string;
  name: string;
  filePath: string;
  startLine: number;
  endLine: number;
  content: string;
};

const FILE_COUNT = 70;
const METHODS_PER_FILE = 64;
const CHANGED_FILE = 'checks/test_batch_0.py';
const SWIFT_PATH = 'Sources/Sentinel.swift';
const SWIFT_SOURCE = 'struct UnrelatedSwiftSentinel {\n    let marker: Int = 701\n}\n';
const swiftAvailable = isLanguageAvailable(SupportedLanguages.Swift);
const METHOD_SCAN = `MATCH (n:Method)
  RETURN n.id AS uid, n.name AS name, n.filePath AS filePath,
         n.startLine AS startLine, n.endLine AS endLine, n.content AS content
  ORDER BY uid`;
const EMBEDDING_SCAN = `MATCH (e:CodeEmbedding)
  RETURN e.id AS id, e.nodeId AS nodeId, e.chunkIndex AS chunkIndex, e.contentHash AS hash,
         e.embedding AS embedding
  ORDER BY id`;

// The expected rows come from the source fixture, never from graph output or a
// previous database scan. Native spans are zero-based; context displays +1.
function pythonFixture(batch: number, changed = false): { source: string; tuples: SymbolTuple[] } {
  const filePath = `checks/test_batch_${batch}.py`;
  const className = `Batch${batch}`;
  const lines = ['import unittest', '', `class ${className}(unittest.TestCase):`];
  const tuples: SymbolTuple[] = [];
  for (let method = 0; method < METHODS_PER_FILE; method++) {
    const name = `test_sample_${batch}_${method}`;
    const body = [`    def ${name}(self):`, `        return ${batch * METHODS_PER_FILE + method}`];
    if (changed && method === 0) {
      body.splice(1, 0, '        updated_value = 9001');
      body[2] = '        return updated_value';
    }
    const startLine = lines.length;
    tuples.push({
      uid: `Method:${filePath}:${className}.${name}#0`,
      name,
      filePath,
      startLine,
      endLine: startLine + body.length - 1,
      // Stored symbol content preserves indentation and flattens newlines for FTS.
      content: body.join(' '),
    });
    lines.push(...body, '');
  }
  return { source: lines.join('\n'), tuples };
}

// A distinct, float32-exact vector per input, so a vector stored under the
// wrong key is visible when rows are compared.
function vectorFor(text: string): number[] {
  let hash = 2166136261;
  for (const char of text) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 16777619) >>> 0;
  return Array.from({ length: EMBEDDING_DIMS }, (_, d) => ((hash + d * 31) % 64) / 64);
}

function expectContext(result: any, expected: SymbolTuple): void {
  expect(result).not.toHaveProperty('error');
  expect(result.status).toBe('found');
  expect(result.symbol).toMatchObject({
    ...expected,
    startLine: expected.startLine + 1,
    endLine: expected.endLine + 1,
  });
}

describe('Python Method identities across selective incremental writes with an optional Swift control (#3564, #3527, #3569, #3474)', () => {
  it('retains every source tuple and embedding across a class-method edit and fresh native/MCP readers', async () => {
    const temp = await createTempDir();
    let backend: LocalBackend | undefined;
    // Deterministic loopback endpoint: records every embedding input it is sent.
    const submitted: string[] = [];
    const server = createServer(async (request, response) => {
      try {
        const pieces: Buffer[] = [];
        for await (const piece of request) pieces.push(Buffer.from(piece));
        const { input } = JSON.parse(Buffer.concat(pieces).toString()) as { input: string[] };
        submitted.push(...input);
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            data: input.map((text, index) => ({ index, embedding: vectorFor(text) })),
          }),
        );
      } catch {
        // Fail the request fast instead of leaving the client to time out.
        response.statusCode = 500;
        response.end('Embedding fixture failed');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected loopback endpoint');
      vi.stubEnv('GITNEXUS_EMBEDDING_URL', `http://127.0.0.1:${address.port}`);
      vi.stubEnv('GITNEXUS_EMBEDDING_MODEL', 'method-integrity-fixture');
      const root = await fs.realpath(temp.dbPath);
      const repo = path.join(root, 'method-integrity');
      await fs.mkdir(path.join(repo, 'checks'), { recursive: true });
      await fs.mkdir(path.join(repo, 'Sources'));
      await fs.mkdir(path.join(root, 'user-home'));
      vi.stubEnv('HOME', path.join(root, 'user-home'));
      vi.stubEnv('USERPROFILE', path.join(root, 'user-home'));
      vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
      vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
      vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      vi.stubEnv('GITNEXUS_CONTENT_RETENTION', 'full');
      vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
      vi.stubEnv('GITNEXUS_WAL_MANUAL_CHECKPOINT', '1');
      await fs.writeFile(path.join(repo, '.gitignore'), '.gitnexus/\n');
      if (swiftAvailable) await fs.writeFile(path.join(repo, SWIFT_PATH), SWIFT_SOURCE);
      const fixtures = Array.from({ length: FILE_COUNT }, (_, batch) => pythonFixture(batch));
      for (const fixture of fixtures) {
        await fs.writeFile(path.join(repo, fixture.tuples[0].filePath), fixture.source);
      }
      initGitRepo(repo);
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
      commitAll(repo, 'baseline Python methods and unrelated Swift struct');

      // This test isolates selective native writes from extension availability.
      // FTS corruption and query guards have separate real-native coverage.
      const options = {
        skipAgentsMd: true,
        skipSkills: true,
        skipFts: true,
        embeddings: true,
        embeddingsNodeLimit: 0,
      };
      await runFullAnalysis(repo, options, { onProgress: () => {} });
      const { lbugPath } = getStoragePaths(repo);
      backend = new LocalBackend();
      expect(await backend.init()).toBe(true);

      const readEmbeddings = async () => {
        await adapter.initLbug(lbugPath, { skipFts: true });
        try {
          return (await adapter.executeQuery(EMBEDDING_SCAN)) as Array<{
            id: string;
            nodeId: string;
            chunkIndex: number;
            hash: string;
            embedding: number[];
          }>;
        } finally {
          await adapter.closeLbug();
        }
      };
      const readAll = async (expected: SymbolTuple[]): Promise<void> => {
        const ordered = [...expected].sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
        // The entire Method table exceeds one 2048-row native vector. Reopen
        // the database for each scan rather than reusing the writer's view.
        await adapter.initLbug(lbugPath, { skipFts: true });
        try {
          expect(await adapter.executeQuery(METHOD_SCAN)).toEqual(ordered);
          if (swiftAvailable)
            expect(
              await adapter.executeQuery(
                `MATCH (n:Struct) RETURN n.id AS uid, n.name AS name, n.filePath AS filePath,
               n.startLine AS startLine, n.endLine AS endLine, n.content AS content`,
              ),
            ).toEqual([
              {
                uid: `Struct:${SWIFT_PATH}:UnrelatedSwiftSentinel`,
                name: 'UnrelatedSwiftSentinel',
                filePath: SWIFT_PATH,
                startLine: 0,
                endLine: 2,
                content: SWIFT_SOURCE.trimEnd().replace(/\n/g, ' '),
              },
            ]);
        } finally {
          await adapter.closeLbug();
        }
        // Keep the same backend across both analyses, but release its native
        // reader before the in-place writer opens the DB. No mocked rows.
        const result = await backend!.callTool('cypher', { repo, statement: METHOD_SCAN });
        expect(result).not.toHaveProperty('error');
        expect(result.row_count).toBe(FILE_COUNT * METHODS_PER_FILE);
        expect(result.markdown).toBe(
          [
            '| uid | name | filePath | startLine | endLine | content |',
            '| --- | --- | --- | --- | --- | --- |',
            ...ordered.map(
              (tuple) =>
                `| ${Object.values(tuple)
                  .map((value) => String(value).replace(/\n/g, ' '))
                  .join(' | ')} |`,
            ),
          ].join('\n'),
        );
        for (const index of [0, 63, 2048, expected.length - 1]) {
          expectContext(
            await backend!.callTool('context', {
              repo,
              uid: expected[index].uid,
              include_content: true,
            }),
            expected[index],
          );
        }
        await backend!.dispose();
      };

      const before = fixtures.flatMap(({ tuples }) => tuples);
      expect(before).toHaveLength(4480);
      await readAll(before);
      const embeddingsBefore = await readEmbeddings();
      const embeddedMethods = embeddingsBefore.filter((row) => row.nodeId.startsWith('Method:'));
      expect(new Set(embeddedMethods.map((row) => row.nodeId))).toEqual(
        new Set(before.map((tuple) => tuple.uid)),
      );
      submitted.length = 0;

      const edited = pythonFixture(0, true);
      await fs.writeFile(path.join(repo, CHANGED_FILE), edited.source);
      commitAll(repo, 'edit one class method and shift later method spans');
      const refreshed = await runFullAnalysis(repo, options, { onProgress: () => {} });
      expect(refreshed.incrementalStats).toMatchObject({
        changedFiles: 1,
        deletedFiles: 0,
        writeMode: 'incremental',
      });
      await readAll([...edited.tuples, ...fixtures.slice(1).flatMap(({ tuples }) => tuples)]);
      // Only the edited file's nodes are re-embedded; every other vector row
      // (the CodeEmbedding table also exceeds one native vector) survives the
      // per-node DELETE/CREATE writeback and checkpoint with its exact key.
      expect(submitted.some((text) => text.includes('updated_value'))).toBe(true);
      expect(submitted.filter((text) => !text.includes(`Loc: ${CHANGED_FILE}`))).toEqual([]);
      const unchanged = (row: { nodeId: string }) => !row.nodeId.includes(`:${CHANGED_FILE}:`);
      const editedUid = edited.tuples[0].uid;
      const embeddingsAfter = await readEmbeddings();
      expect(embeddingsAfter.filter(unchanged)).toEqual(embeddingsBefore.filter(unchanged));
      expect(embeddingsBefore.filter(unchanged).length).toBeGreaterThan(4096);
      expect(new Set(embeddingsAfter.map((row) => row.id)).size).toBe(embeddingsAfter.length);
      // Every Method of the edited file keeps exactly one single-chunk row.
      expect(
        embeddingsAfter
          .filter((row) => row.nodeId.startsWith(`Method:${CHANGED_FILE}:`))
          .map((row) => row.id)
          .sort(),
      ).toEqual(edited.tuples.map((tuple) => `${tuple.uid}:0`).sort());
      const hashOf = (rows: typeof embeddingsAfter) =>
        rows.find((row) => row.nodeId === editedUid)?.hash;
      expect(hashOf(embeddingsAfter)).toBeDefined();
      expect(hashOf(embeddingsAfter)).not.toBe(hashOf(embeddingsBefore));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await backend?.dispose();
      await adapter.closeLbug();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  }, 300_000);
});

it('preserves Function identities and content across a CLI edit, revert and identical re-edit (#3818)', async () => {
  const temp = await createTempDir();
  try {
    const repo = await createIsolatedAnalysisRepo(temp.dbPath, vi.stubEnv);
    vi.stubEnv('HOME', temp.dbPath);
    vi.stubEnv('USERPROFILE', temp.dbPath);
    vi.stubEnv('GITNEXUS_CONTENT_RETENTION', 'full');
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
    initGitRepo(repo);
    await fs.writeFile(path.join(repo, '.gitignore'), '.gitnexus/\n');

    // Match #3818's 779 files, 2,340 functions and 239 cross-file calls to one PHP function.
    // Keep the string lengths. Shortening the filenames made 1.6.12 lose only the bodies,
    // while these names reproduced 2,212 blank IDs and bodies on the second edit.
    const prefix = 'sales_quarterly_reporting_service_incremental_batch_';
    const phpFiles = 240;
    const otherExtensions = ['ts', 'tsx', 'js', 'mjs', 'py'];
    const fileSizes = [
      ...Array<number>(phpFiles).fill(1),
      ...Array<number>(483).fill(4),
      ...Array<number>(56).fill(3),
    ];
    const expected = new Map<string, { name: string; filePath: string; content: string }>();
    const expectedCallers = new Set<string>();
    async function writeBatch(batch: number, edited = false) {
      const php = batch < phpFiles;
      const ext = php ? 'php' : otherExtensions[batch % otherExtensions.length];
      const filePath = `${prefix}${batch}.${ext}`;
      const importsTarget = php && batch > 0;
      const lines = php ? ['<?php'] : [];
      const declaration = php ? 'function' : 'export function';
      if (importsTarget) lines.push(`require_once __DIR__ . '/${prefix}0.php';`);
      for (let i = 0; i < fileSizes[batch]; i++) {
        const name = `entry_${batch}_${i}`;
        const id = `Function:${filePath}:${name}`;
        const value = edited ? -1 : batch * 64 + i;
        const expression = importsTarget ? `entry_0_0() + ${value}` : value;
        const content =
          ext === 'py'
            ? `def ${name}(): return str(${value}).rjust(32, "0").lstrip("0")`
            : `${declaration} ${name}() { /* generated sales report ${batch} */ return ${expression}; }`;
        lines.push(content);
        expected.set(id, { name, filePath, content });
        if (importsTarget) expectedCallers.add(id);
      }
      await fs.writeFile(path.join(repo, filePath), lines.join('\n') + '\n');
    }

    for (const batch of fileSizes.keys()) await writeBatch(batch);
    expect(expected.size).toBe(2340);
    expect(expectedCallers.size).toBe(239);
    const { lbugPath, storagePath } = getStoragePaths(repo);
    const phases = ['baseline', 'edit', 'revert', 're-edit'];
    for (const [step, phase] of phases.entries()) {
      if (step > 0) await writeBatch(0, phase !== 'revert');
      gitCommitAll(repo, phase);
      const args = [
        ...CLI_SPAWN_PREFIX,
        'analyze',
        repo,
        '--index-only',
        '--workers',
        '1',
        '--skip-fts',
      ];
      if (step === 0) args.push('--no-parse-cache');
      execFileSync(process.execPath, args, { cwd: repo, env: cliAnalysisEnv(), timeout: 120_000 });

      // A full rebuild or a no-op could mask corruption on the selective write path.
      const meta = await loadMeta(storagePath);
      expect(meta?.stats?.files, phase).toBe(779);
      expect(meta?.graphCompaction?.incrementalWrites, phase).toBe(step);
      await adapter.initLbug(lbugPath, { skipFts: true });
      try {
        // Scan without filtering or grouping by ID so invalid and duplicate rows stay visible.
        const rows = await adapter.executeQuery(
          'MATCH (n:Function) RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.content AS content',
        );
        expect(rows, phase).toHaveLength(expected.size);
        expect(new Set(rows.map((row) => row.id)).size, phase).toBe(expected.size);
        for (const { id, ...row } of rows) expect(row, `${phase}: ${id}`).toEqual(expected.get(id));
        const callers = await adapter.executeQuery(
          "MATCH (a:Function)-[r:CodeRelation]->(b:Function {name:'entry_0_0'}) " +
            "WHERE r.type='CALLS' RETURN a.id AS caller",
        );
        expect(callers, phase).toHaveLength(expectedCallers.size);
        expect(new Set(callers.map((row) => row.caller)), phase).toEqual(expectedCallers);
      } finally {
        await adapter.closeLbug();
      }
    }
  } finally {
    vi.unstubAllEnvs();
    await temp.cleanup();
  }
}, 300_000);
