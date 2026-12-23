import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runFullAnalysis } from '../../../../../dist/core/run-analyze.js';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';
import { closeLbug, executeQuery, initLbug } from '../../../../../dist/core/lbug/lbug-adapter.js';
import {
  loadParseCache,
  pruneCache,
  saveParseCache,
} from '../../../../../dist/storage/parse-cache.js';
import {
  getDurableParsedFileDir,
  pruneAndSaveDurableParsedFileStore,
} from '../../../../../dist/storage/parsedfile-store.js';
import { getStoragePaths } from '../../../../../dist/storage/repo-manager.js';
import { commitAll, initGitRepo } from '../../../../../test/helpers/temp-git-repo.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { ordered } from '../../support/ordered.mjs';
import { assertOneObject } from '../../support/fixtures.js';

/** Name one test after each row's first column. */
function each<Row extends readonly [unknown, ...unknown[]]>(
  rows: readonly Row[],
  title: string,
  run: (...row: [...Row]) => Promise<void>,
) {
  for (const row of rows) {
    it(
      title.replace('%s', () => String(row[0])),
      { timeout: 120_000 },
      () => run(...row),
    );
  }
}

const fixture = fileURLToPath(
  new URL('../../../../../test/fixtures/fastapi-resource-lifetime/', import.meta.url),
);

