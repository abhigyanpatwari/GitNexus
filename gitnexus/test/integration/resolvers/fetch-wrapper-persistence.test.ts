import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWorkerPool } from '../../../src/core/ingestion/workers/worker-pool.js';
import type { ParseWorkerResult } from '../../../src/core/ingestion/workers/parse-worker.js';
import {
  loadParseCache,
  loadParseCacheFiles,
  pruneCache,
  saveParseCache,
  type ParseCache,
} from '../../../src/storage/parse-cache.js';
import { clearParsedFileStore } from '../../../src/storage/parsedfile-store.js';
import { loadFileResultStore } from '../../../src/storage/file-result-store.js';
import { runtimeParseIdentity } from '../../helpers/runtime-parse-identity.js';
import { compareCodeUnits } from '../../../src/lib/utils.js';
import { runPipelineFromRepo, writeFixtureRepo, type PipelineResult } from './helpers.js';

const realWorker = new URL('../../../dist/core/ingestion/workers/parse-worker.js', import.meta.url);
const codecModule = new URL('../../../dist/storage/file-result-codec.js', import.meta.url);
const providerModule = new URL(
  '../../../dist/core/ingestion/languages/typescript.js',
  import.meta.url,
);
const temporary: string[] = [];
const tempDirectory = () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-wrapper-persistence-'));
  temporary.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of temporary.splice(0))
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function fetchEdges(result: PipelineResult): string[] {
  return [...result.graph.iterRelationships()]
    .filter((edge) => edge.type === 'FETCHES')
    .map(
      (edge) => `${result.graph.getNode(edge.sourceId)?.properties.filePath} -> ${edge.targetId}`,
    )
    .sort();
}

