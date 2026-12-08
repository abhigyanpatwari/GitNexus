/**
 * Native LadybugDB integration test: default impact() ACCESSES inclusion for
 * Property and Method targets, plus Go method call edge preservation.
 */
import { it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';
import { getRelationships, runPipelineFromRepo, writeFixtureRepo } from './resolvers/helpers.js';

vi.mock('../../src/storage/repo-manager.js', () => ({
  listRegisteredRepos: vi.fn().mockResolvedValue([]),
  cleanupOldKuzuFiles: vi.fn().mockResolvedValue({ found: false, needsReindex: false }),
  findSiblingClones: vi.fn().mockResolvedValue([]),
}));

const SEED = [
  // 1. Unique Property + reader
  `CREATE (p:Property {id: 'Property:src/model.ts:User.email', name: 'email', filePath: 'src/model.ts', startLine: 2, endLine: 2, content: '', description: ''})`,
  `CREATE (r:Function {id: 'Function:src/view.ts:renderEmail', name: 'renderEmail', filePath: 'src/view.ts', startLine: 1, endLine: 5, isExported: true, content: '', description: ''})`,
  `MATCH (a:Function {id: 'Function:src/view.ts:renderEmail'}), (b:Property {id: 'Property:src/model.ts:User.email'}) CREATE (a)-[:CodeRelation {type: 'ACCESSES', confidence: 0.9, reason: 'property-read', step: 0}]->(b)`,

  // 2. Ambiguous Property pair (same name `status` in two classes)
  `CREATE (s1:Property {id: 'Property:src/a.ts:Job.status', name: 'status', filePath: 'src/a.ts', startLine: 2, endLine: 2, content: '', description: ''})`,
  `CREATE (s2:Property {id: 'Property:src/b.ts:Task.status', name: 'status', filePath: 'src/b.ts', startLine: 2, endLine: 2, content: '', description: ''})`,
  `CREATE (sr:Function {id: 'Function:src/a.ts:readJobStatus', name: 'readJobStatus', filePath: 'src/a.ts', startLine: 10, endLine: 14, isExported: true, content: '', description: ''})`,
  `MATCH (a:Function {id: 'Function:src/a.ts:readJobStatus'}), (b:Property {id: 'Property:src/a.ts:Job.status'}) CREATE (a)-[:CodeRelation {type: 'ACCESSES', confidence: 0.9, reason: 'property-read', step: 0}]->(b)`,

  // 3. Method with getter read, plain call, method-value read, and caller doing both
  `CREATE (m:Method {id: 'Method:src/svc.ts:Service.value', name: 'value', filePath: 'src/svc.ts', startLine: 4, endLine: 8, isExported: true, content: '', description: ''})`,
  `CREATE (mg:Function {id: 'Function:src/use.ts:readGetter', name: 'readGetter', filePath: 'src/use.ts', startLine: 1, endLine: 3, isExported: true, content: '', description: ''})`,
  `CREATE (mc:Function {id: 'Function:src/use.ts:plainCall', name: 'plainCall', filePath: 'src/use.ts', startLine: 5, endLine: 7, isExported: true, content: '', description: ''})`,
  `CREATE (mv:Function {id: 'Function:src/use.ts:passMethodValue', name: 'passMethodValue', filePath: 'src/use.ts', startLine: 9, endLine: 11, isExported: true, content: '', description: ''})`,
  `CREATE (mb:Function {id: 'Function:src/use.ts:callAndRead', name: 'callAndRead', filePath: 'src/use.ts', startLine: 13, endLine: 17, isExported: true, content: '', description: ''})`,
  `MATCH (a:Function {id: 'Function:src/use.ts:readGetter'}), (b:Method {id: 'Method:src/svc.ts:Service.value'}) CREATE (a)-[:CodeRelation {type: 'ACCESSES', confidence: 0.9, reason: 'getter-read', step: 0}]->(b)`,
  `MATCH (a:Function {id: 'Function:src/use.ts:plainCall'}), (b:Method {id: 'Method:src/svc.ts:Service.value'}) CREATE (a)-[:CodeRelation {type: 'CALLS', confidence: 0.95, reason: 'direct', step: 0}]->(b)`,
  `MATCH (a:Function {id: 'Function:src/use.ts:passMethodValue'}), (b:Method {id: 'Method:src/svc.ts:Service.value'}) CREATE (a)-[:CodeRelation {type: 'ACCESSES', confidence: 0.85, reason: 'method-value', step: 0}]->(b)`,
  `MATCH (a:Function {id: 'Function:src/use.ts:callAndRead'}), (b:Method {id: 'Method:src/svc.ts:Service.value'}) CREATE (a)-[:CodeRelation {type: 'CALLS', confidence: 0.95, reason: 'direct', step: 0}]->(b)`,
  `MATCH (a:Function {id: 'Function:src/use.ts:callAndRead'}), (b:Method {id: 'Method:src/svc.ts:Service.value'}) CREATE (a)-[:CodeRelation {type: 'ACCESSES', confidence: 0.85, reason: 'method-value', step: 0}]->(b)`,

  // 4. Go field-chain call h.dep.Work() (single CALLS edge, no phantom ACCESSES)
  `CREATE (gw:Method {id: 'Method:pkg/worker.go:Dep.Work', name: 'Work', filePath: 'pkg/worker.go', startLine: 3, endLine: 6, isExported: true, content: '', description: ''})`,
  `CREATE (gh:Function {id: 'Function:pkg/handler.go:RunHandler', name: 'RunHandler', filePath: 'pkg/handler.go', startLine: 1, endLine: 5, isExported: true, content: '', description: ''})`,
  `MATCH (a:Function {id: 'Function:pkg/handler.go:RunHandler'}), (b:Method {id: 'Method:pkg/worker.go:Dep.Work'}) CREATE (a)-[:CodeRelation {type: 'CALLS', confidence: 0.9, reason: 'field-chain', step: 0}]->(b)`,
];

withTestLbugDB(
  'impact-getter-property-accesses',
  (handle) => {
    let backend: LocalBackend;
    beforeAll(() => {
      backend = (handle as any)._backend;
    });

    it('includes Property readers by default and preserves Property label in ambiguous lookup', async () => {
      const direct = await backend.callTool('impact', {
        target: 'email',
        direction: 'upstream',
      });
      expect(direct.target?.type).toBe('Property');
      expect(direct.impactedCount).toBe(1);
      expect(direct.byDepth[1]?.map((d: any) => [d.name, d.relationType])).toEqual([
        ['renderEmail', 'ACCESSES'],
      ]);

      const ambiguous = await backend.callTool('impact', {
        target: 'status',
        direction: 'upstream',
      });
      expect(ambiguous.status).toBe('ambiguous');
      const job = ambiguous.candidates?.find((c: any) => c.uid === 'Property:src/a.ts:Job.status');
      expect(job?.kind).toBe('Property');
      expect(job?.impactedCount).toBe(1);
    });

    it('covers Method getter reads, plain calls, method values, dual edges, and Go calls', async () => {
      const methodImpact = await backend.callTool('impact', {
        target: 'value',
        direction: 'upstream',
      });
      expect(methodImpact.impactedCount).toBe(4);
      expect(
        methodImpact.byDepth[1]
          ?.map((d: any) => [d.name, d.relationType])
          .sort((a: any, b: any) => a[0].localeCompare(b[0])),
      ).toEqual([
        ['callAndRead', 'ACCESSES'],
        ['passMethodValue', 'ACCESSES'],
        ['plainCall', 'CALLS'],
        ['readGetter', 'ACCESSES'],
      ]);

      const callsOnly = await backend.callTool('impact', {
        target: 'value',
        direction: 'upstream',
        relationTypes: ['CALLS'],
      });
      expect(callsOnly.impactedCount).toBe(2);
      expect(
        callsOnly.byDepth[1]
          ?.map((d: any) => [d.name, d.relationType])
          .sort((a: any, b: any) => a[0].localeCompare(b[0])),
      ).toEqual([
        ['callAndRead', 'CALLS'],
        ['plainCall', 'CALLS'],
      ]);

      const goImpact = await backend.callTool('impact', {
        target: 'Work',
        direction: 'upstream',
      });
      expect(goImpact.impactedCount).toBe(1);
      expect(goImpact.byDepth[1]?.map((d: any) => [d.name, d.relationType])).toEqual([
        ['RunHandler', 'CALLS'],
      ]);
    });

    const tempDirs: string[] = [];
    afterAll(() => {
      for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    it('real Go ingestion emits CALLS and zero phantom ACCESSES on h.dep.Work()', async () => {
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-go-impact-'));
      tempDirs.push(repo);
      writeFixtureRepo(repo, {
        'go.mod': 'module example.com/app\n\ngo 1.22\n',
        'pkg/app.go': `package pkg

type Dep struct{}

func (d *Dep) Work() {}

type Holder struct {
	dep *Dep
}

func RunHandler(h *Holder) {
	h.dep.Work()
}
`,
      });
      const result = await runPipelineFromRepo(repo, () => {});
      const callsToWork = getRelationships(result, 'CALLS').filter((e) => e.target === 'Work');
      const accessesToWork = getRelationships(result, 'ACCESSES').filter((e) => e.target === 'Work');
      expect(callsToWork.map((e) => e.source)).toEqual(['RunHandler']);
      expect(accessesToWork).toEqual([]);
    }, 60000);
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
          stats: { files: 6, nodes: 11, communities: 0, processes: 0 },
        },
      ]);
      const backend = new LocalBackend();
      await backend.init();
      (handle as any)._backend = backend;
    },
  },
);
