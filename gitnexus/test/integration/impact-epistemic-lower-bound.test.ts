/**
 * Integration test: epistemic lower-bound flag (#1858)
 *
 * When a symbol sits behind an interface / indirection boundary, callers that
 * bind via a DI container or dynamic dispatch are not traced to the concrete
 * symbol — so impact()/context() report a *lower bound*, not an exact figure.
 * Instead of a silent confident zero, the result is annotated
 * `epistemic: 'lower-bound'` with a human-readable boundary note. A fully
 * resolved leaf with no indirection stays `epistemic: 'exact'`.
 *
 * Graph shape (the canonical Symfony/DI case from #1858 / the #1589 comment):
 *   SignupController --CALLS--> Logger (interface)
 *   EmailLogger --IMPLEMENTS--> Logger
 *   FileLogger  --IMPLEMENTS--> Logger
 * The controller binds to the *interface*; the concrete impl is wired by the
 * container, so impact("EmailLogger", upstream) finds no direct caller — but
 * must flag that the true blast radius is higher.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { listRegisteredRepos, loadMeta } from '../../src/storage/repo-manager.js';
import {
  MAX_UNRESOLVED_RECEIVER_MEMBERS,
  summarizeUnresolvedReceivers,
} from '../../src/core/ingestion/scope-resolution/unresolved-receivers.js';
import { summarizeCompetingBindingDrops } from '../../src/core/ingestion/scope-resolution/competing-binding-drops.js';
import type { ResolutionOutcome } from '../../src/core/ingestion/scope-resolution/resolution-outcome.js';
import { summarizeUnresolvedOverloads } from '../../src/core/ingestion/scope-resolution/unresolved-overloads.js';
import * as poolAdapter from '../../src/core/lbug/pool-adapter.js';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';

vi.mock('../../src/storage/repo-manager.js', () => ({
  listRegisteredRepos: vi.fn().mockResolvedValue([]),
  cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
  findSiblingClones: vi.fn().mockResolvedValue([]),
  loadMeta: vi.fn().mockResolvedValue({ scopeExtractionReceipt: 1 }),
}));

const SEED = [
  ...['Overloads', 'Unrelated'].map(
    (name) =>
      `CREATE (:Class {id:'Class:src/Overloads.java:${name}', name:'${name}', filePath:'src/Overloads.java', startLine:1, endLine:20, content:'', description:''})`,
  ),
  ...['String', 'Long'].map(
    (type) =>
      `CREATE (:Method {id:'Method:src/Overloads.java:Overloads.choose#1~${type}', name:'choose', filePath:'src/Overloads.java', startLine:2, endLine:5, content:'', description:''})`,
  ),
  ...['leaf', 'invoke', 'entry'].map(
    (name) =>
      `CREATE (:Function {id:'Function:src/overload-${name}.ts:${name}', name:'overload${name}', filePath:'src/overload-${name}.ts', startLine:1, endLine:3, content:'', description:''})`,
  ),
  ...['String', 'Long'].flatMap((type) => [
    `MATCH (owner:Class {id:'Class:src/Overloads.java:Overloads'}), (m:Method {id:'Method:src/Overloads.java:Overloads.choose#1~${type}'}) CREATE (owner)-[:CodeRelation {type:'HAS_METHOD', confidence:1, reason:'member', step:0}]->(m)`,
    `MATCH (m:Method {id:'Method:src/Overloads.java:Overloads.choose#1~${type}'}), (leaf:Function {id:'Function:src/overload-leaf.ts:leaf'}) CREATE (m)-[:CodeRelation {type:'CALLS', confidence:1, reason:'direct', step:0}]->(leaf)`,
  ]),
  `MATCH (entry:Function {id:'Function:src/overload-entry.ts:entry'}), (caller:Function {id:'Function:src/overload-invoke.ts:invoke'}) CREATE (entry)-[:CodeRelation {type:'CALLS', confidence:1, reason:'direct', step:0}]->(caller)`,
  // Interface + two implementations + an interface-level consumer.
  `CREATE (iface:Interface {id: 'Interface:src/Logger.ts:Logger', name: 'Logger', filePath: 'src/Logger.ts', startLine: 1, endLine: 5, isExported: true, content: '', description: ''})`,
  `CREATE (email:Class {id: 'Class:src/EmailLogger.ts:EmailLogger', name: 'EmailLogger', filePath: 'src/EmailLogger.ts', startLine: 1, endLine: 20, isExported: true, content: '', description: ''})`,
  `CREATE (file:Class {id: 'Class:src/FileLogger.ts:FileLogger', name: 'FileLogger', filePath: 'src/FileLogger.ts', startLine: 1, endLine: 20, isExported: true, content: '', description: ''})`,
  `CREATE (ctrl:Class {id: 'Class:src/SignupController.ts:SignupController', name: 'SignupController', filePath: 'src/SignupController.ts', startLine: 1, endLine: 30, isExported: true, content: '', description: ''})`,

  `MATCH (a:Class {id:'Class:src/EmailLogger.ts:EmailLogger'}), (b:Interface {id:'Interface:src/Logger.ts:Logger'}) CREATE (a)-[:CodeRelation {type:'IMPLEMENTS', confidence:0.85, reason:'implements', step:0}]->(b)`,
  `MATCH (a:Class {id:'Class:src/FileLogger.ts:FileLogger'}), (b:Interface {id:'Interface:src/Logger.ts:Logger'}) CREATE (a)-[:CodeRelation {type:'IMPLEMENTS', confidence:0.85, reason:'implements', step:0}]->(b)`,
  `MATCH (a:Class {id:'Class:src/SignupController.ts:SignupController'}), (b:Interface {id:'Interface:src/Logger.ts:Logger'}) CREATE (a)-[:CodeRelation {type:'CALLS', confidence:0.85, reason:'interface-call', step:0}]->(b)`,

  // A fully-resolved leaf with no indirection — must stay `exact`.
  `CREATE (leaf:Function {id: 'Function:src/util.ts:formatDate', name: 'formatDate', filePath: 'src/util.ts', startLine: 1, endLine: 3, isExported: true, content: '', description: ''})`,
  `CREATE (caller:Function {id: 'Function:src/page.ts:renderHeader', name: 'renderHeader', filePath: 'src/page.ts', startLine: 1, endLine: 10, isExported: true, content: '', description: ''})`,
  `MATCH (a:Function {id:'Function:src/page.ts:renderHeader'}), (b:Function {id:'Function:src/util.ts:formatDate'}) CREATE (a)-[:CodeRelation {type:'CALLS', confidence:0.9, reason:'direct', step:0}]->(b)`,
  // The competing-binding barrier leaves the real `speedy` with no caller.
  `CREATE (:Function {id: 'Function:pkg/fast.py:speedy', name: 'speedy', filePath: 'pkg/fast.py', startLine: 1, endLine: 2, isExported: true, content: '', description: ''})`,
  // A resolved caller of `hop_leaf` whose own caller the barrier dropped.
  ...['hop_leaf', 'hop_run'].map(
    (name) =>
      `CREATE (:Function {id: 'Function:pkg/${name}.py:${name}', name: '${name}', filePath: 'pkg/${name}.py', startLine: 1, endLine: 2, isExported: true, content: '', description: ''})`,
  ),
  `MATCH (a:Function {id:'Function:pkg/hop_run.py:hop_run'}), (b:Function {id:'Function:pkg/hop_leaf.py:hop_leaf'}) CREATE (a)-[:CodeRelation {type:'CALLS', confidence:0.9, reason:'import-resolved', step:0}]->(b)`,
  // A class whose constructor an upstream walk seeds structurally: the seed
  // joins the frontier without entering the impacted list.
  `CREATE (:Class {id: 'Class:pkg/gadget.py:Gadget', name: 'Gadget', filePath: 'pkg/gadget.py', startLine: 1, endLine: 6, isExported: true, content: '', description: ''})`,
  `CREATE (:Constructor {id: 'Constructor:pkg/gadget.py:Gadget.__init__', name: '__init__', filePath: 'pkg/gadget.py', startLine: 2, endLine: 3, content: '', description: ''})`,
  `MATCH (c:Class {id:'Class:pkg/gadget.py:Gadget'}), (k:Constructor {id:'Constructor:pkg/gadget.py:Gadget.__init__'}) CREATE (c)-[:CodeRelation {type:'HAS_METHOD', confidence:1, reason:'member', step:0}]->(k)`,
  ...['noKnownCallers', 'constructor', 'toString', '__proto__'].map(
    (name) =>
      `CREATE (:Function {id: 'Function:src/util.ts:${name}', name: '${name}', filePath: 'src/util.ts', startLine: 5, endLine: 7, isExported: true, content: '', description: ''})`,
  ),

  ...[
    ['listOrders', 'query'],
    ['createOrder', 'mutation'],
    ['syncOrders', 'action'],
    ['readInternal', 'internalQuery'],
    ['writeInternal', 'internalMutation'],
    ['runInternal', 'internalAction'],
  ].map(
    ([name, factory]) =>
      `CREATE (:Const {id: 'Const:src/convex.ts:${name}', name: '${name}', filePath: 'src/convex.ts', startLine: 1, endLine: 3, content: '', description: '', convexEndpointFactory: '${factory}'})`,
  ),
  `CREATE (:Const {id: 'Const:src/negative.ts:localQuery', name: 'localQuery', filePath: 'src/negative.ts', startLine: 1, endLine: 1, content: '', description: '', convexEndpointFactory: ''})`,
  `CREATE (:Const {id: 'Const:src/negative.ts:nestedQuery', name: 'nestedQuery', filePath: 'src/negative.ts', startLine: 2, endLine: 2, content: '', description: '', convexEndpointFactory: ''})`,
  `CREATE (:Const {id: 'Const:src/negative.ts:memberQuery', name: 'memberQuery', filePath: 'src/negative.ts', startLine: 3, endLine: 3, content: '', description: '', convexEndpointFactory: ''})`,
];

withTestLbugDB(
  'impact-epistemic-lower-bound',
  (handle) => {
    let backend: LocalBackend;
    beforeAll(() => {
      backend = (handle as any)._backend;
    });
    beforeEach(() => {
      // One query can read metadata for both freshness and epistemic boundaries.
      // Keep each fixture snapshot stable for every read in that test.
      vi.mocked(loadMeta).mockResolvedValue({
        scopeExtractionReceipt: 1,
        unresolvedOverloads: summarizeUnresolvedOverloads([]),
        competingBindingDrops: summarizeCompetingBindingDrops([]),
      } as Awaited<ReturnType<typeof loadMeta>>);
    });

    describe('overload completeness', () => {
      const candidates = [
        'Method:src/Overloads.java:Overloads.choose#1~String',
        'Method:src/Overloads.java:Overloads.choose#1~Long',
      ];
      const owner = 'Class:src/Overloads.java:Overloads';
      const caller = 'Function:src/overload-invoke.ts:invoke';
      const outcome: ResolutionOutcome = {
        kind: 'suppressed',
        phase: 'receiver-bound-calls',
        filePath: 'src/overload-invoke.ts',
        name: 'choose',
        range: { startLine: 2, startCol: 0, endLine: 2, endCol: 10 },
        reason: 'overload-unknown',
        siteKind: 'call',
        candidateIds: ['def:choose.String', 'def:choose.Long'],
        candidateGraphIds: candidates,
        candidateOwnerIds: [owner],
        callerId: caller,
        candidateSetComplete: true,
      };
      const metadata = (outcomes: readonly ResolutionOutcome[] = [outcome]) => ({
        repoPath: '',
        lastCommit: '',
        indexedAt: '',
        scopeExtractionReceipt: 1 as const,
        unresolvedOverloads: summarizeUnresolvedOverloads(outcomes),
        competingBindingDrops: summarizeCompetingBindingDrops(outcomes),
      });
      const impact = (uid: string, params: Record<string, unknown> = {}) =>
        backend.callTool('impact', { target_uid: uid, direction: 'upstream', ...params });

      it.each(['impact', 'context'] as const)(
        'hedges zero known callers for %s using graph candidate identity',
        async (tool) => {
          vi.mocked(loadMeta).mockResolvedValue(metadata());
          const result = await backend.callTool(
            tool,
            tool === 'impact'
              ? { target_uid: candidates[0], direction: 'upstream' }
              : { uid: candidates[0] },
          );
          expect(result).not.toHaveProperty('error');
          expect(result).toMatchObject({
            epistemic: 'lower-bound',
            causes: { overloadResolution: 1 },
          });
          expect(
            tool === 'impact' ? result.impactedCount : (result.incoming.calls?.length ?? 0),
          ).toBe(0);
        },
      );

      it('finds omissions at expanded intermediate nodes, without double-counting candidates or terminal depths', async () => {
        vi.mocked(loadMeta).mockResolvedValue(metadata());
        const leaf = 'Function:src/overload-leaf.ts:leaf';
        const shallow = await impact(leaf, { maxDepth: 1 });
        expect(shallow).toMatchObject({ epistemic: 'exact', impactedCount: 2 });
        const deep = await impact(leaf, { maxDepth: 2 });
        expect(deep).toMatchObject({
          epistemic: 'lower-bound',
          impactedCount: 2,
          causes: { overloadResolution: 1 },
        });
        const paged = await impact(leaf, { maxDepth: 2, limit: 1, offset: 1 });
        const summary = await impact(leaf, { maxDepth: 2, summaryOnly: true });
        expect(paged.causes.overloadResolution).toBe(1);
        expect(summary.causes.overloadResolution).toBe(1);
        expect(summary).not.toHaveProperty('byDepth');
      });

      it('matches class declaring owners without contaminating unrelated classes in the same file', async () => {
        vi.mocked(loadMeta).mockResolvedValue(metadata());
        expect(await impact(owner)).toMatchObject({
          epistemic: 'lower-bound',
          causes: { overloadResolution: 1 },
        });
        expect(await impact('Class:src/Overloads.java:Unrelated')).toMatchObject({
          epistemic: 'exact',
        });
      });

      it('uses caller identities downstream, including reached callers within the depth bound', async () => {
        vi.mocked(loadMeta).mockResolvedValue(metadata());
        expect(await impact(caller, { direction: 'downstream' })).toMatchObject({
          epistemic: 'lower-bound',
          causes: { overloadResolution: 1 },
        });
        const entry = 'Function:src/overload-entry.ts:entry';
        expect(await impact(entry, { direction: 'downstream', maxDepth: 1 })).toMatchObject({
          epistemic: 'exact',
        });
        expect(await impact(entry, { direction: 'downstream', maxDepth: 2 })).toMatchObject({
          epistemic: 'lower-bound',
          causes: { overloadResolution: 1 },
        });
        expect(
          await impact('Function:src/overload-leaf.ts:leaf', { direction: 'downstream' }),
        ).toMatchObject({ epistemic: 'exact' });
      });

      it('does not add call omissions to a traversal excluding CALLS', async () => {
        vi.mocked(loadMeta).mockResolvedValue(metadata());
        expect(await impact(candidates[0], { relationTypes: ['IMPORTS'] })).toMatchObject({
          epistemic: 'exact',
        });
      });

      it('honors upstream test-caller filtering', async () => {
        vi.mocked(loadMeta).mockResolvedValue(
          metadata([{ ...outcome, filePath: 'test/Caller.java' }]),
        );
        expect(await impact(candidates[0])).toMatchObject({ epistemic: 'exact' });
        expect(await impact(candidates[0], { includeTests: true })).toMatchObject({
          epistemic: 'lower-bound',
          causes: { overloadResolution: 1 },
        });
      });

      it.each([
        undefined,
        { schemaVersion: 99 },
        {
          schemaVersion: 1,
          complete: false,
          totalSites: 1,
          omittedSites: 1,
          sites: [],
        },
      ])(
        'keeps missing, malformed and capped coverage distinct from measured zero: %j',
        async (summary) => {
          vi.mocked(loadMeta).mockResolvedValue({
            ...metadata([]),
            unresolvedOverloads: summary,
          } as Awaited<ReturnType<typeof loadMeta>>);
          const result = await impact(candidates[0]);
          expect(result).toMatchObject({
            epistemic: 'lower-bound',
            causes: { overloadResolution: 0 },
          });
          expect(result.boundaries.join(' ')).toMatch(/not recorded|partial/);
        },
      );

      it('retains overload evidence when the heritage probe fails', async () => {
        vi.mocked(loadMeta).mockResolvedValue(metadata());
        const execute = poolAdapter.executeParameterized;
        const spy = vi
          .spyOn(poolAdapter, 'executeParameterized')
          .mockImplementation((repo, query, params) =>
            query.includes('RETURN DISTINCT iface.id AS id')
              ? Promise.reject(new Error('heritage probe unavailable'))
              : execute(repo, query, params),
          );
        try {
          expect(await backend.callTool('context', { uid: candidates[0] })).toMatchObject({
            epistemic: 'lower-bound',
            causes: { overloadResolution: 1 },
          });
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('flags impact() on a concrete impl behind an interface as lower-bound', async () => {
      const result = await backend.callTool('impact', {
        target: 'EmailLogger',
        direction: 'upstream',
      });
      expect(result).not.toHaveProperty('error');
      expect(result.epistemic).toBe('lower-bound');
      expect(Array.isArray(result.boundaries)).toBe(true);
      expect(result.boundaries.join(' ')).toContain('Logger');
    });

    it('publishes causes.dispatchBoundary as untraced SYMBOLS, not the note count', async () => {
      const result = await backend.callTool('impact', {
        target: 'EmailLogger',
        direction: 'upstream',
      });
      // One boundary node (Logger) produces exactly one note, so publishing
      // `boundaries.length` here would print `1` — the number of SENTENCES —
      // next to a `receiverTyping` that counts call sites, and a consumer
      // branching on the two would read the smaller cause as the dominant one.
      // The magnitude behind this boundary is 2 implementations (EmailLogger,
      // FileLogger) + 1 interface-level consumer (SignupController) = 3.
      expect(result.boundaries).toHaveLength(1);
      expect(result.causes).toMatchObject({
        receiverTyping: 0,
        dispatchBoundary: 3,
        externalBoundary: 0,
      });
    });

    it('flags impact() on the interface itself as lower-bound', async () => {
      const result = await backend.callTool('impact', {
        target: 'Logger',
        direction: 'upstream',
      });
      expect(result.epistemic).toBe('lower-bound');
    });

    it('keeps a fully-resolved leaf exact (no false boundary)', async () => {
      const result = await backend.callTool('impact', {
        target: 'formatDate',
        direction: 'upstream',
      });
      expect(result.epistemic).toBe('exact');
      expect(result.boundaries).toBeUndefined();
      // The real caller is still reported — the flag is additive, not lossy.
      expect(result.impactedCount).toBeGreaterThanOrEqual(1);
    });

    describe.each(['impact', 'context'] as const)('%s() receiver summary', (tool) => {
      const query = (name: string) =>
        backend.callTool(
          tool,
          tool === 'impact'
            ? { target: name, file_path: 'src/util.ts', direction: 'upstream' }
            : { name, file_path: 'src/util.ts' },
        );

      it.each([
        ['noKnownCallers', 0],
        ['formatDate', 1],
      ] as const)('hedges an omitted %s with %i known callers', async (name, callers) => {
        vi.mocked(loadMeta).mockResolvedValue({
          repoPath: '',
          lastCommit: '',
          indexedAt: '',
          scopeExtractionReceipt: 1,
          unresolvedOverloads: summarizeUnresolvedOverloads([]),
          competingBindingDrops: summarizeCompetingBindingDrops([]),
          unresolvedReceiverMembers: {
            counts: { anotherMember: 3 },
            totalSites: 10,
            omittedNames: 2,
          },
        } as Awaited<ReturnType<typeof loadMeta>>);

        const result = await query(name);

        expect(result).not.toHaveProperty('error');
        expect(result.epistemic).toBe('lower-bound');
        expect(result.boundaries.join(' ')).toContain('truncated');
        expect(result.boundaries.join(' ')).toContain(`\`${name}\``);
        expect(result.boundaries.join(' ')).toContain('dropped-call count');
        expect(result.boundaries.join(' ')).toContain('cannot be determined');
        expect(result.causes).toMatchObject({ receiverTyping: 0, externalBoundary: 0 });
        if (tool === 'impact') {
          expect(result.impactedCount).toBe(callers);
        } else {
          expect(result.status).toBe('found');
          expect(result.incoming.calls?.length ?? 0).toBe(callers);
        }
      });

      it('keeps actual retained call-site counts when other names were omitted', async () => {
        vi.mocked(loadMeta).mockResolvedValue({
          repoPath: '',
          lastCommit: '',
          indexedAt: '',
          scopeExtractionReceipt: 1,
          unresolvedOverloads: summarizeUnresolvedOverloads([]),
          competingBindingDrops: summarizeCompetingBindingDrops([]),
          unresolvedReceiverMembers: {
            counts: { formatDate: 3 },
            totalSites: 10,
            omittedNames: 2,
            externalCounts: { formatDate: 4 },
            externalSites: 4,
          },
        } as Awaited<ReturnType<typeof loadMeta>>);

        const result = await query('formatDate');

        expect(result.epistemic).toBe('lower-bound');
        expect(result.causes).toMatchObject({ receiverTyping: 3, externalBoundary: 4 });
        expect(result.boundaries).toHaveLength(1);
        expect(result.boundaries[0]).toContain('3 call sites invoking `formatDate` were dropped');
        expect(result.boundaries[0]).not.toContain('truncated');
      });

      it.each([
        ['uncapped', { counts: { anotherMember: 1 }, totalSites: 1 }],
        [
          'external-only capped',
          {
            counts: {},
            totalSites: 0,
            externalCounts: { formatDate: 4 },
            externalSites: 10,
            externalOmittedNames: 2,
          },
        ],
      ])('leaves an absent name exact with an %s summary', async (_label, summary) => {
        vi.mocked(loadMeta).mockResolvedValue({
          repoPath: '',
          lastCommit: '',
          indexedAt: '',
          scopeExtractionReceipt: 1,
          unresolvedOverloads: summarizeUnresolvedOverloads([]),
          competingBindingDrops: summarizeCompetingBindingDrops([]),
          unresolvedReceiverMembers: summary,
        } as Awaited<ReturnType<typeof loadMeta>>);

        const result = await query('formatDate');

        expect(result.epistemic).toBe('exact');
        expect(result.boundaries).toBeUndefined();
        expect(result.causes?.receiverTyping ?? 0).toBe(0);
        expect(result.causes?.externalBoundary ?? 0).toBe(
          'externalCounts' in summary ? summary.externalCounts.formatDate : 0,
        );
      });

      it.each(['in-program', 'external'] as const)(
        'consumes a persisted summary actually capped after 501 %s names',
        async (receiverOrigin) => {
          const outcomes: ResolutionOutcome[] = [
            ...Array.from({ length: MAX_UNRESOLVED_RECEIVER_MEMBERS }, (_, i) => `aaa_member${i}`),
            'noKnownCallers',
          ].map((name, i) => ({
            kind: 'suppressed',
            reason: 'receiver-unresolved',
            candidateIds: [],
            phase: 'receiver-bound-calls',
            filePath: 'src/caller.py',
            name,
            range: { startLine: i + 1, endLine: i + 1, startCol: 0, endCol: 30 },
            siteKind: 'call',
            receiverOrigin,
          }));
          const summary = JSON.parse(JSON.stringify(summarizeUnresolvedReceivers(outcomes)));
          const external = receiverOrigin === 'external';
          expect(Object.keys(external ? summary.externalCounts : summary.counts)).toHaveLength(
            MAX_UNRESOLVED_RECEIVER_MEMBERS,
          );
          expect(external ? summary.externalSites : summary.totalSites).toBe(501);
          expect(external ? summary.externalOmittedNames : summary.omittedNames).toBe(1);
          expect(external ? summary.externalCounts : summary.counts).not.toHaveProperty(
            'noKnownCallers',
          );
          vi.mocked(loadMeta).mockResolvedValue({
            scopeExtractionReceipt: 1,
            unresolvedOverloads: summarizeUnresolvedOverloads(outcomes),
            competingBindingDrops: summarizeCompetingBindingDrops(outcomes),
            unresolvedReceiverMembers: summary,
          } as Awaited<ReturnType<typeof loadMeta>>);

          const result = await query('noKnownCallers');

          expect(result.epistemic).toBe(external ? 'exact' : 'lower-bound');
          expect(result.causes?.receiverTyping ?? 0).toBe(0);
          expect(result.causes?.externalBoundary ?? 0).toBe(0);
          if (external) expect(result.boundaries).toBeUndefined();
          else expect(result.boundaries.join(' ')).toContain('truncated');
        },
      );

      it.each([undefined, null, 0, -1, NaN, Infinity, 1.5, '2', '<invalid>', {}, true])(
        'does not infer truncation from malformed or nonpositive omittedNames=%s',
        async (omittedNames) => {
          vi.mocked(loadMeta).mockResolvedValue({
            scopeExtractionReceipt: 1,
            unresolvedOverloads: summarizeUnresolvedOverloads([]),
            competingBindingDrops: summarizeCompetingBindingDrops([]),
            unresolvedReceiverMembers: { counts: {}, totalSites: 0, omittedNames },
          } as Awaited<ReturnType<typeof loadMeta>>);

          const result = await query('formatDate');

          expect(result.epistemic).toBe('exact');
          expect(result.boundaries).toBeUndefined();
          expect(result.causes).toBeUndefined();
        },
      );

      it.each(['constructor', 'toString', '__proto__'])(
        'never invents a count for omitted prototype-like member %s',
        async (name) => {
          vi.mocked(loadMeta).mockResolvedValue({
            scopeExtractionReceipt: 1,
            unresolvedOverloads: summarizeUnresolvedOverloads([]),
            competingBindingDrops: summarizeCompetingBindingDrops([]),
            unresolvedReceiverMembers: { counts: {}, totalSites: 3, omittedNames: 2 },
          } as Awaited<ReturnType<typeof loadMeta>>);

          const result = await query(name);

          expect(result.epistemic).toBe('lower-bound');
          expect(result.causes).toMatchObject({ receiverTyping: 0, externalBoundary: 0 });
          expect(result.boundaries.join(' ')).toContain('truncated');
          expect(result.boundaries.join(' ')).not.toMatch(/native code|NaN|undefined|\[object/);
        },
      );

      it.each(['constructor', 'toString', '__proto__'])(
        'preserves a genuinely recorded prototype-like member %s',
        async (name) => {
          vi.mocked(loadMeta).mockResolvedValue({
            scopeExtractionReceipt: 1,
            unresolvedOverloads: summarizeUnresolvedOverloads([]),
            competingBindingDrops: summarizeCompetingBindingDrops([]),
            unresolvedReceiverMembers: JSON.parse(
              JSON.stringify({ counts: { [name]: 3 }, totalSites: 5, omittedNames: 2 }),
            ),
          } as Awaited<ReturnType<typeof loadMeta>>);

          const result = await query(name);

          expect(result.epistemic).toBe('lower-bound');
          expect(result.causes.receiverTyping).toBe(3);
          expect(result.boundaries.join(' ')).toContain(`3 call sites invoking \`${name}\``);
          expect(result.boundaries.join(' ')).not.toContain('truncated');
        },
      );
    });

    // The summaries above are hand-built. This one comes from a real analysis,
    // so the verdict is the classifier's, end to end: a drop rooted at a host
    // global must leave `impact()` exact, while the same member dropped on an
    // untyped value — or on a parameter that merely shares the global's name —
    // must still make it a lower bound (#3498 triage).
    it.each([
      [
        'a drop rooted at a library global',
        'exact',
        'export function render(): void {\n  document.body.formatDate();\n}\n',
        { receiverTyping: 0, externalBoundary: 1 },
      ],
      [
        'a drop on an untyped parameter',
        'lower-bound',
        'export function render(svc): void {\n  svc.load().formatDate();\n}\n',
        { receiverTyping: 1, externalBoundary: 0 },
      ],
      [
        'a drop on a parameter named like the library global',
        'lower-bound',
        'export function render(document: Doc): void {\n  document.body.formatDate();\n}\n',
        { receiverTyping: 1, externalBoundary: 0 },
      ],
    ] as const)(
      'impact() reads %s from an analysed summary as %s',
      async (_label, epistemic, source, causes) => {
        const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-epistemic-origin-'));
        try {
          fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
          fs.writeFileSync(path.join(repoDir, 'src', 'caller.ts'), source, 'utf8');
          const analysed = await runPipelineFromRepo(repoDir, () => {}, {});
          const summary = JSON.parse(
            JSON.stringify(summarizeUnresolvedReceivers(analysed.resolutionOutcomes)),
          );
          vi.mocked(loadMeta).mockResolvedValue({
            scopeExtractionReceipt: 1,
            unresolvedOverloads: summarizeUnresolvedOverloads(analysed.resolutionOutcomes),
            competingBindingDrops: summarizeCompetingBindingDrops(analysed.resolutionOutcomes),
            unresolvedReceiverMembers: summary,
          } as Awaited<ReturnType<typeof loadMeta>>);

          const result = await backend.callTool('impact', {
            target: 'formatDate',
            file_path: 'src/util.ts',
            direction: 'upstream',
          });

          expect(result.epistemic).toBe(epistemic);
          expect(result.causes).toMatchObject(causes);
        } finally {
          fs.rmSync(repoDir, { recursive: true, force: true });
        }
      },
      60000,
    );

    // A competing-binding barrier withholds the edge on purpose, so the only
    // trace of the lost caller is the recorded drop. Without it `impact` on the
    // imported function reads exactly like an unused one.
    it.each([
      ['a `speedy = None` fallback', 'lower-bound', 'speedy = None', undefined],
      ['an import fallback', 'lower-bound', 'from pkg.slow import speedy', undefined],
      ['a local def fallback', 'lower-bound', 'def speedy():\n        return 0', undefined],
      // The call site spells the alias; the drop must still reach `speedy`.
      ['an aliased `None` fallback', 'lower-bound', 'fast_impl = None', 'fast_impl'],
      ['no fallback', 'exact', undefined, undefined],
    ] as const)(
      'impact() on an import with %s is %s',
      async (_label, epistemic, fallback, alias) => {
        const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-epistemic-barrier-'));
        try {
          fs.mkdirSync(path.join(repoDir, 'pkg'), { recursive: true });
          fs.writeFileSync(path.join(repoDir, 'pkg', '__init__.py'), '', 'utf8');
          fs.writeFileSync(path.join(repoDir, 'pkg', 'fast.py'), 'def speedy():\n    return 1\n');
          fs.writeFileSync(path.join(repoDir, 'pkg', 'slow.py'), 'def speedy():\n    return 2\n');
          const imported = alias === undefined ? 'speedy' : `speedy as ${alias}`;
          const binding =
            fallback === undefined
              ? `from pkg.fast import ${imported}\n`
              : `try:\n    from pkg.fast import ${imported}\nexcept ImportError:\n    ${fallback}\n`;
          fs.writeFileSync(
            path.join(repoDir, 'app.py'),
            `${binding}\ndef run():\n    return ${alias ?? 'speedy'}()\n`,
            'utf8',
          );
          const analysed = await runPipelineFromRepo(repoDir, () => {}, {});
          const drops = summarizeCompetingBindingDrops(analysed.resolutionOutcomes);
          vi.mocked(loadMeta).mockResolvedValue({
            scopeExtractionReceipt: 1,
            unresolvedOverloads: summarizeUnresolvedOverloads(analysed.resolutionOutcomes),
            unresolvedReceiverMembers: summarizeUnresolvedReceivers(analysed.resolutionOutcomes),
            // Round-tripped like the persisted metadata the backend reads.
            competingBindingDrops: JSON.parse(JSON.stringify(drops)),
          } as Awaited<ReturnType<typeof loadMeta>>);

          const result = await backend.callTool('impact', {
            target: 'speedy',
            file_path: 'pkg/fast.py',
            direction: 'upstream',
          });

          expect(result).not.toHaveProperty('error');
          expect(result.impactedCount).toBe(0);
          expect(result.epistemic).toBe(epistemic);
          if (epistemic === 'exact') {
            expect(result.boundaries).toBeUndefined();
          } else {
            expect(result.causes).toMatchObject({ competingBindings: 1, receiverTyping: 0 });
            expect(result.boundaries).toHaveLength(1);
            expect(result.boundaries[0]).toContain(
              '1 call site invoking `speedy` was dropped because the name has competing bindings',
            );
            expect(result.boundaries[0]).not.toContain("receiver's type");
            // A lost caller says nothing about what `speedy` itself reaches.
            const downstream = await backend.callTool('impact', {
              target: 'speedy',
              file_path: 'pkg/fast.py',
              direction: 'downstream',
            });
            expect(downstream.epistemic).toBe('exact');
          }
          const context = await backend.callTool('context', {
            name: 'speedy',
            file_path: 'pkg/fast.py',
          });
          expect(context.epistemic).toBe(epistemic);
          expect(context.causes?.competingBindings ?? 0).toBe(epistemic === 'exact' ? 0 : 1);
        } finally {
          fs.rmSync(repoDir, { recursive: true, force: true });
        }
      },
      60000,
    );

    // The barrier can sit anywhere on the walk, not only at the target. Here
    // `hop_leaf` has a resolved caller, `hop_run`, and it is `hop_run` whose own
    // caller was dropped: `main` imports it behind a try/except fallback.
    it('impact() reports a drop at a traversed caller beyond the target', async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-epistemic-barrier-hop-'));
      try {
        fs.mkdirSync(path.join(repoDir, 'pkg'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'pkg', '__init__.py'), '', 'utf8');
        fs.writeFileSync(
          path.join(repoDir, 'pkg', 'hop_leaf.py'),
          'def hop_leaf():\n    return 1\n',
        );
        fs.writeFileSync(
          path.join(repoDir, 'pkg', 'hop_run.py'),
          'from pkg.hop_leaf import hop_leaf\n\ndef hop_run():\n    return hop_leaf()\n',
        );
        fs.writeFileSync(
          path.join(repoDir, 'app.py'),
          'try:\n    from pkg.hop_run import hop_run\nexcept ImportError:\n    hop_run = None\n\n' +
            'def main():\n    return hop_run()\n',
          'utf8',
        );
        const analysed = await runPipelineFromRepo(repoDir, () => {}, {});
        const drops = summarizeCompetingBindingDrops(analysed.resolutionOutcomes);
        // The barrier sits one hop above the target, not at it.
        expect(drops.counts).toEqual({ hop_run: 1 });
        vi.mocked(loadMeta).mockResolvedValue({
          scopeExtractionReceipt: 1,
          unresolvedOverloads: summarizeUnresolvedOverloads(analysed.resolutionOutcomes),
          unresolvedReceiverMembers: summarizeUnresolvedReceivers(analysed.resolutionOutcomes),
          competingBindingDrops: JSON.parse(JSON.stringify(drops)),
        } as Awaited<ReturnType<typeof loadMeta>>);

        const walk = await backend.callTool('impact', {
          target: 'hop_leaf',
          file_path: 'pkg/hop_leaf.py',
          direction: 'upstream',
        });
        expect(walk).not.toHaveProperty('error');
        expect(walk.impactedCount).toBe(1);
        expect(walk.epistemic).toBe('lower-bound');
        expect(walk.causes).toMatchObject({ competingBindings: 1, receiverTyping: 0 });
        expect(walk.boundaries).toEqual([
          expect.stringContaining(
            '1 call site invoking `hop_run` was dropped because the name has competing bindings',
          ),
        ]);

        // A walk that stops at `hop_run` never asks for its callers, so the
        // drop above it cannot shorten this answer.
        const oneHop = await backend.callTool('impact', {
          target: 'hop_leaf',
          file_path: 'pkg/hop_leaf.py',
          direction: 'upstream',
          maxDepth: 1,
        });
        expect(oneHop.impactedCount).toBe(1);
        expect(oneHop.epistemic).toBe('exact');
        // context() reads one hop of the target itself, which lost nothing.
        const context = await backend.callTool('context', {
          name: 'hop_leaf',
          file_path: 'pkg/hop_leaf.py',
        });
        expect(context.epistemic).toBe('exact');
      } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    }, 60000);

    // `impact()` leaves test callers out unless `includeTests` is set, so a drop
    // that only a test file made must not hedge its default answer. `context()`
    // lists test callers too, so it counts every drop.
    it.each([
      ['only a test file', ['test_app.py'], 0, 1],
      ['a test file and an app file', ['test_app.py', 'app.py'], 1, 2],
    ] as const)(
      'impact() counts a drop made in %s only when it includes tests',
      async (_label, callers, excluded, included) => {
        const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-epistemic-barrier-tests-'));
        try {
          fs.mkdirSync(path.join(repoDir, 'pkg'), { recursive: true });
          fs.writeFileSync(path.join(repoDir, 'pkg', '__init__.py'), '', 'utf8');
          fs.writeFileSync(path.join(repoDir, 'pkg', 'fast.py'), 'def speedy():\n    return 1\n');
          for (const caller of callers) {
            fs.writeFileSync(
              path.join(repoDir, caller),
              'try:\n    from pkg.fast import speedy\nexcept ImportError:\n    speedy = None\n\n' +
                'def run():\n    return speedy()\n',
              'utf8',
            );
          }
          const analysed = await runPipelineFromRepo(repoDir, () => {}, {});
          const drops = summarizeCompetingBindingDrops(analysed.resolutionOutcomes);
          expect(drops.counts).toEqual({ speedy: included });
          vi.mocked(loadMeta).mockResolvedValue({
            scopeExtractionReceipt: 1,
            unresolvedOverloads: summarizeUnresolvedOverloads(analysed.resolutionOutcomes),
            unresolvedReceiverMembers: summarizeUnresolvedReceivers(analysed.resolutionOutcomes),
            competingBindingDrops: JSON.parse(JSON.stringify(drops)),
          } as Awaited<ReturnType<typeof loadMeta>>);
          const impact = (includeTests?: boolean) =>
            backend.callTool('impact', {
              target: 'speedy',
              file_path: 'pkg/fast.py',
              direction: 'upstream',
              ...(includeTests === undefined ? {} : { includeTests }),
            });

          const byDefault = await impact();
          expect(byDefault).not.toHaveProperty('error');
          expect(byDefault.epistemic).toBe(excluded === 0 ? 'exact' : 'lower-bound');
          expect(byDefault.causes?.competingBindings ?? 0).toBe(excluded);
          expect(await impact(false)).toMatchObject({ epistemic: byDefault.epistemic });

          const withTests = await impact(true);
          expect(withTests.epistemic).toBe('lower-bound');
          expect(withTests.causes).toMatchObject({ competingBindings: included });

          const context = await backend.callTool('context', {
            name: 'speedy',
            file_path: 'pkg/fast.py',
          });
          expect(context.epistemic).toBe('lower-bound');
          expect(context.causes).toMatchObject({ competingBindings: included });
        } finally {
          fs.rmSync(repoDir, { recursive: true, force: true });
        }
      },
      60000,
    );

    // A class target also seeds the walk with its constructor, which joins the
    // frontier without entering the impacted list. A drop at the seed's name
    // hides the seed's callers just as a drop at an impacted node would.
    it('impact() reports a drop at a constructor seeded for a class target', async () => {
      const drop = (name: string): ResolutionOutcome => ({
        kind: 'suppressed',
        reason: 'competing-binding-barrier',
        candidateIds: [],
        phase: 'free-call-fallback',
        filePath: 'app.py',
        name,
        range: { startLine: 1, startCol: 0, endLine: 1, endCol: 8 },
        siteKind: 'call',
      });
      const withDrops = (outcomes: ResolutionOutcome[]) =>
        ({
          scopeExtractionReceipt: 1,
          unresolvedOverloads: summarizeUnresolvedOverloads([]),
          competingBindingDrops: JSON.parse(
            JSON.stringify(summarizeCompetingBindingDrops(outcomes)),
          ),
        }) as Awaited<ReturnType<typeof loadMeta>>;
      const impact = () =>
        backend.callTool('impact', {
          target_uid: 'Class:pkg/gadget.py:Gadget',
          direction: 'upstream',
        });

      vi.mocked(loadMeta).mockResolvedValue(withDrops([drop('__init__')]));
      const seeded = await impact();
      expect(seeded).not.toHaveProperty('error');
      expect(seeded.epistemic).toBe('lower-bound');
      expect(seeded.causes).toMatchObject({ competingBindings: 1 });
      expect(seeded.boundaries).toEqual([
        expect.stringContaining('1 call site invoking `__init__` was dropped'),
      ]);

      // A drop under a name the walk never examined leaves the answer exact.
      vi.mocked(loadMeta).mockResolvedValue(withDrops([drop('unrelated')]));
      const unrelated = await impact();
      expect(unrelated.epistemic).toBe('exact');
      expect(unrelated.boundaries).toBeUndefined();
    });

    // Only a complete receipt certifies that nothing was dropped. An index
    // written before the receipt existed, metadata that fails validation, and
    // a run that could not inspect its outcomes all report a lower bound.
    it.each([
      ['a complete empty receipt', 'exact', summarizeCompetingBindingDrops([]), undefined],
      ['an older index with no receipt', 'lower-bound', undefined, 'was not recorded'],
      [
        'an invalid receipt',
        'lower-bound',
        { counts: { formatDate: 'one' }, totalSites: 1 },
        'metadata is invalid',
      ],
      [
        'a receipt without resolution outcomes',
        'lower-bound',
        summarizeCompetingBindingDrops([], false),
        'coverage is partial',
      ],
    ] as const)('impact() and context() with %s are %s', async (_label, epistemic, drops, note) => {
      vi.mocked(loadMeta).mockResolvedValue({
        scopeExtractionReceipt: 1,
        unresolvedOverloads: summarizeUnresolvedOverloads([]),
        ...(drops === undefined
          ? {}
          : { competingBindingDrops: JSON.parse(JSON.stringify(drops)) }),
      } as Awaited<ReturnType<typeof loadMeta>>);

      const result = await backend.callTool('impact', {
        target: 'formatDate',
        file_path: 'src/util.ts',
        direction: 'upstream',
      });
      const context = await backend.callTool('context', {
        name: 'formatDate',
        file_path: 'src/util.ts',
      });
      expect(result.impactedCount).toBe(1);
      for (const answer of [result, context]) {
        expect(answer.epistemic).toBe(epistemic);
        if (note === undefined) {
          expect(answer.boundaries).toBeUndefined();
        } else {
          expect(answer.boundaries).toEqual([expect.stringContaining(note)]);
          expect(answer.causes).toMatchObject({ competingBindings: 0 });
        }
      }
      // Dropped callers never bear on what a symbol reaches.
      const downstream = await backend.callTool('impact', {
        target: 'formatDate',
        file_path: 'src/util.ts',
        direction: 'downstream',
      });
      expect(downstream.epistemic).toBe('exact');
    });

    it('marks impact as a lower bound when scope extraction omitted files', async () => {
      vi.mocked(loadMeta).mockResolvedValue({
        repoPath: '/test/repo',
        lastCommit: 'abc123',
        indexedAt: new Date().toISOString(),
        scopeExtractionReceipt: 1,
        unresolvedOverloads: summarizeUnresolvedOverloads([]),
        competingBindingDrops: summarizeCompetingBindingDrops([]),
        scopeExtractionFailures: {
          total: 2,
          paths: ['src/broken-a.ts', 'src/broken-b.ts'],
        },
      });

      const result = await backend.callTool('impact', {
        target: 'formatDate',
        direction: 'upstream',
      });

      expect(result.epistemic).toBe('lower-bound');
      expect(result.boundaries.join(' ')).toContain('Scope extraction failed for 2 files');
      expect(result.causes).toMatchObject({ scopeExtractionFiles: 2 });
    });

    it('never renders repository-controlled failure paths in boundary prose', async () => {
      vi.mocked(loadMeta).mockResolvedValue({
        repoPath: '/test/repo',
        lastCommit: 'abc123',
        indexedAt: new Date().toISOString(),
        scopeExtractionReceipt: 1,
        unresolvedOverloads: summarizeUnresolvedOverloads([]),
        competingBindingDrops: summarizeCompetingBindingDrops([]),
        scopeExtractionFailures: {
          total: 1,
          paths: ['src/`break`\n\u001b[31m\u202e\u200binject.ts'],
        },
      });

      const result = await backend.callTool('impact', {
        target: 'formatDate',
        direction: 'upstream',
      });
      const prose = result.boundaries.join(' ');

      expect(prose).toContain('Scope extraction failed for 1 file');
      expect(prose).not.toMatch(/[\n\u001b\u202e\u200b`]/u);
      expect(result.causes).toMatchObject({ scopeExtractionFiles: 1 });
    });

    it.each([
      ['missing receipt', {}],
      ['missing metadata', null],
      ['malformed summary', { scopeExtractionReceipt: 1, scopeExtractionFailures: 'invalid' }],
    ])('treats %s as an unknown lower bound', async (_label, metadata) => {
      vi.mocked(loadMeta).mockResolvedValue(metadata as Awaited<ReturnType<typeof loadMeta>>);

      const result = await backend.callTool('impact', {
        target: 'formatDate',
        direction: 'upstream',
      });

      expect(result.epistemic).toBe('lower-bound');
      expect(result.boundaries.join(' ')).toContain(
        'Scope-extraction completeness was not recorded',
      );
      expect(result.causes).toMatchObject({ scopeExtractionFiles: 0 });
    });

    it('treats a metadata read failure as an unknown lower bound', async () => {
      vi.mocked(loadMeta).mockRejectedValue(new Error('metadata unavailable'));

      const result = await backend.callTool('impact', {
        target: 'formatDate',
        direction: 'upstream',
      });

      expect(result.epistemic).toBe('lower-bound');
      expect(result.boundaries.join(' ')).toContain(
        'Scope-extraction completeness was not recorded',
      );
    });

    it.each([
      ['listOrders', 'query'],
      ['createOrder', 'mutation'],
      ['syncOrders', 'action'],
      ['readInternal', 'internalQuery'],
      ['writeInternal', 'internalMutation'],
      ['runInternal', 'internalAction'],
    ])('marks Convex %s/%s runtime dispatch as a lower bound', async (target, factory) => {
      const result = await backend.callTool('impact', {
        target,
        file_path: 'src/convex.ts',
        direction: 'upstream',
      });

      expect(result.epistemic).toBe('lower-bound');
      expect(result.boundaries.join(' ')).toContain(`Convex ${factory}`);
      expect(result.boundaries.join(' ')).toContain('anyApi');
      expect(result.causes.dispatchBoundary).toBe(0);
    });

    it.each(['localQuery', 'nestedQuery', 'memberQuery'])(
      'keeps non-wrapper control %s exact',
      async (target) => {
        const result = await backend.callTool('impact', {
          target,
          file_path: 'src/negative.ts',
          direction: 'upstream',
        });

        expect(result.epistemic).toBe('exact');
        expect(result.boundaries).toBeUndefined();
      },
    );

    it('context() carries the same epistemic signal', async () => {
      const result = await backend.callTool('context', {
        name: 'EmailLogger',
        file_path: 'src/EmailLogger.ts',
      });
      expect(result.status).toBe('found');
      expect(result.epistemic).toBe('lower-bound');
    });

    it('context() reports persisted scope extraction omissions as a lower bound', async () => {
      vi.mocked(loadMeta).mockResolvedValue({
        repoPath: '/test/repo',
        lastCommit: 'abc123',
        indexedAt: new Date().toISOString(),
        scopeExtractionReceipt: 1,
        unresolvedOverloads: summarizeUnresolvedOverloads([]),
        competingBindingDrops: summarizeCompetingBindingDrops([]),
        scopeExtractionFailures: {
          total: 2,
          paths: ['src/broken-a.ts', 'src/broken-b.ts'],
        },
      });

      const result = await backend.callTool('context', {
        name: 'formatDate',
        file_path: 'src/util.ts',
      });

      expect(result.status).toBe('found');
      expect(result.epistemic).toBe('lower-bound');
      expect(result.boundaries.join(' ')).toContain('Scope extraction failed for 2 files');
      expect(result.causes).toMatchObject({ scopeExtractionFiles: 2 });
    });

    it('context() on a leaf interface itself is lower-bound (#1858 review F3)', async () => {
      // Logger is a leaf interface — it implements/extends nothing, so the only
      // boundary signal is computeEpistemicBoundary's symType==='Interface'
      // self-branch. Before the F3 fix, context() collapsed symKind to 'Class'
      // and this returned 'exact'.
      const result = await backend.callTool('context', { name: 'Logger' });
      expect(result.status).toBe('found');
      expect(result.epistemic).toBe('lower-bound');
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
          stats: { files: 6, nodes: 6, communities: 0, processes: 0 },
        },
      ]);
      const backend = new LocalBackend();
      await backend.init();
      (handle as any)._backend = backend;
    },
  },
);