describe('fetch-wrapper facts across workers and persistent caches', () => {
  it('reuses raw identity facts on warm runs and re-resolves changed project aliases', async () => {
    const identity = await runtimeParseIdentity();
    const directory = tempDirectory();
    const repo = path.join(directory, 'repo');
    const storage = path.join(directory, 'storage');
    const marker = path.join(directory, 'worker.jsonl');
    const workerPath = path.join(directory, 'observed-worker.mjs');
    fs.writeFileSync(
      workerPath,
      `
import fs from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { decodeFileResultSection } from ${JSON.stringify(codecModule.href)};
const send = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = (message, ...rest) => {
  if (message.type === 'result') {
    const parts = message.data.fileResults?.map(part => part.encoded
      ? decodeFileResultSection(part.encoded.facts, part.key, part.path, 'facts').value
      : part.raw) ?? [message.data];
    fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({
      definitions: parts.flatMap(part => part.fetchWrapperDefs ?? []),
      calls: parts.flatMap(part => part.fetchWrapperCalls ?? []),
    }) + '\\n');
  }
  return send(message, ...rest);
};
await import(${JSON.stringify(realWorker.href)});
`,
    );
    const config = (target: string) =>
      JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@http': [target] } },
      });
    const files = {
      'tsconfig.json': config('./lib/http.ts'),
      'lib/http.ts':
        'export function request(url, fetch = globalThis.fetch) { return fetch(url); }',
      'lib/plain.ts': 'export function request(url) { return url; }',
      'lib/forward.ts':
        "import { request as send } from '@http'; export function forward(url) { return send(url); }",
      'pages/client.ts':
        "import { forward as send } from '../lib/forward'; send('/api/items'); export function blocked(send) { return send('/api/blocked'); }",
      // A barrel on the warm path: its re-export facts come back from the cache.
      'lib/index.ts': "export * from './forward';",
      'pages/barrel.ts': "import { forward } from '../lib'; forward('/api/barrel');",
      'app/api/items/route.ts': 'export function GET() { return new Response(); }',
      'app/api/barrel/route.ts': 'export function GET() { return new Response(); }',
      'app/api/blocked/route.ts': 'export function GET() { return new Response(); }',
    };
    writeFixtureRepo(repo, files);
    const parsedCount = Object.keys(files).length - 1;
    const run = (parseCache: ParseCache) =>
      runPipelineFromRepo(repo, () => {}, {
        workerPoolSize: 1,
        skipGraphPhases: true,
        workerUrlForTest: pathToFileURL(workerPath),
        parseCache,
      });
    const persist = async (cache: ParseCache) => {
      pruneCache(cache, cache.usedKeys);
      await saveParseCache(storage, cache);
      await clearParsedFileStore(storage);
    };
    const coldCache = await loadParseCache(storage, identity, storage);
    const cold = await run(coldCache);
    expect(cold.usedWorkerPool).toBe(true);
    expect(cold.reparsedFileCount).toBe(parsedCount);
    expect(fetchEdges(cold)).toEqual([
      'pages/barrel.ts -> Route:/api/barrel',
      'pages/client.ts -> Route:/api/items',
    ]);
    const observed = fs
      .readFileSync(marker, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            definitions: ParseWorkerResult['fetchWrapperDefs'];
            calls: ParseWorkerResult['fetchWrapperCalls'];
          },
      );
    expect(observed.flatMap((part) => part.definitions)).toContainEqual(
      expect.objectContaining({
        filePath: 'lib/plain.ts',
        functionName: 'request',
        seed: false,
        definitionId: expect.any(String),
        bindingId: expect.any(String),
      }),
    );
    expect(observed.flatMap((part) => part.calls)).toContainEqual(
      expect.objectContaining({
        filePath: 'pages/client.ts',
        target: { kind: 'import', specifier: '../lib/forward', importedName: 'forward' },
      }),
    );
    await persist(coldCache);
    const durable = await loadFileResultStore(
      path.join(storage, 'parse-cache', 'files'),
      identity.base,
    );
    expect(durable.records.size).toBe(parsedCount);

    const warmCache = await loadParseCache(storage, identity, storage);
    expect(warmCache.entries.size).toBe(0);
    const facts = await loadParseCacheFiles(warmCache, [...durable.records.values()], storage);
    expect(facts.size).toBe(parsedCount);
    const parts = [...facts.values()];
    expect(parts.flatMap((part) => part.parsedFiles ?? [])).toEqual([]);
    expect(parts.flatMap((part) => part.fetchWrapperDefs ?? [])).toContainEqual(
      expect.objectContaining({
        filePath: 'lib/forward.ts',
        forwardsTo: expect.arrayContaining([
          expect.objectContaining({
            target: { kind: 'import', specifier: '@http', importedName: 'request' },
          }),
        ]),
      }),
    );
    fs.rmSync(marker);
    const warm = await run(warmCache);
    expect(warm.usedWorkerPool).toBe(false);
    expect(warm.reparsedFileCount).toBe(0);
    expect(warm.parseCacheHitFileCount).toBe(parsedCount);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fetchEdges(warm)).toEqual(fetchEdges(cold));
    await persist(warmCache);

    writeFixtureRepo(repo, { 'tsconfig.json': config('./lib/plain.ts') });
    const changed = await run(await loadParseCache(storage, identity, storage));
    expect(fetchEdges(changed)).toEqual([]);
  }, 180000);

  it('omits scope-dependent HTTP facts when extraction fails but retains definitions and the failure receipt', async () => {
    const directory = tempDirectory();
    const workerPath = path.join(directory, 'failed-scope-worker.mjs');
    fs.writeFileSync(
      workerPath,
      `
const { typescriptProvider } = await import(${JSON.stringify(providerModule.href)});
typescriptProvider.emitScopeCaptures = () => { throw new Error('deliberate scope extraction failure'); };
await import(${JSON.stringify(realWorker.href)});
`,
    );
    const pool = createWorkerPool(pathToFileURL(workerPath), 1);
    try {
      const results = await pool.dispatch<{ path: string; content: string }, ParseWorkerResult>([
        {
          path: 'failed.ts',
          content: "export function request(url) { return fetch(url); } request('/api/items');",
        },
      ]);
      expect(results.flatMap((result) => result.scopeExtractionFailures ?? [])).toEqual([
        'failed.ts',
      ]);
      expect(results.flatMap((result) => result.nodes)).toContainEqual(
        expect.objectContaining({
          label: 'Function',
          properties: expect.objectContaining({ name: 'request' }),
        }),
      );
      // Without facts the function still names its export, so a name-only
      // match elsewhere declines instead of becoming unique.
      expect(results.flatMap((result) => result.fetchWrapperDefs)).toEqual([
        expect.objectContaining({
          filePath: 'failed.ts',
          functionName: 'request',
          moduleScope: true,
          exportedNames: ['request'],
          seed: false,
          forwardsUrl: false,
          forwardsTo: [],
        }),
      ]);
      expect(results.flatMap((result) => result.fetchWrapperCalls ?? [])).toEqual([]);
    } finally {
      await pool.terminate();
    }
  }, 180000);

  it('keeps the requests of a file whose base cannot be read, and none of its HTTP facts', async () => {
    const directory = tempDirectory();
    const workerPath = path.join(directory, 'failed-base-worker.mjs');
    fs.writeFileSync(
      workerPath,
      `
const { typescriptProvider } = await import(${JSON.stringify(providerModule.href)});
typescriptProvider.extractFetchUrlBase = () => { throw new Error('deliberate URL base failure'); };
await import(${JSON.stringify(realWorker.href)});
`,
    );
    const pool = createWorkerPool(pathToFileURL(workerPath), 1);
    try {
      const results = await pool.dispatch<{ path: string; content: string }, ParseWorkerResult>([
        {
          path: 'failed.ts',
          content: [
            "export const API = '/api';",
            'export function request(url) { return fetch(url); }',
            'fetch(`${API}/health`);',
            'fetch(`${API}/ready`);',
            'request(`${API}/items`);',
          ].join('\n'),
        },
      ]);
      // Both requests are recorded as written, the one after the failure too.
      const direct = results
        .flatMap((result) => result.fetchCalls)
        .filter((call) => call.fetchURL.includes('${API}'));
      expect(direct.map((call) => call.fetchURL).sort()).toEqual([
        '`${API}/health`',
        '`${API}/ready`',
      ]);
      expect(direct.every((call) => call.urlBase === undefined)).toBe(true);
      // The file's HTTP analysis failed: the hooks that follow record nothing.
      expect(results.flatMap((result) => result.fetchWrapperCalls ?? [])).toEqual([]);
      expect(results.flatMap((result) => result.fetchUrlConstants ?? [])).toEqual([]);
    } finally {
      await pool.terminate();
    }
  }, 180000);

  it('withdraws the mount evidence of earlier requests when a later base cannot be read', async () => {
    const directory = tempDirectory();
    const workerPath = path.join(directory, 'failed-after-mount-worker.mjs');
    fs.writeFileSync(
      workerPath,
      `
const { typescriptProvider } = await import(${JSON.stringify(providerModule.href)});
typescriptProvider.fetchMountEvidence = () => ({
  hasOmittedBase: true,
  mountedFetchURL: '/mounted/path',
  httpMethod: 'GET',
});
let seen = 0;
typescriptProvider.extractFetchUrlBase = () => {
  if (++seen > 1) throw new Error('deliberate URL base failure');
  return { kind: 'path', path: '/base' };
};
await import(${JSON.stringify(realWorker.href)});
`,
    );
    const pool = createWorkerPool(pathToFileURL(workerPath), 1);
    try {
      const results = await pool.dispatch<{ path: string; content: string }, ParseWorkerResult>([
        {
          path: 'failed-late.ts',
          content: [
            'fetch(`${API}/first`);',
            'fetch(`${API}/second`);',
            'fetch(`${API}/third`);',
          ].join('\n'),
        },
      ]);
      const calls = results.flatMap((result) => result.fetchCalls);
      expect(calls).toHaveLength(3);
      // A file whose extraction failed carries the same request sites as one with no HTTP facts.
      for (const call of calls) {
        expect(Object.keys(call).sort(compareCodeUnits)).toEqual(
          ['enclosingId', 'fetchURL', 'filePath', 'lineNumber', 'requestSite'].sort(
            compareCodeUnits,
          ),
        );
      }
    } finally {
      await pool.terminate();
    }
  }, 180000);

  it('keeps an adjacent top-level fetch outside the preceding function', async () => {
    const pool = createWorkerPool(realWorker, 1);
    try {
      const files = ['client.js', 'client.ts'].map((path) => ({
        path,
        content: "function closed() {fetch('/nested');}fetch('/top');",
      }));
      const results = await pool.dispatch<{ path: string; content: string }, ParseWorkerResult>(
        files,
      );
      const calls = results.flatMap((result) => result.fetchCalls);
      expect(calls).toHaveLength(4);
      for (const { path } of files) {
        const owners = calls
          .filter((call) => call.filePath === path)
          .map(({ fetchURL, enclosingId }) => [fetchURL, enclosingId]);
        expect(owners).toContainEqual(['/nested', 'Function:' + path + ':closed']);
        expect(owners).toContainEqual(['/top', null]);
      }
    } finally {
      await pool.terminate();
    }
  }, 180000);

  it('records the requests of a component with two script blocks at the lines of the file', async () => {
    const pool = createWorkerPool(realWorker, 1);
    try {
      const content = [
        '<script>',
        'export const first = 1;',
        '</script>',
        '<template><div /></template>',
        '<script setup lang="ts">',
        'const second = 1;',
        '',
        "fetch('/api/items');",
        "fetch('/api/more');",
        '</script>',
      ].join('\n');
      const results = await pool.dispatch<{ path: string; content: string }, ParseWorkerResult>([
        { path: 'multi.vue', content },
      ]);
      const calls = results.flatMap((result) => result.fetchCalls);
      const lines = content.split('\n');
      // The line number is 0-based, the site 1-based, both in the coordinates of the component.
      expect(calls.map((call) => [call.fetchURL, lines[call.lineNumber]])).toEqual([
        ['/api/items', "fetch('/api/items');"],
        ['/api/more', "fetch('/api/more');"],
      ]);
      expect(calls.map((call) => call.requestSite)).toEqual(['8:0', '9:0']);
    } finally {
      await pool.terminate();
    }
  }, 180000);

  it('records none of the HTTP facts of a file whose last hook fails', async () => {
    const directory = tempDirectory();
    const workerPath = path.join(directory, 'failed-constants-worker.mjs');
    fs.writeFileSync(
      workerPath,
      `
const { typescriptProvider } = await import(${JSON.stringify(providerModule.href)});
typescriptProvider.extractFetchUrlConstants = () => { throw new Error('deliberate URL constant failure'); };
await import(${JSON.stringify(realWorker.href)});
`,
    );
    const pool = createWorkerPool(pathToFileURL(workerPath), 1);
    try {
      const results = await pool.dispatch<{ path: string; content: string }, ParseWorkerResult>([
        {
          path: 'failed.ts',
          content: [
            "export const API = '/api';",
            "export { helper } from './helper';",
            'export function request(url) { return fetch(url); }',
            'request(`${API}/items`);',
            'fetch(`${API}/health`);',
          ].join('\n'),
        },
      ]);
      // A request site is a capture and stays, without the base read for it.
      const direct = results
        .flatMap((result) => result.fetchCalls)
        .filter((call) => call.fetchURL.includes('/health'));
      expect(direct).toHaveLength(1);
      expect(direct[0].urlBase).toBeUndefined();
      // The hooks that ran before the failing one leave nothing behind either.
      expect(results.flatMap((result) => result.fetchWrapperCalls ?? [])).toEqual([]);
      expect(results.flatMap((result) => result.fetchWrapperReexports ?? [])).toEqual([]);
      expect(results.flatMap((result) => result.fetchUrlConstants ?? [])).toEqual([]);
      expect(results.flatMap((result) => result.fetchWrapperDefs)).toEqual([
        expect.objectContaining({ functionName: 'request', seed: false, forwardsUrl: false }),
      ]);
    } finally {
      await pool.terminate();
    }
  }, 180000);

  it('persists FETCHES edges for generic void/await wrapper calls in ts and tsx and drops void value operands', async () => {
    const directory = tempDirectory();
    const repo = path.join(directory, 'repo');
    writeFixtureRepo(repo, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
      'app/api/void-ts/route.ts': 'export function GET() { return new Response(); }',
      'app/api/await-ts/route.ts': 'export function GET() { return new Response(); }',
      'app/api/hidden-ts/route.ts': 'export function GET() { return new Response(); }',
      'app/api/void-tsx/route.ts': 'export function GET() { return new Response(); }',
      'app/api/await-tsx/route.ts': 'export function GET() { return new Response(); }',
      'wrapper.ts': `
        export async function callApi<T>(url: string): Promise<T> {
          return fetch(url).then((r) => r.json());
        }
      `,
      'routes.ts': `
        import { callApi } from './wrapper';
        export async function runTs() {
          void callApi<string>('/api/void-ts');
          await callApi<string>('/api/await-ts');
          const hidden = void '/api/hidden-ts';
          callApi(hidden);
        }
      `,
      'view.tsx': `
        import { callApi } from './wrapper';
        export async function View() {
          void callApi<number>('/api/void-tsx');
          await callApi<number>('/api/await-tsx');
          return null;
        }
      `,
    });
    const result = await runPipelineFromRepo(repo, () => {});
    expect(fetchEdges(result)).toEqual([
      'routes.ts -> Route:/api/await-ts',
      'routes.ts -> Route:/api/void-ts',
      'view.tsx -> Route:/api/await-tsx',
      'view.tsx -> Route:/api/void-tsx',
    ]);
  }, 180000);
});
