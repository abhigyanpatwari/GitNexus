/**
 * Integration test: IMPORTS-only BFS nodes must not inflate risk tier.
 *
 * Shape A (#3602, Interface + USES consumer): an exported Interface declared
 * in a heavily-imported module has 1 real caller (USES edge) but 120 file
 * importers (IMPORTS edges via the #480 file seed). Before the fix,
 * `scoreImpactRisk` counted all 121 nodes as direct callers, hitting HIGH.
 *
 * Shape B (#3602 Repro 1, module-scope CALLS): a Function called at module
 * scope (e.g. `export const auth = { adapter: makeAdapter() }`) has 1 CALLS
 * edge from its declaring file, but 100 route files import that file. The BFS
 * walks: depth 1 = File via CALLS, depth 2 = 100 route files via IMPORTS.
 * Those 100 transitive imports should appear in the imports-only count.
 *
 * The fix excludes nodes reached exclusively via IMPORTS from the counts fed
 * to `scoreImpactRisk`, while keeping `impactedCount` at its total-walk
 * value for backward compatibility.
 *
 * File targets are exempt: for a File node the question IS "who imports this
 * file?", so IMPORTS edges are the correct evidence for risk scoring.
 *
 * Scope: this PR addresses risk tier inflation (#3602 suggestion 2). The
 * remaining #3602 concerns — non-exported declaration callers (Repro 2),
 * epistemic exactness (suggestion 3), and stale-index diagnostics — are
 * separate follow-ups.
 */
import { beforeAll, expect, it, vi } from 'vitest';
import * as pool from '../../src/core/lbug/pool-adapter.js';
import { MODULE_MEMBERSHIP_REASON } from '../../src/core/graph/edge-reasons.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';
import { withTestLbugDB, type IndexedDBHandle } from '../helpers/test-indexed-db.js';

vi.mock('../../src/storage/repo-manager.js', () => ({
  listRegisteredRepos: vi.fn().mockResolvedValue([]),
  cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
  findSiblingClones: vi.fn().mockResolvedValue([]),
}));

const ROUTE_COUNT = 120;
const CALLS_ROUTE_COUNT = 100;
const MIXED_ROUTE_COUNT = 15;

const routeFiles = Array.from(
  { length: ROUTE_COUNT },
  (_, i) =>
    `CREATE (f:File {id: 'File:src/routes/route-${i}.ts', name: 'route-${i}.ts', filePath: 'src/routes/route-${i}.ts', content: ''})`,
);
const routeImports = Array.from(
  { length: ROUTE_COUNT },
  (_, i) =>
    `MATCH (a:File {id:'File:src/routes/route-${i}.ts'}), (b:File {id:'File:src/lib/adapter.ts'}) CREATE (a)-[:CodeRelation {type:'IMPORTS', confidence:1.0, reason:'import', step:0}]->(b)`,
);

// #3602 Repro 1: module-scope CALLS shape. A File has a CALLS edge to a Function
// (module-scope invocation like `export const auth = { adapter: makeAdapter() }`).
// Route files import the declaring file, creating depth-2 IMPORTS fan-out.
const callsRouteFiles = Array.from(
  { length: CALLS_ROUTE_COUNT },
  (_, i) =>
    `CREATE (f:File {id: 'File:src/app/r${i}/route.ts', name: 'route.ts', filePath: 'src/app/r${i}/route.ts', content: ''})`,
);
const callsRouteImports = Array.from(
  { length: CALLS_ROUTE_COUNT },
  (_, i) =>
    `MATCH (a:File {id:'File:src/app/r${i}/route.ts'}), (b:File {id:'File:src/lib/auth.ts'}) CREATE (a)-[:CodeRelation {type:'IMPORTS', confidence:1.0, reason:'import', step:0}]->(b)`,
);

