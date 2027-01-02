import { describe, expect, it, findDanglingEdges } from '../../../support/fixtures.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  closeLbug,
  executeQuery,
  initLbug,
  loadGraphToLbug,
} from '../../../../../dist/core/lbug/lbug-adapter.js';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';
import {
  loadParseCache,
  loadParseCacheFiles,
  pruneCache,
  saveParseCache,
} from '../../../../../dist/storage/parse-cache.js';
import {
  clearParsedFileStore,
  loadParsedFilesForPaths,
} from '../../../../../dist/storage/parsedfile-store.js';
import {
  loadFileResultStore,
  pinFileResults,
} from '../../../../../dist/storage/file-result-store.js';
import { runtimeParseIdentity } from '../../../bundled-worker.mjs';
import { createTempDir } from '../../../../../test/helpers/test-db.js';
import { parseFilesWithWorkers } from '../../../support/worker.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { typescriptModuleExports } from '../../../../../dist/core/ingestion/languages/typescript/module-exports.js';

describe('named class-expression owners through the real parse worker', () => {
  it('keeps private names and declared values separate across nested JSDoc casts', async () => {
    const { data } = await parseFilesWithWorkers([
      {
        path: 'published.js',
        content: `export const Visible = ((class Inside {}));
export const Cast = (/** @type {any} */ (class Hidden {}));
/** @type {any} */
export const Opaque = class Private {};`,
      },
    ]);
    const published = typescriptModuleExports(data.parsedFiles[0]);
    expect([...published.keys()].sort()).toEqual(['Cast', 'Opaque', 'Visible']);
    expect(published.get('Cast')?.type).toBe('Const');
    expect(published.get('Opaque')?.type).toBe('Const');
    expect(published.get('Visible')?.type).toBe('Class');
  });

  it.each(['ts', 'js'])(
    'binds immutable class expressions and preserves private names in .%s',
    async (ext) => {
      const lib = `library.${ext}`;
      const app = `app.${ext}`;
      const main = 'View@1:20';
      const named = 'Hidden@2:23';
      const inner = 'Hidden@4:39';
      const split = 'Split@8:21.run#0';
      const opaque = ext === 'ts' ? 'const Opaque: any' : '/** @type {any} */\nconst Opaque';
      await assertCachedCalls(
        {
          [lib]: `class Base { ping() {} }
export const View = class extends Base { render() {} static setup() {} };
export const Named = ((class Hidden extends Base { run() { Hidden.prepare(); } static prepare() {} }));
export function local() { return new View().render(); }
export function inner() { const View = class Hidden { render() {} }; return new View().render(); }
let Changed = class First { render() {} };
if (Math.random()) Changed = class Last { render() {} };
export function reassigned() { return new Changed().render(); }
export const Split = class { run() { this.work(); } static run() {} work() {} };
export function instance() { new Split().run(); }
export function direct() { Split.run(); }
${opaque} = class Specific { run() {} };
export function erased() { new Opaque().run(); }`,
          [app]: `import { View as Page, Named } from './library.js';
class Hidden { run() {} }
export function call() { const view = new Page(); view.render(); Page.setup(); view.ping(); }
export function named() { new Named().run(); Named.prepare(); }
export function unrelated() { new Hidden().run(); }`,
        },
        [
          `Function:${lib}:local -> Class:${lib}:${main}`,
          `Function:${lib}:local -> Method:${lib}:${main}.render#0`,
          `Function:${lib}:inner -> Class:${lib}:${inner}`,
          `Function:${lib}:inner -> Method:${lib}:${inner}.render#0`,
          `Function:${lib}:instance -> Class:${lib}:Split@8:21`,
          `Function:${lib}:instance -> Method:${lib}:${split}@9:29`,
          `Function:${lib}:direct -> Method:${lib}:${split}@9:52`,
          `Method:${lib}:${split}@9:29 -> Method:${lib}:Split@8:21.work#0`,
          `Function:${app}:call -> Class:${lib}:${main}`,
          `Function:${app}:call -> Method:${lib}:${main}.render#0`,
          `Function:${app}:call -> Method:${lib}:${main}.setup#0`,
          `Function:${app}:call -> Method:${lib}:Base.ping#0`,
          `Function:${app}:named -> Class:${lib}:${named}`,
          `Function:${app}:named -> Method:${lib}:${named}.run#0`,
          `Function:${app}:named -> Method:${lib}:${named}.prepare#0`,
          `Method:${lib}:${named}.run#0 -> Method:${lib}:${named}.prepare#0`,
          `Function:${app}:unrelated -> Class:${app}:Hidden`,
          `Function:${app}:unrelated -> Method:${app}:Hidden.run#0`,
        ],
      );
    },
  );

  it.each([
    ['ts', '#0'],
    ['tsx', '#0'],
    ['vue', ''],
  ])(
    'keeps method-local type alias owners aligned with their members in .%s',
    async (extension, methodSuffix) => {
      const source = `class Named {
  m() { type Shape = { p: number; f(): void }; }
}
const Expr = class Internal {
  m() { type Local = { value: string; run(): void }; }
};`;
      const file = `alias.${extension}`;
      const { graph } = await parseFilesWithWorkers([
        {
          path: file,
          content: extension === 'vue' ? `<script setup lang="ts">\n${source}\n</script>` : source,
        },
      ]);
      for (const [name, property, method] of [
        ['Shape', 'p', 'f'],
        ['Local', 'value', 'run'],
      ]) {
        const owner = `TypeAlias:${file}:${name}`;
        expect(graph.getNode(owner)).toBeDefined();
        const members = graph.relationships.filter(
          (edge) =>
            edge.sourceId === owner && (edge.type === 'HAS_PROPERTY' || edge.type === 'HAS_METHOD'),
        );
        expect(members.map((edge) => edge.targetId).sort()).toEqual([
          `Method:${file}:${name}.${method}${methodSuffix}`,
          `Property:${file}:${name}.${property}`,
        ]);
        for (const edge of members) expect(graph.getNode(edge.targetId)).toBeDefined();
      }
      expect(
        graph.relationships.filter(
          (edge) =>
            (edge.type === 'HAS_METHOD' || edge.type === 'HAS_PROPERTY') &&
            (!graph.getNode(edge.sourceId) || !graph.getNode(edge.targetId)),
        ),
      ).toEqual([]);
    },
  );

  it('persists method-local type alias member relationships through native COPY', async () => {
    const temp = await createTempDir();
    try {
      await fs.writeFile(
        path.join(temp.dbPath, 'alias.ts'),
        'class Named { m() { type Shape = { p: number; f(): void }; } }',
      );
      const result = await runPipelineFromRepo(temp.dbPath, () => {}, { workerPoolSize: 1 });
      expect(result.usedWorkerPool).toBe(true);
      await initLbug(path.join(temp.dbPath, 'lbug'), { skipFts: true });
      await loadGraphToLbug(result.graph, temp.dbPath, path.join(temp.dbPath, 'storage'));
      const aliases = await executeQuery('MATCH (a:TypeAlias) RETURN a.id AS id');
      expect(aliases.map((row) => row.id)).toEqual(['TypeAlias:alias.ts:Shape']);
      const members = await executeQuery(
        "MATCH (a:TypeAlias)-[r:CodeRelation]->(m) WHERE r.type IN ['HAS_METHOD', 'HAS_PROPERTY'] RETURN a.id AS owner, m.id AS member, r.type AS type ORDER BY type",
      );
      expect(members).toEqual([
        {
          owner: 'TypeAlias:alias.ts:Shape',
          member: 'Method:alias.ts:Shape.f#0',
          type: 'HAS_METHOD',
        },
        {
          owner: 'TypeAlias:alias.ts:Shape',
          member: 'Property:alias.ts:Shape.p',
          type: 'HAS_PROPERTY',
        },
      ]);
    } finally {
      await closeLbug();
      await temp.cleanup();
    }
  });

  it.each(['ts', 'tsx', 'js', 'mjs'])(
    'resolves a declaration shadowing an outer class inside an expression in .%s',
    async (extension) => {
      const temp = await createTempDir();
      try {
        await fs.writeFile(
          path.join(temp.dbPath, `shadow.${extension}`),
          'class Local {} const A = class Outer { m() { class Local {} return new Local(); } };',
        );
        const result = await runPipelineFromRepo(temp.dbPath, () => {}, { workerPoolSize: 1 });
        const locals = result.graph.nodes.filter(
          (node) => node.label === 'Class' && node.properties.name === 'Local',
        );
        expect(locals).toHaveLength(2);
        const inner = locals.find((node) => node.id.includes('.Local'))!;
        expect(inner).toBeDefined();
        const method = result.graph.nodes.find(
          (node) => node.label === 'Method' && node.properties.name === 'm',
        )!;
        const calls = result.graph.relationships.filter(
          (edge) => edge.type === 'CALLS' && edge.sourceId === method.id,
        );
        expect(calls.map((edge) => edge.targetId)).toEqual([inner.id]);
      } finally {
        await temp.cleanup();
      }
    },
  );
  it.each([
    { language: 'JavaScript', ext: 'mjs', grouped: false },
    { language: 'parenthesized JavaScript', ext: 'mjs', grouped: true },
    { language: 'parenthesized TypeScript', ext: 'mts', grouped: true },
    { language: 'parenthesized JSX', ext: 'jsx', grouped: true },
  ])(
    'resolves an anonymous $language default class and calls through its imported binding',
    async ({ ext, grouped }) => {
      const temp = await createTempDir();
      try {
        const source = `source.${ext}`;
        const consumer = `consumer.${ext}`;
        const classValue = `class extends Base {
  run() {
    helper();
    const Bound = class Named { keep() {} };
    return ((class { run() {} static hidden() {} field = 1; static staticField = 2; }));
  }
  static setup() { helper(); }
}`;
        await fs.writeFile(
          path.join(temp.dbPath, source),
          `function helper() {}
class Base { inherited() {} }
export default ${grouped ? `(/* outer */((${classValue} /* inner */)))` : classValue}`,
        );
        await fs.writeFile(
          path.join(temp.dbPath, consumer),
          `import Service from './${source}';
export function use() { const service = new Service(); service.run(); Service.setup(); service.inherited(); }`,
        );
        const { graph } = await runPipelineFromRepo(temp.dbPath, () => {}, { workerPoolSize: 1 });
        const owners = graph.nodes.filter(
          (node) => node.label === 'Class' && node.properties.name === 'default',
        );
        expect(owners).toHaveLength(1);
        const owner = owners[0]!;
        expect(
          [...graph.iterRelationshipsByType('EXTENDS')].map((edge) => [
            edge.sourceId,
            edge.targetId,
          ]),
        ).toEqual([[owner.id, `Class:${source}:Base`]]);
        const methods = graph.relationships
          .filter((edge) => edge.type === 'HAS_METHOD' && edge.sourceId === owner.id)
          .map((edge) => edge.targetId);
        expect(methods.map((id) => graph.getNode(id)?.properties.name).sort()).toEqual([
          'run',
          'setup',
        ]);
        const nested = graph.nodes.find(
          (node) => node.label === 'Class' && node.properties.name === 'Named',
        )!;
        expect(
          [...graph.iterRelationshipsByType('HAS_METHOD')]
            .filter((edge) => edge.sourceId === nested.id)
            .map((edge) => graph.getNode(edge.targetId)?.properties.name),
        ).toEqual(['keep']);
        expect(
          graph.nodes.filter((node) => node.label === 'Method' && node.properties.name === 'run'),
        ).toHaveLength(2);
        expect(
          graph.nodes
            .filter((node) => node.label === 'Property')
            .map((node) => node.properties.name)
            .sort(),
        ).toEqual(['field', 'staticField']);
        expect(
          [...graph.iterRelationshipsByType('HAS_PROPERTY')].filter(
            (edge) => edge.sourceId === owner.id,
          ),
        ).toEqual([]);
        const calls = [...graph.iterRelationshipsByType('CALLS')];
        expect(
          calls
            .filter((edge) => edge.sourceId === `Function:${consumer}:use`)
            .map((edge) => edge.targetId)
            .sort(),
        ).toEqual([owner.id, ...methods, `Method:${source}:Base.inherited#0`].sort());
        expect(
          calls
            .filter((edge) => edge.targetId === `Function:${source}:helper`)
            .map((edge) => edge.sourceId)
            .sort(),
        ).toEqual(methods.sort());
      } finally {
        await temp.cleanup();
      }
    },
  );

  it.each(['ts', 'js'])(
    'keeps declaration and anonymous-expression controls in .%s',
    async (extension) => {
      const { graph } = await parseFilesWithWorkers([
        {
          path: `control.${extension}`,
          content:
            'class Control { status = 1; run() {} } const Anonymous = class { value = 2; method() {} }; void (class { ignored() {} });',
        },
      ]);
      expect(
        graph.nodes
          .filter((node) => node.label === 'Class')
          .map((node) => node.properties.name)
          .sort(),
      ).toEqual(['Anonymous', 'Control']);
      const expression = `Class:control.${extension}:Anonymous@0:57`;
      expect(graph.getNode(expression)).toBeDefined();
      expect(
        graph.relationships
          .filter((edge) => edge.sourceId === expression)
          .map((edge) => graph.getNode(edge.targetId)?.properties.name)
          .sort(),
      ).toEqual(['method', 'value']);
      const owner = graph.getNode(`Class:control.${extension}:Control`);
      expect(owner).toBeDefined();
      const edges = graph.relationships.filter((edge) => edge.sourceId === owner!.id);
      expect(edges.map((edge) => graph.getNode(edge.targetId)?.properties.name).sort()).toEqual([
        'run',
        'status',
      ]);
    },
  );
  it.each(['ts', 'tsx', 'js', 'mjs'])(
    'retains the class and its members in .%s',
    async (extension) => {
      const { graph } = await parseFilesWithWorkers([
        {
          path: `mock.${extension}`,
          content: `vi.mock('api', () => ({
  ApiError: class ApiError extends Error {
    status = 500;
    messageForUser() { return 'Failed'; }
  },
}));`,
        },
      ]);
      const owner = graph.nodes.find(
        (node) => node.label === 'Class' && node.properties.name === 'ApiError',
      );
      expect(owner).toBeDefined();
      expect(owner!.properties).toMatchObject({
        filePath: `mock.${extension}`,
        startLine: 1,
        endLine: 4,
      });
      const edges = graph.relationships.filter(
        (edge) => edge.type === 'HAS_METHOD' || edge.type === 'HAS_PROPERTY',
      );
      expect(edges).toHaveLength(2);
      expect(edges.map((edge) => graph.getNode(edge.targetId)?.properties.name).sort()).toEqual([
        'messageForUser',
        'status',
      ]);
      expect(
        graph.nodes.find((node) => node.properties.name === 'messageForUser')!.properties
          .parameterCount,
      ).toBe(0);
      expect(
        graph.nodes.find((node) => node.properties.name === 'status')!.properties.isStatic,
      ).toBe(false);
      for (const edge of edges) {
        expect(edge.sourceId).toBe(owner!.id);
        expect(graph.getNode(edge.sourceId)).toBeDefined();
        expect(graph.getNode(edge.targetId)).toBeDefined();
      }
    },
  );

  it('retains a TypeScript constructor parameter property on its expression owner', async () => {
    const { graph } = await parseFilesWithWorkers([
      {
        path: 'parameter.ts',
        content: `vi.mock('api', () => ({
  ApiError: class ApiError extends Error {
    constructor(public readonly status: number) { super('HTTP ' + status); }
  },
}));`,
      },
    ]);
    const owner = graph.nodes.find(
      (node) => node.label === 'Class' && node.properties.name === 'ApiError',
    );
    expect(owner).toBeDefined();
    const property = graph.nodes.find(
      (node) => node.label === 'Property' && node.properties.name === 'status',
    );
    expect(property).toBeDefined();
    expect(property!.id).toBe('Property:parameter.ts:ApiError@1:12.status');
    expect(graph.relationships).toContainEqual(
      expect.objectContaining({
        type: 'HAS_PROPERTY',
        sourceId: owner!.id,
        targetId: property!.id,
      }),
    );
    for (const edge of graph.relationships.filter(
      (edge) => edge.type === 'HAS_METHOD' || edge.type === 'HAS_PROPERTY',
    )) {
      expect(graph.getNode(edge.sourceId)).toBeDefined();
      expect(graph.getNode(edge.targetId)).toBeDefined();
    }
  });

  it.each(['ts', 'tsx', 'js', 'mjs'])(
    'keeps nested expression members distinct from declarations in .%s',
    async (extension) => {
      const { graph } = await parseFilesWithWorkers([
        {
          path: `nested.${extension}`,
          content: `class ApiError { status = 200; messageForUser() { return 'outer'; } }
class Holder {
  nested = class ApiError { status = 500; messageForUser() { return 'inner'; } };
}`,
        },
      ]);
      const owners = graph.nodes.filter(
        (node) => node.label === 'Class' && node.properties.name === 'ApiError',
      );
      expect(owners).toHaveLength(2);
      expect(new Set(owners.map((node) => node.id)).size).toBe(2);
      const memberIds = new Set<string>();
      for (const owner of owners) {
        const edges = graph.relationships.filter(
          (edge) =>
            edge.sourceId === owner.id &&
            (edge.type === 'HAS_METHOD' || edge.type === 'HAS_PROPERTY'),
        );
        expect(edges.map((edge) => graph.getNode(edge.targetId)?.properties.name).sort()).toEqual([
          'messageForUser',
          'status',
        ]);
        edges.forEach((edge) => memberIds.add(edge.targetId));
      }
      expect(memberIds.size).toBe(4);
      for (const edge of graph.relationships.filter(
        (edge) => edge.type === 'HAS_METHOD' || edge.type === 'HAS_PROPERTY',
      )) {
        expect(graph.getNode(edge.sourceId)).toBeDefined();
        expect(graph.getNode(edge.targetId)).toBeDefined();
      }
    },
  );

  it.each(['ts', 'tsx', 'js', 'mjs'])(
    'distinguishes same-named expressions in sibling methods in .%s',
    async (extension) => {
      const { graph } = await parseFilesWithWorkers([
        {
          path: `siblings.${extension}`,
          content: `class Holder {
  first() { return class Local { status = 1; run() {} }; }
  second() { return class Local { status = 2; run() {} }; }
}`,
        },
      ]);
      const owners = graph.nodes.filter(
        (node) => node.label === 'Class' && node.properties.name === 'Local',
      );
      expect(owners).toHaveLength(2);
      const targets = new Set<string>();
      for (const owner of owners) {
        const edges = graph.relationships.filter(
          (edge) =>
            edge.sourceId === owner.id &&
            (edge.type === 'HAS_METHOD' || edge.type === 'HAS_PROPERTY'),
        );
        expect(edges.map((edge) => graph.getNode(edge.targetId)?.properties.name).sort()).toEqual([
          'run',
          'status',
        ]);
        for (const edge of edges) {
          targets.add(edge.targetId);
          const member = graph.getNode(edge.targetId)!;
          expect(member.properties.startLine).toBe(owner.properties.startLine);
        }
      }
      expect(targets.size).toBe(4);
    },
  );

  it.each(['ts', 'tsx', 'js', 'mjs'])(
    'resolves expression members and keeps self names internal in .%s',
    async (extension) => {
      const temp = await createTempDir();
      try {
        await fs.writeFile(
          path.join(temp.dbPath, `self.${extension}`),
          `class Holder { child = class Child { p=1; m(){return this.p;} }; }
const X = class Named { static s() {} m() { Named.s(); } };
Named.s();`,
        );
        const result = await runPipelineFromRepo(temp.dbPath, () => {}, { workerPoolSize: 1 });
        const member = (ownerName: string, memberName: string) => {
          const owner = result.graph.nodes.find(
            (node) => node.label === 'Class' && node.properties.name === ownerName,
          )!;
          expect(owner).toBeDefined();
          const edge = result.graph.relationships.find(
            (edge) =>
              edge.sourceId === owner.id &&
              (edge.type === 'HAS_METHOD' || edge.type === 'HAS_PROPERTY') &&
              result.graph.getNode(edge.targetId)?.properties.name === memberName,
          );
          expect(edge).toBeDefined();
          return edge!.targetId;
        };
        expect(result.graph.relationships).toContainEqual(
          expect.objectContaining({
            type: 'ACCESSES',
            sourceId: member('Child', 'm'),
            targetId: member('Child', 'p'),
          }),
        );
        const staticId = member('Named', 's');
        const calls = result.graph.relationships.filter(
          (edge) => edge.type === 'CALLS' && edge.targetId === staticId,
        );
        expect(calls).toHaveLength(1);
        expect(calls[0]!.sourceId).toBe(member('Named', 'm'));
        expect(
          findDanglingEdges(result, ['HAS_METHOD', 'HAS_PROPERTY', 'CALLS', 'ACCESSES']),
        ).toEqual([]);
      } finally {
        await temp.cleanup();
      }
    },
  );

  it('preserves owners through the full pipeline, both durable caches, and native COPY', async () => {
    const temp = await createTempDir();
    const repo = path.join(temp.dbPath, 'repo');
    const storage = path.join(temp.dbPath, 'storage');
    const identity = await runtimeParseIdentity();
    const extensions = ['ts', 'tsx', 'js', 'mjs'];
    const source = `class ApiError { status = 200; messageForUser() { return 'outer'; } }
vi.mock('api', () => ({
  ApiError: class MockError extends Error { status = 500; messageForUser() { return 'mock'; } },
}));
class Holder {
  nested = class ApiError { status = 501; messageForUser() { return 'inner'; } };
}`;
    try {
      await fs.mkdir(repo);
      for (const extension of extensions)
        await fs.writeFile(path.join(repo, `mock.${extension}`), source);
      const coldCache = await loadParseCache(storage, identity, storage);
      const cold = await runPipelineFromRepo(repo, () => {}, {
        workerPoolSize: 1,
        parseCache: coldCache,
      });
      expect(cold.usedWorkerPool).toBe(true);
      expect(cold.reparsedFileCount).toBe(4);
      expect(cold.parseCacheHitFileCount).toBe(0);
      expect(cold.scopeExtractionFailures).toEqual([]);

      const assertOwners = (result: typeof cold) => {
        expect(findDanglingEdges(result, ['HAS_METHOD', 'HAS_PROPERTY'])).toEqual([]);
        for (const extension of extensions) {
          for (const name of ['ApiError', 'MockError@2:12', 'Holder.ApiError@5:11']) {
            const ownerId = `Class:mock.${extension}:${name}`;
            expect(result.graph.getNode(ownerId)).toBeDefined();
            const edges = result.graph.relationships.filter(
              (edge) =>
                edge.sourceId === ownerId &&
                (edge.type === 'HAS_METHOD' || edge.type === 'HAS_PROPERTY'),
            );
            expect(
              edges.map((edge) => result.graph.getNode(edge.targetId)?.properties.name).sort(),
            ).toEqual(['messageForUser', 'status']);
            expect(edges.map((edge) => edge.targetId).sort()).toEqual([
              `Method:mock.${extension}:${name}.messageForUser#0`,
              `Property:mock.${extension}:${name}.status`,
            ]);
          }
        }
      };
      assertOwners(cold);
      pruneCache(coldCache, coldCache.usedKeys);
      await saveParseCache(storage, coldCache);
      await clearParsedFileStore(storage);
      const durable = await loadFileResultStore(
        path.join(storage, 'parse-cache', 'files'),
        identity.base,
      );
      await pinFileResults(durable, [...durable.records.keys()], storage);
      const paths = new Set([...durable.records.values()].map((record) => record.path));
      expect([...paths].sort()).toEqual(extensions.map((extension) => `mock.${extension}`).sort());
      const parsed = await loadParsedFilesForPaths(storage, paths);
      expect(parsed.size).toBe(4);
      for (const file of parsed.values()) {
        expect(file.scopes.filter((scope) => scope.kind === 'Class')).toHaveLength(4);
        expect(
          file.localDefs
            .filter((definition) => definition.type === 'Property')
            .map((definition) => definition.qualifiedName)
            .sort(),
        ).toEqual([
          'ApiError.status',
          'Holder.ApiError@5:11.status',
          'Holder.nested',
          'MockError@2:12.status',
        ]);
      }

      const warmCache = await loadParseCache(storage, identity, storage);
      const facts = await loadParseCacheFiles(warmCache, [...durable.records.values()], storage);
      expect(facts.size).toBe(4);
      // Scope artifacts remain separately loaded from the pinned disk snapshot.
      expect([...facts.values()].flatMap((part) => part.parsedFiles)).toEqual([]);
      const warm = await runPipelineFromRepo(repo, () => {}, {
        workerPoolSize: 1,
        parseCache: warmCache,
      });
      expect(warm.usedWorkerPool).toBe(false);
      expect(warm.reparsedFileCount).toBe(0);
      expect(warm.parseCacheHitFileCount).toBe(4);
      expect(warm.scopeExtractionFailures).toEqual([]);
      assertOwners(warm);
      const members = (result: typeof cold) =>
        result.graph.relationships
          .filter((edge) => edge.type === 'HAS_METHOD' || edge.type === 'HAS_PROPERTY')
          .map((edge) => `${edge.type}:${edge.sourceId}->${edge.targetId}`)
          .sort();
      expect(members(warm)).toEqual(members(cold));

      await initLbug(path.join(temp.dbPath, 'lbug'), { skipFts: true });
      const loaded = await loadGraphToLbug(warm.graph, repo, storage);
      expect(loaded.warnings).toEqual([]);
      expect(loaded.skippedRels).toBe(0);
      const rows = await executeQuery(
        "MATCH (c:Class)-[r:CodeRelation]->(m) WHERE r.type IN ['HAS_METHOD', 'HAS_PROPERTY'] RETURN c.id AS owner, m.id AS member, r.type AS type",
      );
      expect(rows.map((row) => `${row.type}:${row.owner}->${row.member}`).sort()).toEqual(
        members(warm),
      );
      const classes = await executeQuery('MATCH (c:Class) RETURN c.id AS id');
      expect(classes).toHaveLength(16);
    } finally {
      await closeLbug();
      await clearParsedFileStore(storage);
      await temp.cleanup();
    }
  }, 120000);
});
