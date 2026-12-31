import { isDeepStrictEqual } from 'node:util';
import { compiledParseIdentity } from '../fixture.js';
import assert from 'node:assert/strict';
import { compareCodeUnits } from '../../compare.mjs';
import { after, before, describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';
import { findDanglingEdges } from '../../../../test/helpers/resolution-graph.js';
import type { PipelineResult } from '../../../../dist/types/pipeline.js';
import {
  emptyParseCache,
  loadParseCache,
  loadParseCacheFiles,
  saveParseCache,
} from '../../../../dist/storage/parse-cache.js';
import { mergeStagedDurableParsedFileStore } from '../../../../dist/storage/parsedfile-store.js';
import { extractParsedFile } from '../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { goScopeResolver } from '../../../../dist/core/ingestion/languages/go/scope-resolver.js';
import { populateGoWorkspaceOwners } from '../../../../dist/core/ingestion/languages/go/method-owners.js';
import { createSemanticModel } from '../../../../dist/core/ingestion/model/index.js';
import { reconcileOwnership } from '../../../../dist/core/ingestion/scope-resolution/pipeline/reconcile-ownership.js';
import { buildGraphNodeLookup } from '../../../../dist/core/ingestion/scope-resolution/graph-bridge/node-lookup.js';
import { resolveDefGraphId } from '../../../../dist/core/ingestion/scope-resolution/graph-bridge/ids.js';

const parseIdentity = await compiledParseIdentity();

const FIXTURE = path.resolve(
  import.meta.dirname,
  '../../../../test/fixtures/go-cross-file-struct-owner',
);
const EXPECTED_OWNERS = [
  'Struct:decl.go:Other -> Method:methods.go:Other.Run#0',
  'Struct:decl.go:Widget -> Method:decl.go:Widget.Describe#0',
  'Struct:decl.go:Widget -> Method:decl.go:Widget.UnnamedPointerLocal#0',
  'Struct:decl.go:Widget -> Method:decl.go:Widget.UnnamedValueLocal#0',
  'Struct:decl.go:Widget -> Method:methods.go:Widget.Clone#0',
  'Struct:decl.go:Widget -> Method:methods.go:Widget.Rename#1',
  'Struct:decl.go:Widget -> Method:methods.go:Widget.Run#0',
  'Struct:decl.go:Widget -> Method:methods.go:Widget.UnnamedPointer#0',
  'Struct:decl.go:Widget -> Method:methods.go:Widget.UnnamedValue#0',
  'Struct:external_decl_test.go:Widget -> Method:external_methods_test.go:Widget.Run#0',
].sort(compareCodeUnits);

function goMethodOwners(result: PipelineResult): string[] {
  return [...result.graph.iterRelationshipsByType('HAS_METHOD')]
    .filter((edge) => result.graph.getNode(edge.targetId)?.properties.language === 'go')
    .map((edge) => `${edge.sourceId} -> ${edge.targetId}`)
    .sort(compareCodeUnits);
}

// Real parser workers, semantic resolution, graph emission and durable cache.
describe('Go semantic member ownership (#3558, #3559)', () => {
  let temp: string;
  let repo: string;
  let storage: string;
  let cold: PipelineResult;
  let cache: ReturnType<typeof emptyParseCache>;

  before(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'go-semantic-owner-'));
    repo = path.join(temp, 'repo');
    storage = path.join(temp, 'cache');
    fs.cpSync(FIXTURE, repo, { recursive: true });
    fs.mkdirSync(storage);
    cache = emptyParseCache(parseIdentity, { storagePath: storage, writeStoragePath: storage });
    cold = await runPipelineFromRepo(repo, () => {}, {
      skipGraphPhases: true,
      workerPoolSize: 1,
      chunkByteBudget: 1,
      parseCache: cache,
    });
    const savedKeys = await saveParseCache(storage, cache);
    await mergeStagedDurableParsedFileStore(
      storage,
      storage,
      parseIdentity.base,
      new Set(savedKeys),
    );
  });
  after(() => fs.rmSync(temp, { recursive: true, force: true }));

  it('attaches methods to exact owners across worker chunks and receiver forms', () => {
    assert.equal(cold.usedWorkerPool, true);
    assert.deepEqual(cold.scopeExtractionFailures, []);
    assert.ok(cache.usedKeys.size > 1);
    assert.deepEqual(goMethodOwners(cold), EXPECTED_OWNERS);
    assert.deepEqual(findDanglingEdges(cold, ['HAS_METHOD', 'HAS_PROPERTY']), []);
  });

  it('keeps external test packages and other languages separate and preserves fields', () => {
    for (const edge of cold.graph.iterRelationshipsByType('HAS_METHOD')) {
      const owner = cold.graph.getNode(edge.sourceId);
      const method = cold.graph.getNode(edge.targetId);
      assert.ok(owner);
      assert.ok(method);
      assert.equal(owner.properties.language, method.properties.language);
      if (method.properties.filePath === 'external_methods_test.go')
        assert.equal(owner.properties.filePath, 'external_decl_test.go');
    }
    assert.equal(
      [...cold.graph.iterRelationshipsByType('HAS_PROPERTY')].some(
        (edge) =>
          edge.sourceId === 'Struct:decl.go:Widget' &&
          cold.graph.getNode(edge.targetId)?.properties.name === 'Name',
      ),
      true,
    );
  });

  it('uses the same owners in the semantic method registry and the graph', () => {
    const fileContents = new Map(
      fs
        .readdirSync(FIXTURE)
        .filter((file) => file.endsWith('.go'))
        .map((file) => [file, fs.readFileSync(path.join(FIXTURE, file), 'utf8')]),
    );
    const parsedFiles = [...fileContents].map(([file, content]) => {
      const parsed = extractParsedFile(goScopeResolver.languageProvider, content, file);
      if (!parsed) throw new Error(`Scope extraction failed for ${file}`);
      goScopeResolver.populateOwners(parsed);
      return parsed;
    });
    populateGoWorkspaceOwners(parsedFiles, { fileContents });
    const model = createSemanticModel();
    assert.equal(reconcileOwnership(parsedFiles, model).methodsRegistered, 10);
    const defs = new Map(
      parsedFiles.flatMap((parsed) => parsed.localDefs).map((def) => [def.nodeId, def]),
    );
    const lookup = buildGraphNodeLookup(cold.graph);
    const owners = [...defs.values()]
      .filter((def) => def.type === 'Method')
      .map((def) => {
        assert.ok(def.ownerId);
        const owner = defs.get(def.ownerId);
        assert.ok(owner);
        const name = def.qualifiedName?.split('.').at(-1);
        assert.ok(name);
        if (name.startsWith('Unnamed')) {
          assert.equal(
            (def as { goReceiverKind?: string }).goReceiverKind,
            name.startsWith('UnnamedPointer') ? 'pointer' : 'value',
          );
        }
        assert.ok(
          model.methods
            .lookupAllByOwner(owner.nodeId, name)
            .some((item) => isDeepStrictEqual(item, def)),
        );
        return `${resolveDefGraphId(owner.filePath, owner, lookup)} -> ${resolveDefGraphId(def.filePath, def, lookup)}`;
      });
    owners.sort(compareCodeUnits);
    assert.deepEqual(owners, EXPECTED_OWNERS);
  });

  it('does not cache fabricated owner IDs or ownership edges from parser workers', async () => {
    const stored = await loadParseCache(storage, parseIdentity, storage);
    const live = stored.fileResults?.live;
    assert.ok(live);
    const facts = await loadParseCacheFiles(stored, [...live.records.values()], storage);
    assert.equal(facts.size, cache.usedKeys.size);
    const results = [...facts.values()];
    const deferred = results
      .flatMap((result) => result.symbols)
      .filter((symbol) => symbol.type === 'Method' && symbol.filePath === 'methods.go');
    assert.equal(deferred.length, 6);
    assert.equal(
      deferred.every((symbol) => symbol.ownerId === undefined),
      true,
    );
    const methodIds = new Set(deferred.map((symbol) => symbol.nodeId));
    assert.deepEqual(
      results
        .flatMap((result) => result.relationships)
        .filter((edge) => edge.type === 'HAS_METHOD' && methodIds.has(edge.targetId)),
      [],
    );
  });

  it('reconstructs identical ownership on durable warm-cache replay without workers', async () => {
    const warm = await runPipelineFromRepo(repo, () => {}, {
      skipGraphPhases: true,
      workerPoolSize: 1,
      chunkByteBudget: 1,
      parseCache: await loadParseCache(storage, parseIdentity, storage),
    });
    assert.equal(warm.usedWorkerPool, false);
    assert.equal(warm.reparsedFileCount, 0);
    assert.ok(warm.parseCacheHitFileCount > 0);
    assert.deepEqual(goMethodOwners(warm), EXPECTED_OWNERS);
    assert.deepEqual(findDanglingEdges(warm, ['HAS_METHOD', 'HAS_PROPERTY']), []);
  });

  it('re-resolves a cached method when its declaring file moves', async () => {
    fs.renameSync(path.join(repo, 'decl.go'), path.join(repo, 'moved.go'));
    try {
      const moved = await runPipelineFromRepo(repo, () => {}, {
        skipGraphPhases: true,
        workerPoolSize: 1,
        chunkByteBudget: 1,
        parseCache: await loadParseCache(storage, parseIdentity, storage),
      });
      assert.ok(moved.parseCacheHitFileCount > 0);
      assert.deepEqual(
        goMethodOwners(moved),
        EXPECTED_OWNERS.map((edge) => edge.replaceAll(':decl.go:', ':moved.go:')).sort(
          compareCodeUnits,
        ),
      );
      assert.deepEqual(findDanglingEdges(moved, ['HAS_METHOD', 'HAS_PROPERTY']), []);
    } finally {
      fs.renameSync(path.join(repo, 'moved.go'), path.join(repo, 'decl.go'));
    }
  });
});

it('declines unresolved and ambiguous owners, including same-file candidates', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'go-ambiguous-owner-'));
  try {
    fs.writeFileSync(path.join(repo, 'go.mod'), 'module example.com/ambiguous\n\ngo 1.22\n');
    fs.writeFileSync(
      path.join(repo, 'a.go'),
      'package example\ntype Widget struct {}\nfunc (w Widget) Local() {}\n',
    );
    fs.writeFileSync(path.join(repo, 'b.go'), 'package example\ntype Widget struct {}\n');
    fs.writeFileSync(
      path.join(repo, 'methods.go'),
      'package example\nfunc (w Widget) Run() {}\nfunc (w Missing) Lost() {}\n',
    );
    const result = await runPipelineFromRepo(repo, () => {}, {
      skipGraphPhases: true,
      workerPoolSize: 1,
    });
    assert.equal([...result.graph.iterNodes()].filter((node) => node.label === 'Method').length, 3);
    assert.deepEqual(goMethodOwners(result), []);
    assert.deepEqual(findDanglingEdges(result, ['HAS_METHOD']), []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