// Both providers store File -> Module IMPORTS. JCL includes name the procedure;
// Swift membership links every source file to its module without naming a use.
const moduleImports = [
  { id: 'Module:jobs/proc.jcl:proc:MYPROC', reason: 'jcl-include' },
  { id: 'Module:swift:__default__', reason: MODULE_MEMBERSHIP_REASON },
] as const;
const SEED = [
  // ── Shape A: Interface with USES consumer + IMPORTS fan-out ──
  // Declaring file
  `CREATE (f:File {id: 'File:src/lib/adapter.ts', name: 'adapter.ts', filePath: 'src/lib/adapter.ts', content: 'export interface AdapterConfig {}'})`,
  // Exported Interface — the target symbol. The #480 file seed adds the declaring
  // File to the BFS frontier for Class/Interface targets, so IMPORTS edges from
  // route files fan out into the walk.
  `CREATE (iface:Interface {id: 'Interface:src/lib/adapter.ts:AdapterConfig', name: 'AdapterConfig', filePath: 'src/lib/adapter.ts', startLine: 1, endLine: 5, isExported: true, content: '', description: ''})`,
  `MATCH (f:File {id:'File:src/lib/adapter.ts'}), (iface:Interface {id:'Interface:src/lib/adapter.ts:AdapterConfig'}) CREATE (f)-[:CodeRelation {type:'DEFINES', confidence:1.0, reason:'', step:0}]->(iface)`,
  // Single real consumer — the only USES edge
  `CREATE (fn:Function {id: 'Function:src/auth.ts:initAuth', name: 'initAuth', filePath: 'src/auth.ts', startLine: 1, endLine: 10, isExported: true, content: '', description: ''})`,
  `MATCH (a:Function {id:'Function:src/auth.ts:initAuth'}), (b:Interface {id:'Interface:src/lib/adapter.ts:AdapterConfig'}) CREATE (a)-[:CodeRelation {type:'USES', confidence:0.85, reason:'type-reference', step:0}]->(b)`,
  // 120 route files that import the declaring module (IMPORTS-only edges).
  // These reach the BFS via the #480 file seed, inflating impactedCount.
  ...routeFiles,
  ...routeImports,
  ...moduleImports.flatMap(({ id, reason }) => [
    `CREATE (:Module {id:'${id}',name:'${id}',filePath:'',startLine:0,endLine:0})`,
    ...Array.from(
      { length: MIXED_ROUTE_COUNT },
      (_, i) =>
        `MATCH (f:File {id:'File:src/routes/route-${i}.ts'}), (m:Module {id:'${id}'}) CREATE (f)-[:CodeRelation {type:'IMPORTS',confidence:1.0,reason:'${reason}'}]->(m)`,
    ),
  ]),
  // The declaring file imports independent dependencies. Counting these as
  // direct uses of the interface would yield HIGH on a downstream walk.
  ...Array.from(
    { length: MIXED_ROUTE_COUNT },
    (_, i) =>
      `MATCH (a:File {id:'File:src/lib/adapter.ts'}) CREATE (a)-[:CodeRelation {type:'IMPORTS', confidence:1.0, reason:'import', step:0}]->(:File {id:'File:src/deps/d${i}.ts', name:'d${i}.ts', filePath:'src/deps/d${i}.ts', content:''})`,
  ),

  // One dependency imports another 100 files. This crosses the downstream
  // total-reach threshold even when the direct count is discounted correctly.
  ...Array.from(
    { length: CALLS_ROUTE_COUNT },
    (_, i) =>
      `MATCH (f:File {id:'File:src/deps/d0.ts'}) CREATE (f)-[:CodeRelation {type:'IMPORTS',confidence:1.0,reason:'import'}]->(:File {id:'File:src/leaves/l${i}.ts',name:'l${i}.ts',filePath:'src/leaves/l${i}.ts',content:''})`,
  ),

  // Every route imports this module. Some also use DirectConfig, which uses LaterConfig.
  ...['DirectConfig', 'LaterConfig'].flatMap((name) => [
    `CREATE (:Interface {id:'Interface:src/lib/adapter.ts:${name}', name:'${name}', filePath:'src/lib/adapter.ts', startLine:6, endLine:8, isExported:true, content:'', description:''})`,
    `MATCH (f:File {id:'File:src/lib/adapter.ts'}), (i:Interface {name:'${name}'}) CREATE (f)-[:CodeRelation {type:'DEFINES', confidence:1.0, reason:'', step:0}]->(i)`,
  ]),
  `MATCH (a:Interface {name:'DirectConfig'}), (b:Interface {name:'LaterConfig'}) CREATE (a)-[:CodeRelation {type:'USES', confidence:1.0, reason:'type-reference', step:0}]->(b)`,
  ...Array.from(
    { length: MIXED_ROUTE_COUNT },
    (_, i) =>
      `MATCH (a:File {id:'File:src/routes/route-${i}.ts'}), (b:Interface {name:'DirectConfig'}) CREATE (a)-[:CodeRelation {type:'USES', confidence:1.0, reason:'type-reference', step:0}]->(b)`,
  ),

  // These memberships are legal in persisted indexes. The same groups appear in the
  // full walk whether the target uses one of their members or only imports its file.
  ...['FlowWitness', 'ModuleWitness'].flatMap((name) => [
    `CREATE (:Interface {id:'Interface:src/lib/adapter.ts:${name}', name:'${name}', filePath:'src/lib/adapter.ts', startLine:10, endLine:11, isExported:true})`,
    `MATCH (f:File {id:'File:src/lib/adapter.ts'}), (n:Interface {name:'${name}'}) CREATE (f)-[:CodeRelation {type:'DEFINES',confidence:1.0}]->(n)`,
  ]),
  `MATCH (a:Interface {name:'FlowWitness'}), (b:Function {name:'initAuth'}) CREATE (a)-[:CodeRelation {type:'USES',confidence:1.0}]->(b)`,
  `CREATE (:Function {id:'Function:src/member.ts:moduleMember', name:'moduleMember', filePath:'src/member.ts'})`,
  `MATCH (a:Interface {name:'ModuleWitness'}), (b:Function {name:'moduleMember'}) CREATE (a)-[:CodeRelation {type:'USES',confidence:1.0}]->(b)`,
  ...Array.from({ length: 5 }, (_, i) => [
    `CREATE (:Process {id:'proc-${i}', heuristicLabel:'Flow ${i}', processType:'cross_community', stepCount:3, entryPointId:'Entry-${i}'})`,
    `CREATE (:Community {id:'comm-${i}', heuristicLabel:'Module ${i}'})`,
    `MATCH (f:File {id:'File:src/deps/d${i}.ts'}), (p:Process {id:'proc-${i}'}) CREATE (f)-[:CodeRelation {type:'STEP_IN_PROCESS',step:2}]->(p)`,
    `MATCH (f:File {id:'File:src/deps/d${i}.ts'}), (c:Community {id:'comm-${i}'}) CREATE (f)-[:CodeRelation {type:'MEMBER_OF'}]->(c)`,
    `MATCH (n:Function {name:'moduleMember'}), (c:Community {id:'comm-${i}'}) CREATE (n)-[:CodeRelation {type:'MEMBER_OF'}]->(c)`,
  ]).flat(),
  ...Array.from(
    { length: 3 },
    (_, i) =>
      `MATCH (n:Function {name:'initAuth'}), (p:Process {id:'proc-${i}'}) CREATE (n)-[:CodeRelation {type:'STEP_IN_PROCESS',step:1}]->(p)`,
  ),

  // These twenty import-only communities outrank the real ones in the displayed top 20.
  ...Array.from({ length: 20 }, (_, i) => [
    `CREATE (:Community {id:'noise-${i}', heuristicLabel:'Imported ${i}'})`,
    `MATCH (f:File), (c:Community {id:'noise-${i}'}) WHERE f.id IN ['File:src/deps/d0.ts','File:src/deps/d1.ts','File:src/deps/d2.ts'] CREATE (f)-[:CodeRelation {type:'MEMBER_OF'}]->(c)`,
  ]).flat(),

  `CREATE (:Community {id:'deep-only', heuristicLabel:'Deep only'})`,
  `MATCH (f:File), (c:Community {id:'deep-only'}) WHERE f.filePath STARTS WITH 'src/leaves/' CREATE (f)-[:CodeRelation {type:'MEMBER_OF'}]->(c)`,

  // ── Shape B: module-scope CALLS + IMPORTS fan-out (#3602 Repro 1) ──
  // File:auth.ts contains a module-scope call to makeAdapter. 100 route files
  // import auth.ts. BFS from makeAdapter: depth 1 = auth.ts (via CALLS),
  // depth 2 = 100 route files (via IMPORTS), all counted as file-only reach.
  `CREATE (authFile:File {id: 'File:src/lib/auth.ts', name: 'auth.ts', filePath: 'src/lib/auth.ts', content: 'export const auth = { adapter: makeAdapter() };'})`,
  `CREATE (makeAdapter:Function {id: 'Function:src/lib/auth.ts:makeAdapter', name: 'makeAdapter', filePath: 'src/lib/auth.ts', startLine: 1, endLine: 3, isExported: false, content: '', description: ''})`,
  `MATCH (f:File {id:'File:src/lib/auth.ts'}), (fn:Function {id:'Function:src/lib/auth.ts:makeAdapter'}) CREATE (f)-[:CodeRelation {type:'DEFINES', confidence:1.0, reason:'', step:0}]->(fn)`,
  `MATCH (f:File {id:'File:src/lib/auth.ts'}), (fn:Function {id:'Function:src/lib/auth.ts:makeAdapter'}) CREATE (f)-[:CodeRelation {type:'CALLS', confidence:0.85, reason:'module-scope', step:0}]->(fn)`,
  ...callsRouteFiles,
  ...callsRouteImports,

  // A Function with zero callers — control case for no-IMPORTS behavior.
  `CREATE (orphan:Function {id: 'Function:src/orphan.ts:orphanFn', name: 'orphanFn', filePath: 'src/orphan.ts', startLine: 1, endLine: 3, isExported: true, content: '', description: ''})`,
];