it(
  'rewrites the unchanged provider when an unconnected Python module changes its cleanup',
  { timeout: 120_000 },
  async () => {
    const env = { ...process.env };
    const dir = await mkdtemp(join(tmpdir(), 'gitnexus-incremental-cleanup-'));
    try {
      process.env.GITNEXUS_HOME = join(dir, 'home');
      process.env.GITNEXUS_SHARED_STORE = 'off';
      process.env.GITNEXUS_LBUG_EXTENSION_INSTALL = 'load-only';
      delete process.env.GITNEXUS_STORAGE_PATH;
      delete process.env.GITNEXUS_STORAGE_ROOT;
      const repo = join(dir, 'repo');
      await mkdir(repo);
      initGitRepo(repo);
      await writeFile(join(repo, '.gitignore'), '.gitnexus/\n');
      await writeFile(
        join(repo, 'resource.py'),
        'class Resource:\n    def close(self):\n        self.closed = True\n',
      );
      await writeFile(
        join(repo, 'dependency.py'),
        'from resource import Resource\ndef provide():\n    resource = Resource()\n    try:\n        yield resource\n    finally:\n        resource.close()\n',
      );
      const hook = join(repo, 'plugin.py');
      const phases = [
        ['resource with a resolved cleanup', '', 'OWNS_RESOURCE'],
        [
          'replace the method on an unknown receiver',
          'def replace(value):\n    value.close = lambda: None\n',
          'CONTAINS',
        ],
        ['remove the unconnected replacement', '', 'OWNS_RESOURCE'],
        [
          'bind the imported builtin',
          'from builtins import setattr as install\nfrom resource import Resource\ninstall(Resource, "close", lambda self: None)\n',
          'CONTAINS',
        ],
        [
          'shadow the imported builtin at the call',
          'from builtins import setattr as install\nfrom resource import Resource\ndef install(*args): pass\ninstall(Resource, "close", lambda self: None)\n',
          'OWNS_RESOURCE',
        ],
        ['remove the replacement', '', 'OWNS_RESOURCE'],
      ] as const;
      for (const [phase, [description, source, relation]] of phases.entries()) {
        await writeFile(hook, source);
        commitAll(repo, description);
        const run = await runFullAnalysis(
          repo,
          { skipAgentsMd: true, skipSkills: true, skipFts: true },
          { onProgress: () => {} },
        );
        if (phase > 0) assert.equal(run.incrementalStats?.writeMode, 'incremental');
        await initLbug(getStoragePaths(repo).lbugPath, { skipFts: true });
        try {
          const rows = await executeQuery(
            "MATCH (f:Function)-[r:CodeRelation]->(c:CodeElement) WHERE f.name='provide' AND r.type IN ['OWNS_RESOURCE','CONTAINS'] RETURN r.type AS relation",
          );
          assert.deepEqual(rows, [{ relation }]);
        } finally {
          await closeLbug();
        }
      }
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
      Object.assign(process.env, env);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

describe('Python dependency resource lifetimes', () => {
  let graph: Awaited<ReturnType<typeof runPipelineFromRepo>>['graph'];

  before(
    async () => {
      ({ graph } = await runPipelineFromRepo(fixture, () => {}, {}));
    },
    { timeout: 120_000 },
  );

  function targets(source: string, type: string) {
    const owner = graph.nodes.find((n) => n.properties.name === source && n.label === 'Function');
    if (!owner) throw new Error(`Missing fixture function ${source}`);
    return graph.relationships
      .filter((edge) => edge.sourceId === owner.id && edge.type === type)
      .map((edge) => {
        const target = graph.getNode(edge.targetId);
        if (!target) throw new Error(`Missing target ${edge.targetId}`);
        return target;
      });
  }

  it('lets a reader follow the handler to the provider, binding, and explicit cleanup site', () => {
    assert.ok(
      targets('studies', 'CALLS')
        .map((n) => n.properties.name)
        .includes('request_session'),
    );
    const resources = targets('request_session', 'OWNS_RESOURCE');
    assert.deepEqual(
      resources.map((n) => n.properties.name),
      ['session'],
    );
    assert.equal(resources[0].properties.startLine, 4);
    const closes = graph.relationships.filter(
      (edge) => edge.sourceId === resources[0].id && edge.type === 'CLEANUP_AT',
    );
    assert.equal(closes.length, 1);
    assert.partialDeepStrictEqual(graph.getNode(closes[0].targetId)?.properties, {
      filePath: 'database.py',
      startLine: 8,
      endLine: 8,
    });
  });

  it('records the context-manager exit for a yielded binding', () => {
    const resources = targets('managed_session', 'MANAGES_CONTEXT');
    assert.deepEqual(
      resources.map((n) => n.properties.name),
      ['open_session'],
    );
    assert.deepEqual(targets('managed_session', 'OWNS_RESOURCE'), []);
    const exit = graph.relationships.find(
      (edge) => edge.sourceId === resources[0].id && edge.type === 'CLEANUP_AT',
    );
    if (!exit) throw new Error('Missing context-manager exit');
    assert.equal(exit.reason, 'context-manager exit');
    assert.partialDeepStrictEqual(graph.getNode(exit.targetId)?.properties, {
      startLine: 12,
      endLine: 13,
    });
  });

  it('leaves opaque factory returns and cleanup of a different binding unknown', () => {
    assert.deepEqual(targets('borrowed_session', 'OWNS_RESOURCE'), []);
    assert.deepEqual(targets('unrelated_cleanup', 'OWNS_RESOURCE'), []);
    assert.deepEqual(targets('studies', 'OWNS_RESOURCE'), []);
    assert.deepEqual(targets('conditional_cleanup', 'OWNS_RESOURCE'), []);
    assert.deepEqual(targets('discarded_session_close', 'OWNS_RESOURCE'), []);
    assert.ok(
      targets('discarded_session_close', 'CONTAINS')
        .map((node) => node.properties.name)
        .includes('close call'),
    );
  });
});

each(
  [[false], [true]],
  'resolves the cleanup on the yielded receiver (streaming=%s)',
  async (streamGraphEmit) => {
    const repo = await mkdtemp(join(tmpdir(), 'gitnexus-resolved-cleanup-'));
    try {
      await writeFile(
        join(repo, 'sessions.py'),
        [
          'class Immediate:',
          '    def close(self):',
          '        self.closed = True',
          'class Deferred:',
          '    async def close(self):',
          '        self.closed = True',
          'class Wrapped:',
          '    def close(self):',
          '        return Deferred.close(self)',
          'class Lazy:',
          '    def close(self):',
          '        yield self',
          'class Stub:',
          '    def close(self):',
          '        pass',
          'class Inherited(Immediate):',
          '    pass',
          'class Unrelated:',
          '    def close(self):',
          '        self.attempted = True',
          'class Conditional:',
          '    def close(self):',
          '        if False:',
          '            self.closed = True',
          'class Discarded:',
          '    def close(self):',
          '        Deferred.close(self)',
          'class AsyncDiscarded:',
          '    async def close(self):',
          '        Deferred.close(self)',
          'class AsyncOverride(Immediate):',
          '    async def close(self):',
          '        self.closed = True',
          'class New(Immediate):',
          '    def __new__(cls):',
          '        return AsyncOverride()',
          'class ChildNew(New):',
          '    pass',
          'class Meta(type):',
          '    def __call__(cls):',
          '        return AsyncOverride()',
          'class MetaImmediate(Immediate, metaclass=Meta):',
          '    pass',
          'class ChildMeta(MetaImmediate):',
          '    pass',
          'class Acloser:',
          '    async def aclose(self):',
          '        self.closed = True',
          'def make() -> Immediate:',
          '    return AsyncOverride()',
          'def open_immediate() -> Immediate:',
          '    return Immediate()',
        ].join('\n'),
      );
      const cases = [
        ['sync', 'ImmediateAlias', false, false],
        ['sync_in_async_generator', 'ImmediateAlias', true, false],
        ['inherited_sync', 'Inherited', false, false],
        ['unawaited', 'Deferred', false, false],
        ['awaited', 'Deferred', true, true],
        ['wrapped', 'Wrapped', false, false],
        ['lazy', 'Lazy', false, false],
        ['stub', 'Stub', false, false],
        ['unrelated', 'Unrelated', false, false],
        ['conditional', 'Conditional', false, false],
        ['discarded', 'Discarded', false, false],
        ['async_discarded', 'AsyncDiscarded', true, true],
        ['annotation_only', 'make', false, false],
        ['replaced_by_new', 'ChildNew', false, false],
        ['replaced_by_meta', 'ChildMeta', false, false],
        ['simple_factory', 'open_immediate', false, false],
        ['bare_aclose', 'Acloser', false, false],
        ['awaited_aclose', 'Acloser', true, true],
        ['opaque', 'unknown_factory', false, false],
        ['opaque_awaited', 'unknown_factory', true, true],
      ] as const;
      const source = cases.map(([owner, receiver, asyncGenerator, awaited]) =>
        [
          `${asyncGenerator ? 'async ' : ''}def ${owner}():`,
          `    resource = ${receiver}()`,
          '    try:',
          '        yield resource',
          '    finally:',
          `        ${awaited ? 'await ' : ''}resource.${receiver === 'Acloser' ? 'aclose' : 'close'}()`,
        ].join('\n'),
      );
      await writeFile(
        join(repo, 'dependencies.py'),
        [
          'from sessions import (Immediate as ImmediateAlias, Inherited, Deferred, Wrapped, Lazy, Stub,',
          '                      Unrelated, Conditional, Discarded, AsyncDiscarded, make, ChildNew, ChildMeta, open_immediate, Acloser)',
          ...source,
        ].join('\n\n'),
      );
      const { graph, graphEmitManifest } = await runPipelineFromRepo(repo, () => {}, {
        streamGraphEmit,
        graphEmitCsvDir: join(repo, '.gitnexus', 'csv'),
      });
      const owners = graph.relationships
        .filter((edge) => edge.type === 'OWNS_RESOURCE')
        .map((edge) => graph.getNode(edge.sourceId)?.properties.name);
      const expected = [
        'awaited',
        'awaited_aclose',
        'inherited_sync',
        'simple_factory',
        'sync',
        'sync_in_async_generator',
      ];
      const unknown = cases.map(([name]) => name).filter((name) => !expected.includes(name));
      if (streamGraphEmit) {
        const csv = await readFile(
          graphEmitManifest!.relsByPair.get('Function|CodeElement')!.csvPath,
          'utf8',
        );
        const lines = csv.split('\n');
        for (const name of expected) {
          const id = graph.nodes.find(
            (node) => node.label === 'Function' && node.properties.name === name,
          )!.id;
          assert.equal(
            lines.some((line) => line.includes(id + '"') && line.includes('OWNS_RESOURCE')),
            true,
            name,
          );
        }
        assert.equal(
          lines.filter((line) => line.includes('OWNS_RESOURCE')).length,
          expected.length,
        );
        assert.equal(
          lines.filter((line) => line.includes('ownership unknown')).length,
          unknown.length,
        );
      } else {
        assert.deepEqual(ordered(owners), expected);
        const markers = graph.relationships.filter(
          (edge) => edge.type === 'CONTAINS' && edge.reason.includes('ownership unknown'),
        );
        assert.deepEqual(
          ordered(markers.map((edge) => graph.getNode(edge.sourceId)?.properties.name)),
          ordered(unknown),
        );
        assert.equal(
          graph.relationships.filter((edge) => edge.type === 'CLEANUP_AT').length,
          expected.length,
        );
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  },
);

async function replayFromCache(repo: string) {
  const dir = await mkdtemp(join(tmpdir(), 'gitnexus-resource-lifetime-'));
  try {
    const identity = await runtimeParseIdentity();
    const cache = await loadParseCache(dir, identity, dir);
    const cold = await runPipelineFromRepo(repo, () => {}, {
      parseCache: cache,
      workerPoolSize: 1,
    });
    assert.equal(cold.usedWorkerPool, true);
    pruneCache(cache, cache.usedKeys);
    const keys = await saveParseCache(dir, cache);
    await pruneAndSaveDurableParsedFileStore(
      getDurableParsedFileDir(dir),
      identity.base,
      new Set(keys),
    );
    const warm = await runPipelineFromRepo(repo, () => {}, {
      parseCache: await loadParseCache(dir, identity, dir),
      workerPoolSize: 1,
    });
    assert.equal(warm.usedWorkerPool, false);
    return { cold, warm };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it(
  'recovers the same lifetime facts from the durable parse cache',
  { timeout: 120_000 },
  async () => {
    const { cold, warm } = await replayFromCache(fixture);
    const facts = (result: typeof cold) =>
      ordered(
        result.graph.relationships
          .filter(
            (r) =>
              ['OWNS_RESOURCE', 'MANAGES_CONTEXT', 'CLEANUP_AT'].includes(r.type) ||
              (r.type === 'CONTAINS' && r.reason.includes('ownership unknown')),
          )
          .map((r) => r.id),
      );
    assert.equal(facts(cold).length, 5);
    assert.deepEqual(facts(warm), facts(cold));
  },
);

each(
  [['memory'], ['streaming'], ['replay']],
  'honors cleanup replacement in a different module (%s)',
  async (mode) => {
    const repo = await mkdtemp(join(tmpdir(), 'gitnexus-replaced-cleanup-'));
    try {
      const names = [
        'Control',
        'Direct',
        'Alias',
        'Qualified',
        'Dynamic',
        'Yielded',
        'ImportedNext',
        'WalrusSet',
        'ModuleSet',
        'ImportedSet',
        'AssignedSet',
        'ModuleDel',
        'ImportedDel',
        'Shadow',
        'ShadowModule',
      ];
      const source = names.map(
        (name) => `class ${name}:\n    def close(self):\n        self.closed = True\n`,
      );
      await writeFile(join(repo, 'resources.py'), source.join('\n'));
      await writeFile(
        join(repo, 'other.py'),
        'class Direct:\n    def close(self):\n        self.closed = True\n',
      );
      const owners = [...names, 'OtherDirect'];
      const providers = owners.map(
        (name) =>
          `def owner_${name}():\n    resource = ${name}()\n    try:\n        yield resource\n    finally:\n        resource.close()\n`,
      );
      await writeFile(
        join(repo, 'dependencies.py'),
        [
          'from resources import ' + names.join(', '),
          'from other import Direct as OtherDirect',
          ...providers,
        ].join('\n'),
      );
      await writeFile(
        join(repo, 'patches.py'),
        [
          'from resources import Direct, Alias as Imported, Dynamic, WalrusSet, ModuleSet, ImportedSet, AssignedSet, ModuleDel, ImportedDel, Shadow, ShadowModule',
          'import builtins as b',
          'from builtins import setattr as install, delattr as remove',
          'import resources as lib',
          'from dependencies import owner_Yielded, owner_ImportedNext',
          'async def deferred(self):',
          '    self.closed = True',
          'Direct.close = deferred',
          'local = Imported',
          'local.close = deferred',
          'lib.Qualified.close = deferred',
          'setattr(Dynamic, "close", deferred)',
          'b.setattr(ModuleSet, "close", deferred)',
          'install(ImportedSet, "close", deferred)',
          'if (walrus := setattr):',
          '    walrus(WalrusSet, "close", deferred)',
          'saved = b.setattr',
          'saved(AssignedSet, "close", deferred)',
          'b.delattr(ModuleDel, "close")',
          'remove(ImportedDel, "close")',
          'def shadowed():',
          '    def setattr(*args): pass',
          '    setattr(Shadow, "close", deferred)',
          'shadowed()',
          'class Unrelated:',
          '    @staticmethod',
          '    def delattr(*args): pass',
          'def shadow_module(b):',
          '    b.delattr(ShadowModule, "close")',
          'shadow_module(Unrelated)',
          'generator = owner_Yielded()',
          'received = next(generator)',
          'received.close = lambda: None',
          'def imported_next():',
          '    from builtins import next',
          '    patched = next(owner_ImportedNext())',
          '    patched.close = lambda: None',
          'imported_next()',
        ].join('\n'),
      );
      const streamGraphEmit = mode === 'streaming';
      const { graph, graphEmitManifest } =
        mode === 'replay'
          ? (await replayFromCache(repo)).warm
          : await runPipelineFromRepo(repo, () => {}, {
              streamGraphEmit,
              graphEmitCsvDir: join(repo, '.gitnexus', 'csv'),
            });
      const csv =
        streamGraphEmit &&
        (await readFile(
          graphEmitManifest!.relsByPair.get('Function|CodeElement')!.csvPath,
          'utf8',
        ));
      for (const name of owners) {
        const id = graph.nodes.find((node) => node.properties.name === 'owner_' + name)!.id;
        const positive = ['Control', 'OtherDirect', 'Shadow', 'ShadowModule'].includes(name);
        const edges = csv
          ? csv
              .split('\n')
              .filter((line) => line.includes(id + '"'))
              .join('\n')
          : graph.relationships
              .filter((edge) => edge.sourceId === id)
              .map((edge) => edge.type + ' ' + edge.reason)
              .join('\n');
        assert.equal(edges.includes('OWNS_RESOURCE'), positive, name);
        assert.equal(edges.includes('ownership unknown'), !positive, name);
        if (!positive)
          assert.ok(edges.includes('indexed code can replace the cleanup method'), name);
        if (positive && !streamGraphEmit) {
          const confidence = graph.relationships.find(
            (edge) => edge.sourceId === id && edge.type === 'OWNS_RESOURCE',
          )!.confidence;
          assert.equal(confidence, 0.85);
        }
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  },
);

each(
  [
    ['an untyped parameter', 'def replace(unknown):\n    unknown.close = lambda: None\n'],
    [
      'a forwarded iterator',
      'from resource import dependency\ndef forwarded():\n    return dependency()\nvalue = next(forwarded())\nvalue.close = lambda: None\n',
    ],
  ],
  'reports an unresolved write through %s while preserving other method names',
  async (_label, source) => {
    const repo = await mkdtemp(join(tmpdir(), 'gitnexus-opaque-cleanup-write-'));
    try {
      await writeFile(
        join(repo, 'resource.py'),
        [
          'class R:',
          '    def close(self):',
          '        self.closed = True',
          '    async def aclose(self):',
          '        self.closed = True',
          'def dependency():',
          '    resource = R()',
          '    try:',
          '        yield resource',
          '    finally:',
          '        resource.close()',
          'async def async_dependency():',
          '    resource = R()',
          '    try:',
          '        yield resource',
          '    finally:',
          '        await resource.aclose()',
        ].join('\n'),
      );
      await writeFile(join(repo, 'consumer.py'), source);
      const { graph } = await runPipelineFromRepo(repo, () => {}, {});
      const owned = graph.relationships.filter((edge) => edge.type === 'OWNS_RESOURCE');
      assert.deepEqual(
        owned.map((edge) => graph.getNode(edge.sourceId)?.properties.name),
        ['async_dependency'],
      );
      const unknown = graph.relationships.filter(
        (edge) =>
          edge.type === 'CONTAINS' && edge.reason.includes('through an unresolved receiver'),
      );
      assert.deepEqual(
        unknown.map((edge) => graph.getNode(edge.sourceId)?.properties.name),
        ['dependency'],
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  },
);

it(
  'records context-manager exits in a workspace without explicit cleanup calls',
  { timeout: 120_000 },
  async () => {
    const repo = await mkdtemp(join(tmpdir(), 'gitnexus-context-only-'));
    try {
      await writeFile(
        join(repo, 'dependencies.py'),
        [
          'def managed():',
          '    with open_session() as session:',
          '        yield session',
          'async def async_managed():',
          '    async with open_async_session() as session:',
          '        yield session',
        ].join('\n'),
      );
      const { graph } = await runPipelineFromRepo(repo, () => {}, {});
      const managed = graph.relationships.filter((edge) => edge.type === 'MANAGES_CONTEXT');
      assert.deepEqual(
        ordered(managed.map((edge) => graph.getNode(edge.sourceId)?.properties.name)),
        ['async_managed', 'managed'],
      );
      for (const edge of managed) {
        const exit = graph.relationships.find(
          (rel) => rel.sourceId === edge.targetId && rel.type === 'CLEANUP_AT',
        );
        assert.equal(exit?.reason, 'context-manager exit');
      }
      assert.deepEqual(
        graph.relationships.filter((edge) => edge.type === 'OWNS_RESOURCE'),
        [],
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  },
);

it(
  'leaves ownership unknown when a cached factory returns a shared instance',
  { timeout: 120_000 },
  async () => {
    const repo = await mkdtemp(join(tmpdir(), 'gitnexus-shared-factory-'));
    try {
      await writeFile(
        join(repo, 'sessions.py'),
        [
          'from functools import lru_cache',
          'class Session:',
          '    def close(self):',
          '        self.closed = True',
          '@lru_cache',
          'def shared() -> Session:',
          '    return Session()',
          'def fresh() -> Session:',
          '    return Session()',
        ].join('\n'),
      );
      await writeFile(
        join(repo, 'dependencies.py'),
        [
          'from sessions import shared, fresh',
          ...['borrowed', 'owned'].map((owner) =>
            [
              `def ${owner}():`,
              `    session = ${owner === 'borrowed' ? 'shared' : 'fresh'}()`,
              '    try:',
              '        yield session',
              '    finally:',
              '        session.close()',
            ].join('\n'),
          ),
        ].join('\n\n'),
      );
      const { graph } = await runPipelineFromRepo(repo, () => {}, {});
      const owners = graph.relationships
        .filter((edge) => edge.type === 'OWNS_RESOURCE')
        .map((edge) => graph.getNode(edge.sourceId)?.properties.name);
      assert.deepEqual(owners, ['owned']);
      const unknown = graph.relationships.filter(
        (edge) => edge.type === 'CONTAINS' && edge.reason.includes('ownership unknown'),
      );
      assert.deepEqual(
        unknown.map((edge) => graph.getNode(edge.sourceId)?.properties.name),
        ['borrowed'],
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  },
);

describe('cleanup replacement the syntax cannot place', () => {
  const resource = 'class Resource:\n    def close(self):\n        self.closed = True\n';
  const dependency =
    'from resource import Resource\ndef provide():\n    resource = Resource()\n    try:\n        yield resource\n    finally:\n        resource.close()\n';
  const notebook = (cells: string[]) =>
    JSON.stringify({
      cells: [
        { cell_type: 'markdown', metadata: {}, source: ['# Plugins\n', '\n', 'Patched below.\n'] },
        ...cells.map((source) => ({
          cell_type: 'code',
          execution_count: null,
          metadata: {},
          outputs: [],
          source: source.split(/(?<=\n)/),
        })),
      ],
      metadata: { kernelspec: { language: 'python', name: 'python3' } },
      nbformat: 4,
      nbformat_minor: 5,
    });
  const aliased =
    'from builtins import setattr as install\nfrom resource import Resource\ninstall(Resource, "close", lambda self: None)\n';
  const yielded = 'from dependency import provide\niterator = provide()\nitem = next(iterator)\n';

  each(
    [
      ['no replacement', 'plugin.py', '', 'OWNS_RESOURCE'],
      [
        'an instance dictionary cleanup replacement',
        'plugin.py',
        `${yielded}item.__dict__["close"] = lambda: None\n`,
        'CONTAINS',
      ],
      [
        'a dynamic instance dictionary write in a notebook',
        'plugin.ipynb',
        notebook([`${yielded}key = input()\n(item.__dict__)[key] = lambda: None\n`]),
        'CONTAINS',
      ],
      [
        'a destructured instance dictionary write',
        'plugin.py',
        `${yielded}item.__dict__[("cl" "ose")], other = (lambda: None, None)\n`,
        'CONTAINS',
      ],
      [
        'an instance dictionary update by keyword',
        'plugin.py',
        `${yielded}item.__dict__.update(close=lambda: None)\n`,
        'CONTAINS',
      ],
      [
        'an instance dictionary update from a literal',
        'plugin.py',
        `${yielded}item.__dict__.update({"note": 1, "close": lambda: None})\n`,
        'CONTAINS',
      ],
      [
        'an instance dictionary update from an opaque mapping',
        'plugin.py',
        `${yielded}item.__dict__.update(patches)\n`,
        'CONTAINS',
      ],
      [
        'a vars() subscript write',
        'plugin.py',
        `${yielded}vars(item)["close"] = lambda: None\n`,
        'CONTAINS',
      ],
      [
        'a builtins.vars() subscript write',
        'plugin.py',
        `import builtins\n${yielded}builtins.vars(item)["close"] = lambda: None\n`,
        'CONTAINS',
      ],
      [
        'unrelated dictionary methods and vars() reads',
        'plugin.py',
        `${yielded}item.__dict__.update(note=1)\nvars(item).update({"note": 2})\nitem.__dict__.setdefault("note", 3)\noriginal = vars(item)["close"]\n{}.update(close=1)\n`,
        'OWNS_RESOURCE',
      ],
      [
        'an unrelated instance dictionary key',
        'plugin.py',
        `${yielded}item.__dict__["note"] = True\nitem.__dict__["close",] = True\nitem.__dict__[42] = True\nitem.__dict__[b"close"] = True\n`,
        'OWNS_RESOURCE',
      ],
      [
        'instance dictionary reads and annotation-only targets',
        'plugin.py',
        `${yielded}if "close" in item.__dict__:\n    original = item.__dict__["close"]\nitem.__dict__["close"]: object\n`,
        'OWNS_RESOURCE',
      ],
      [
        'an instance dictionary write for another owner',
        'plugin.py',
        'class Other: pass\nother = Other()\n(other).__dict__["close"] = lambda: None\n',
        'OWNS_RESOURCE',
      ],
      [
        'an explicit setattr',
        'plugin.py',
        'from resource import Resource\nsetattr(Resource, "close", lambda self: None)\n',
        'CONTAINS',
      ],
      [
        'an attribute of type(item), which the grammar reads as a type alias',
        'plugin.py',
        `${yielded}type(item).close = print\n`,
        'CONTAINS',
      ],
      ['a type alias', 'plugin.py', 'type Close = int\n', 'OWNS_RESOURCE'],
      [
        'a splatted setattr',
        'plugin.py',
        'from resource import Resource\nargs = (Resource, "close", lambda self: None)\nsetattr(*args)\n',
        'CONTAINS',
      ],
      [
        'a setattr with a splatted name',
        'plugin.py',
        'from resource import Resource\nrest = ("close", lambda self: None)\nsetattr(Resource, *rest)\n',
        'CONTAINS',
      ],
      [
        'a literal unrelated attribute',
        'plugin.py',
        'from resource import Resource\nsetattr(*((Resource, "note", True)))\n',
        'OWNS_RESOURCE',
      ],
      [
        'a nested list for unrelated receiver',
        'plugin.py',
        'from resource import Resource\nclass Other: pass\nsetattr(*([(Other), ("close"), None]))\n',
        'OWNS_RESOURCE',
      ],
      [
        'an empty splat before known arguments',
        'plugin.py',
        'from resource import Resource\nsetattr(*(), Resource, "note", True)\n',
        'OWNS_RESOURCE',
      ],
      [
        'a literal cleanup replacement',
        'plugin.py',
        'from resource import Resource\nsetattr(*((Resource, "close", None)))\n',
        'CONTAINS',
      ],
      [
        'an opaque splat before a literal',
        'plugin.py',
        'from resource import Resource\nargs = (Resource, "close")\nsetattr(*args, None)\n',
        'CONTAINS',
      ],
      [
        'two known splats before a replacement',
        'plugin.py',
        'from resource import Resource\nsetattr(*(Resource,), *("close", None))\n',
        'CONTAINS',
      ],
      [
        'an unbound object.__setattr__ on the instance',
        'plugin.py',
        `${yielded}object.__setattr__(item, "close", lambda: None)\n`,
        'CONTAINS',
      ],
      [
        'a bound __setattr__ on the instance',
        'plugin.py',
        `${yielded}item.__setattr__("close", lambda: None)\n`,
        'CONTAINS',
      ],
      [
        'an unbound type.__delattr__ on the class',
        'plugin.py',
        'from resource import Resource\ntype.__delattr__(Resource, "close")\n',
        'CONTAINS',
      ],
      [
        'a splatted object.__setattr__',
        'plugin.py',
        `${yielded}args = (item, "close", None)\nobject.__setattr__(*args)\n`,
        'CONTAINS',
      ],
      [
        'an object.__setattr__ of an unrelated attribute',
        'plugin.py',
        `${yielded}object.__setattr__(item, "note", True)\nitem.__setattr__("note", True)\n`,
        'OWNS_RESOURCE',
      ],
      ['an aliased setattr in a module', 'plugin.py', aliased, 'CONTAINS'],
      [
        'an aliased setattr in a notebook cell',
        'plugin.ipynb',
        notebook(['import os\n', aliased]),
        'CONTAINS',
      ],
      [
        'an unrelated notebook cell',
        'plugin.ipynb',
        notebook(['import os\n', 'from resource import Resource\nvalue = Resource()\n']),
        'OWNS_RESOURCE',
      ],
    ],
    'records %s',
    async (_label, name, source, relation) => {
      const repo = await mkdtemp(join(tmpdir(), 'gitnexus-unplaced-cleanup-'));
      try {
        await writeFile(join(repo, 'resource.py'), resource);
        await writeFile(join(repo, 'dependency.py'), dependency);
        if (source) await writeFile(join(repo, name), source);
        const { graph } = await runPipelineFromRepo(repo, () => {}, {});
        const provide = graph.nodes.find(
          (node) => node.label === 'Function' && node.properties.name === 'provide',
        )!;
        const edges = graph.relationships.filter(
          (edge) =>
            edge.sourceId === provide.id &&
            (edge.type === 'OWNS_RESOURCE' ||
              (edge.type === 'CONTAINS' && edge.reason.includes('ownership unknown'))),
        );
        assert.deepEqual(
          edges.map((edge) => edge.type),
          [relation],
        );
        assert.equal(
          graph.relationships.some((edge) => edge.type === 'CLEANUP_AT'),
          relation === 'OWNS_RESOURCE',
        );
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    },
  );
});

it(
  'follows builtins.next under an alias, a namespace, a copy and a walrus (CPython 3.13)',
  { timeout: 120_000 },
  async () => {
    // `python3.13 run.py` in the fixture asserts every spelling is builtins.next:
    // the patched generators' cleanup runs the replacement, owner_Untouched's
    // runs its declared close. Unresolved spellings used to mark every `close`
    // lifetime unknown, owner_Untouched's included.
    const repo = fileURLToPath(
      new URL('../../../../../test/fixtures/python-builtin-next-aliases/', import.meta.url),
    );
    const { graph } = await runPipelineFromRepo(repo, () => {}, {});
    const edgesOf = (name: string) => {
      const owner = graph.nodes.find((node) => node.properties.name === `owner_${name}`);
      if (!owner) throw new Error(`Missing owner_${name}`);
      return graph.relationships.filter((edge) => edge.sourceId === owner.id);
    };
    for (const name of ['Aliased', 'Namespaced', 'Copied', 'Walrus']) {
      const edges = edgesOf(name);
      assert.deepEqual(
        edges.filter((edge) => edge.type === 'OWNS_RESOURCE'),
        [],
        name,
      );
      const unknown = edges.filter((edge) => edge.reason.includes('ownership unknown'));
      assert.deepEqual(
        unknown.map((edge) => edge.reason),
        ['cleanup call site (ownership unknown): indexed code can replace the cleanup method'],
        name,
      );
      assert.partialDeepStrictEqual(graph.getNode(unknown[0].targetId)?.properties, {
        name: 'close call',
        filePath: 'dependencies.py',
      });
    }
    const owned = edgesOf('Untouched').filter((edge) => edge.type === 'OWNS_RESOURCE');
    assert.deepEqual(
      owned.map((edge) => edge.confidence),
      [0.85],
    );
    assertOneObject(
      owned.map((edge) => graph.getNode(edge.targetId)?.properties),
      { name: 'resource', filePath: 'dependencies.py' },
    );
    const cleanup = graph.relationships.filter(
      (edge) => edge.sourceId === owned[0].targetId && edge.type === 'CLEANUP_AT',
    );
    assertOneObject(
      cleanup.map((edge) => graph.getNode(edge.targetId)?.properties),
      { name: 'explicit close', filePath: 'dependencies.py' },
    );
  },
);

// Negative fixtures: `python3.13 run.py` shows the star import rebinds the
// name, so the write lands on a Decoy from helpers rather than a yielded instance.
// `unindexed` star-imports a module outside the index, which may define `next`.
each(
  [['alias'], ['named'], ['same-line'], ['no-import'], ['unindexed']],
  'leaves a next that a star import may rebind unresolved (%s)',
  async (variant) => {
    const repo = fileURLToPath(
      new URL(
        `../../../../../test/fixtures/python-builtin-next-star-rebound/${variant}/`,
        import.meta.url,
      ),
    );
    const { graph } = await runPipelineFromRepo(repo, () => {}, {});
    for (const name of ['owner_Rebound', 'owner_Decoy']) {
      const owner = graph.nodes.find((node) => node.properties.name === name);
      if (!owner) throw new Error(`Missing ${name}`);
      const edges = graph.relationships.filter((edge) => edge.sourceId === owner.id);
      assert.deepEqual(
        edges.filter((edge) => edge.type === 'OWNS_RESOURCE'),
        [],
        name,
      );
      assert.deepEqual(
        edges.filter((edge) => edge.reason.includes('ownership unknown')).map((e) => e.reason),
        [
          'cleanup call site (ownership unknown): cleanup method may be replaced through an unresolved receiver',
        ],
        name,
      );
    }
  },
);

// `python3.13 run.py` in the fixtures: a star import that exports the name as a
// `def` rebinds it, so the builtin mutator never runs and the declared cleanup
// stays. Every other spelling keeps builtins.setattr and replaces the cleanup
// (controls: the star import cannot be shown to rebind the name).
const starRebound = ['Named', 'Alias'];
const starControls = [
  ['StarFirst', 'python-setattr-star-rebound'],
  ['AfterCall', 'python-setattr-star-rebound'],
  ['NotExported', 'python-setattr-star-rebound'],
  ['ReexportAssign', 'python-setattr-star-rebound'],
  ['ReexportImport', 'python-setattr-star-rebound'],
  ['Redefined', 'python-setattr-star-rebound'],
  ['ConditionalStar', 'python-setattr-star-rebound'],
  ['ConditionalDef', 'python-setattr-star-rebound'],
  ['Forwarded', 'python-setattr-star-forwarded'],
];
each(
  [
    ...starRebound.map((name) => [name, 'python-setattr-star-rebound', true] as const),
    ...starControls.map(([name, dir]) => [name, dir, false] as const),
  ],
  'keeps a builtin setattr only where a later star import is shown to rebind it (%s)',
  async (name, dir, rebound) => {
    const repo = fileURLToPath(new URL(`../../../../../test/fixtures/${dir}/`, import.meta.url));
    const { graph } = await runPipelineFromRepo(repo, () => {}, {});
    const owner = graph.nodes.find((node) => node.properties.name === `owner_${name}`);
    if (!owner) throw new Error(`Missing owner_${name}`);
    const edges = graph.relationships.filter((edge) => edge.sourceId === owner.id);
    const owned = edges.filter((edge) => edge.type === 'OWNS_RESOURCE');
    const unknown = edges.filter((edge) => edge.reason.includes('ownership unknown'));
    if (!rebound) {
      assert.deepEqual(owned, []);
      assert.equal(unknown.length, 1);
      return;
    }
    assert.deepEqual(unknown, []);
    assertOneObject(
      owned.map((edge) => graph.getNode(edge.targetId)?.properties),
      { name: 'resource', filePath: 'dependencies.py' },
    );
    const cleanup = graph.relationships.filter(
      (edge) => edge.sourceId === owned[0].targetId && edge.type === 'CLEANUP_AT',
    );
    assertOneObject(
      cleanup.map((edge) => graph.getNode(edge.targetId)?.properties),
      { name: 'explicit close', filePath: 'dependencies.py' },
    );
  },
);

// `python3.13 run.py`: the later of two star imports binds setattr to a `def`
// that replaces another class's close, so Apparent keeps its cleanup and Other
// loses it. Mixed candidates keep the builtin write, so Apparent stays unknown,
// and the helper's own write must keep Other from a certified OWNS_RESOURCE.
it(
  'never certifies a class that a star-imported setattr replaces (mixed candidates)',
  { timeout: 120_000 },
  async () => {
    const repo = fileURLToPath(
      new URL('../../../../../test/fixtures/python-setattr-star-mixed/', import.meta.url),
    );
    const { graph } = await runPipelineFromRepo(repo, () => {}, {});
    for (const name of ['owner_Apparent', 'owner_Other']) {
      const owner = graph.nodes.find((node) => node.properties.name === name);
      if (!owner) throw new Error(`Missing ${name}`);
      const edges = graph.relationships.filter((edge) => edge.sourceId === owner.id);
      assert.deepEqual(
        edges.filter((edge) => edge.type === 'OWNS_RESOURCE'),
        [],
        name,
      );
      assert.deepEqual(
        edges.filter((edge) => edge.reason.includes('ownership unknown')).map((e) => e.reason),
        ['cleanup call site (ownership unknown): indexed code can replace the cleanup method'],
        name,
      );
    }
  },
);

// `python3.13 run.py` in each fixture. A bare `next` is builtins.next unless a
// star import binds it. The index may only call it the builtin when every star
// import resolves to indexed modules that cannot bind it. The doubted rows end
// with `unknown` because the index cannot read the binding (or the module).
each(
  [
    ['plain', true],
    ['hidden', true],
    ['binds', false],
    ['via-star', false],
    ['dynamic-all', false],
    ['globals', false],
    ['stdlib', false],
    ['via-unindexed', false],
  ] as const,
  'trusts a bare next only when no star import can bind it (%s)',
  async (variant, trusted) => {
    const repo = fileURLToPath(
      new URL(
        `../../../../../test/fixtures/python-builtin-next-star-index/${variant}/`,
        import.meta.url,
      ),
    );
    const { graph } = await runPipelineFromRepo(repo, () => {}, {});
    const edgesOf = (name: string) => {
      const owner = graph.nodes.find((node) => node.properties.name === name);
      if (!owner) throw new Error(`Missing ${name}`);
      return graph.relationships.filter((edge) => edge.sourceId === owner.id);
    };
    const reasons = ['owner_Subject', 'owner_Bystander'].map((name) =>
      edgesOf(name)
        .filter((edge) => edge.reason.includes('ownership unknown'))
        .map((edge) => edge.reason),
    );
    const unresolved =
      'cleanup call site (ownership unknown): cleanup method may be replaced through an unresolved receiver';
    assert.deepEqual(
      reasons,
      trusted
        ? [
            ['cleanup call site (ownership unknown): indexed code can replace the cleanup method'],
            [],
          ]
        : [[unresolved], [unresolved]],
    );
    const owned = edgesOf('owner_Bystander').filter((edge) => edge.type === 'OWNS_RESOURCE');
    assert.deepEqual(
      edgesOf('owner_Subject').filter((edge) => edge.type === 'OWNS_RESOURCE'),
      [],
    );
    if (!trusted) {
      assert.deepEqual(owned, []);
      return;
    }
    assertOneObject(
      owned.map((edge) => graph.getNode(edge.targetId)?.properties),
      { name: 'resource', filePath: 'dependencies.py' },
    );
    const cleanup = graph.relationships.filter(
      (edge) => edge.sourceId === owned[0].targetId && edge.type === 'CLEANUP_AT',
    );
    assertOneObject(
      cleanup.map((edge) => graph.getNode(edge.targetId)?.properties),
      { name: 'explicit close', filePath: 'dependencies.py' },
    );
  },
);