type BackendHandle = IndexedDBHandle & { _backend?: LocalBackend };

withTestLbugDB(
  'impact-imports-only-risk',
  (handle) => {
    let backend: LocalBackend;
    beforeAll(() => {
      const ext = handle as BackendHandle;
      if (!ext._backend) throw new Error('LocalBackend not initialized');
      backend = ext._backend;
    });

    it('does not inflate risk tier with IMPORTS-only nodes (#3602)', async () => {
      const result = await backend.callTool('impact', {
        target: 'AdapterConfig',
        kind: 'Interface',
        direction: 'upstream',
      });
      expect(result).not.toHaveProperty('error');
      // Total walk still includes all nodes (backward compat)
      expect(result.impactedCount).toBeGreaterThanOrEqual(ROUTE_COUNT + 1);
      // Risk must be LOW — only 1 real consumer (initAuth via USES),
      // not HIGH from 121+ total impacted.
      expect(result.risk).toBe('LOW');
    });

    it('reports imports_only count in summary', async () => {
      const result = await backend.callTool('impact', {
        target: 'AdapterConfig',
        kind: 'Interface',
        direction: 'upstream',
      });
      expect(result.summary.imports_only).toBe(ROUTE_COUNT);
      expect(result.summary.direct).toBeGreaterThanOrEqual(1);
    });

    it.each([
      { id: moduleImports[0].id, risk: 'HIGH', excluded: 0 },
      { id: moduleImports[1].id, risk: 'UNKNOWN', excluded: MIXED_ROUTE_COUNT },
    ])('scores the import evidence for $id', async ({ id, risk, excluded }) => {
      const result = await backend.callTool('impact', {
        target: id,
        target_uid: id,
        direction: 'upstream',
        maxDepth: 1,
      });
      expect(result.summary.direct).toBe(MIXED_ROUTE_COUNT);
      expect(result.summary.imports_only ?? 0).toBe(excluded);
      expect(result.risk).toBe(risk);
    });

    it('scores direct uses even when IMPORTS wins the displayed edge', async () => {
      const result = await backend.callTool('impact', {
        target: 'DirectConfig',
        kind: 'Interface',
        direction: 'upstream',
        maxDepth: 1,
      });
      expect(result.byDepth[1]).toContainEqual(
        expect.objectContaining({ name: 'route-0.ts', relationType: 'IMPORTS' }),
      );
      expect(result.summary.imports_only).toBe(ROUTE_COUNT - MIXED_ROUTE_COUNT);
      expect(result.risk).toBe('HIGH');
    });

    it('credits a later use without counting that file as a direct use', async () => {
      const query = { target: 'LaterConfig', kind: 'Interface', direction: 'upstream' };
      const direct = await backend.callTool('impact', { ...query, maxDepth: 1 });
      const transitive = await backend.callTool('impact', { ...query, maxDepth: 2 });
      expect(direct.summary.imports_only).toBe(ROUTE_COUNT);
      expect(transitive.summary.imports_only).toBe(ROUTE_COUNT - MIXED_ROUTE_COUNT);
      expect(transitive.impactedCount).toBe(direct.impactedCount);
      expect(transitive.risk).toBe('LOW');
      expect(transitive.riskNote).toContain('120 of 121 direct nodes and 105 of 121 nodes');
    });

    it('counts import-only fan-out without building filtered arrays of impacted rows', async () => {
      const filter = Array.prototype.filter;
      let discardedSlots = 0;
      const observer = vi.spyOn(Array.prototype, 'filter').mockImplementation(function (
        this: Array<{ id?: string; depth?: number }>,
        ...args: Parameters<typeof filter>
      ) {
        const selected = Reflect.apply(filter, this, args);
        const first = this[0];
        if (
          this.length >= ROUTE_COUNT &&
          first?.depth === 1 &&
          typeof first.id === 'string' &&
          first.id.startsWith('File:src/routes/route-')
        ) {
          discardedSlots += selected.length;
        }
        return selected;
      });
      try {
        const result = await backend.callTool('impact', {
          target: 'AdapterConfig',
          kind: 'Interface',
          direction: 'upstream',
          maxDepth: 1,
          summaryOnly: true,
        });
        expect(result.summary.imports_only).toBe(ROUTE_COUNT);
        expect(discardedSlots).toBe(0);
      } finally {
        observer.mockRestore();
      }
    });

    it('explains the IMPORTS-only exclusion in riskNote', async () => {
      const result = await backend.callTool('impact', {
        target: 'AdapterConfig',
        kind: 'Interface',
        direction: 'upstream',
      });
      expect(typeof result.riskNote).toBe('string');
      expect(result.riskNote).toMatch(/IMPORTS/);
      expect(result.riskNote).toMatch(/file-level imports/);
    });

    it('omits imports_only from summary when no IMPORTS-only nodes exist', async () => {
      // orphanFn is a Function with zero callers — no file seed, no IMPORTS fan-out.
      // Risk will be UNKNOWN (zero-caller upstream), which carries its own riskNote,
      // but the IMPORTS-only exclusion note must not appear.
      const result = await backend.callTool('impact', {
        target: 'orphanFn',
        direction: 'upstream',
      });
      expect(result.summary.imports_only).toBeUndefined();
      if (result.riskNote) {
        expect(result.riskNote).not.toMatch(/IMPORTS/);
      }
    });

    it('counts transitive file imports separately from the module-scope caller (#3602 Repro 1)', async () => {
      const result = await backend.callTool('impact', {
        target: 'makeAdapter',
        direction: 'upstream',
      });
      expect(result).not.toHaveProperty('error');
      // Total walk includes auth.ts (CALLS) + 100 route files (IMPORTS)
      expect(result.impactedCount).toBeGreaterThanOrEqual(CALLS_ROUTE_COUNT + 1);
      expect(result.summary.direct).toBe(1);
      expect(result.summary.imports_only).toBe(CALLS_ROUTE_COUNT);
    });

    it.each([
      ['AdapterConfig', 'LOW'], // All memberships come from imports.
      ['DirectConfig', 'LOW'], // A real USES reaches LaterConfig, which owns no membership.
      ['FlowWitness', 'HIGH'], // A real USES reaches three distinct process entry points.
      ['ModuleWitness', 'CRITICAL'], // A real USES reaches five distinct communities.
    ])('scores only symbol-supported memberships downstream of %s', async (target, risk) => {
      const result = await backend.callTool('impact', {
        target,
        kind: 'Interface',
        direction: 'downstream',
        maxDepth: 1,
      });
      expect(result.summary.processes_affected).toBe(5);
      expect(result.summary.modules_affected).toBe(20);
      expect(
        result.affected_modules.every((m: { name: string }) => m.name.startsWith('Imported ')),
      ).toBe(true);
      expect(result.summary.imports_only).toBe(MIXED_ROUTE_COUNT);
      expect(result.risk).toBe(risk);
    });

    it('bounds enrichment to three reads for imports and two for mixed membership', async () => {
      const queries = vi.spyOn(pool, 'executeParameterized');
      try {
        for (const [target, reads] of [
          ['AdapterConfig', 3],
          ['ModuleWitness', 2],
        ] as const) {
          queries.mockClear();
          await backend.callTool('impact', {
            target,
            kind: 'Interface',
            direction: 'downstream',
            maxDepth: 1,
            summaryOnly: true,
          });
          const membershipReads = queries.mock.calls.filter(([, query]) =>
            /type: '(?:STEP_IN_PROCESS|MEMBER_OF)'/.test(query),
          );
          expect(membershipReads).toHaveLength(reads);
        }
      } finally {
        queries.mockRestore();
      }
    });

    it('keeps direct and indirect module labels across mixed-evidence chunks', async () => {
      const result = await backend.callTool('impact', {
        target: 'FlowWitness',
        kind: 'Interface',
        direction: 'downstream',
        maxDepth: 2,
        summaryOnly: true,
      });
      expect(result.impactedCount).toBeGreaterThan(100);
      expect(result.risk).toBe('HIGH');
      expect(result.affected_modules).toContainEqual({
        name: 'Deep only',
        hits: 100,
        impact: 'indirect',
      });
      expect(result.affected_modules).toContainEqual({
        name: 'Imported 0',
        hits: 3,
        impact: 'direct',
      });
    });

    it('excludes the declaring module’s imports from a downstream symbol risk score', async () => {
      const result = await backend.callTool('impact', {
        target: 'AdapterConfig',
        kind: 'Interface',
        direction: 'downstream',
        maxDepth: 2,
      });
      expect(result.summary.direct).toBe(MIXED_ROUTE_COUNT);
      expect(result.impactedCount).toBe(MIXED_ROUTE_COUNT + CALLS_ROUTE_COUNT);
      expect(result.summary.imports_only).toBe(result.impactedCount);
      expect(result.risk).toBe('LOW');
    });
  },
  {
    seed: SEED,
    poolAdapter: true,
    afterSetup: async (handle) => {
      vi.mocked(listRegisteredRepos).mockResolvedValue([
        {
          name: 'test-repo',
          path: '/test/repo',
          storagePath: handle.tmpHandle.dbPath,
          indexedAt: new Date().toISOString(),
          lastCommit: 'abc123',
          stats: { files: 123, nodes: 125, communities: 0, processes: 0 },
        },
      ]);
      const backend = new LocalBackend();
      await backend.init();
      (handle as any)._backend = backend;
    },
  },
);
