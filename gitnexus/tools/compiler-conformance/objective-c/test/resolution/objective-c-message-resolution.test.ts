import {
  describe,
  expect,
  it,
  useProject,
  runPipelineFromRepo,
} from '../../../support/fixtures.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { GraphNode, RelationshipType } from 'gitnexus-shared';
import { objectiveCGraphReport } from '../../graph.mjs';

it('separates a declaration and its implementation on the same line', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-compact-objc-'));
  try {
    fs.writeFileSync(
      path.join(root, 'Compact.m'),
      '@interface Widget + (void)ping; @end @implementation Widget + (void)ping {} @end void demo(void) { [Widget ping]; }\n',
    );
    const report = await objectiveCGraphReport(root, new Set(['ping']), ['Compact.m']);
    expect(report.declarations).toEqual([
      { name: 'ping', at: 'Compact.m#1:18' },
      { name: 'ping', at: 'Compact.m#1:60' },
    ]);
    expect(report.sites).toEqual([
      {
        file: 'Compact.m',
        start: '1:99',
        end: '1:112',
        name: 'ping',
        status: 'resolved',
        target: 'Compact.m#1:18',
      },
    ]);
    expect(report.edges).toEqual([{ from: 'Compact.m#1:81', to: 'Compact.m#1:18' }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

describe('Objective-C provider integration', () => {
  const result = useProject(
    path.resolve(import.meta.dirname, '../../../../../test/fixtures/objective-c'),
    { workerPoolSize: 1 },
  );

  function nodeByQualifiedName(qualifiedName: string): GraphNode | undefined {
    return result().graph.nodes.find((node) => node.properties.qualifiedName === qualifiedName);
  }

  function expectNode(qualifiedName: string, label: GraphNode['label']): GraphNode {
    const node = nodeByQualifiedName(qualifiedName);
    expect(node, qualifiedName).toBeDefined();
    expect(node?.label).toBe(label);
    if (node === undefined) throw new Error(`Missing expected node ${qualifiedName}`);
    return node;
  }

  function hasRelationship(
    type: RelationshipType,
    sourceId: string,
    targetId: string,
    reason?: string | RegExp,
  ): boolean {
    return result().graph.relationships.some((rel) => {
      if (rel.type !== type || rel.sourceId !== sourceId || rel.targetId !== targetId) return false;
      if (reason === undefined) return true;
      return typeof reason === 'string' ? rel.reason === reason : reason.test(rel.reason);
    });
  }

  it('indexes Objective-C semantic nodes beyond File nodes', () => {
    expectNode('objc:protocol:SYModuleRunnable', 'Protocol');
    expectNode('objc:class:SYBaseCaller', 'Class');
    expectNode('objc:class:SYModuleCaller', 'Class');
    expectNode('objc:class:SYModuleBridge', 'Class');
    expectNode('objc:category:SYModuleCaller:Tracing', 'Category');
    expectNode('objc:method:objc:class:SYModuleCaller:-:runTask:completion:', 'Method');
    expectNode('objc:method:objc:class:SYModuleBridge:-:bridgeValue:', 'Method');
    expectNode('objc:method:objc:class:SYModuleCaller:+:sharedCaller', 'Method');
    expectNode('objc:method:objc:category:SYModuleCaller:Tracing:-:traceEvent:', 'Method');
    expectNode('objc:property:objc:class:SYModuleCaller:helper', 'Property');
    expectNode('objc:ivar:objc:class:SYModuleCaller:_base', 'Variable');
    expectNode('objc:function:SYModuleSupportAdd', 'Function');
    expectNode('objc:function:static:SYModuleCaller.m:SYModuleCompute', 'Function');
  });

  it('emits imports, inheritance, protocol, and category host relationships', () => {
    const caller = expectNode('objc:class:SYModuleCaller', 'Class');
    const base = expectNode('objc:class:SYBaseCaller', 'Class');
    const protocol = expectNode('objc:protocol:SYModuleRunnable', 'Protocol');
    const category = expectNode('objc:category:SYModuleCaller:Tracing', 'Category');

    expect(hasRelationship('EXTENDS', caller.id, base.id)).toBe(true);
    expect(hasRelationship('IMPLEMENTS', caller.id, protocol.id)).toBe(true);
    expect(hasRelationship('MEMBER_OF', category.id, caller.id)).toBe(true);

    const importNodes = result().graph.nodes.filter((node) => node.label === 'Import');
    expect(importNodes.map((node) => node.properties.targetRaw)).toEqual(
      expect.arrayContaining(['SYModuleCaller.h', 'SYModuleSupport.h', 'Foundation']),
    );

    const mFile = result().graph.nodes.find(
      (node) => node.label === 'File' && node.properties.filePath === 'SYModuleCaller.m',
    );
    const hFile = result().graph.nodes.find(
      (node) => node.label === 'File' && node.properties.filePath === 'SYModuleCaller.h',
    );
    const supportFile = result().graph.nodes.find(
      (node) => node.label === 'File' && node.properties.filePath === 'SYModuleSupport.h',
    );
    expect(mFile).toBeDefined();
    expect(hFile).toBeDefined();
    expect(supportFile).toBeDefined();
    if (mFile === undefined || hFile === undefined || supportFile === undefined) {
      throw new Error('Missing Objective-C fixture file nodes');
    }
    expect(hasRelationship('IMPORTS', mFile.id, hFile.id)).toBe(true);
    expect(hasRelationship('IMPORTS', mFile.id, supportFile.id)).toBe(true);
  });

  it('records implementation evidence for merged declarations', () => {
    const caller = expectNode('objc:class:SYModuleCaller', 'Class');
    const runTask = expectNode(
      'objc:method:objc:class:SYModuleCaller:-:runTask:completion:',
      'Method',
    );

    const implementationEvidence = result().graph.nodes.filter(
      (node) =>
        node.label === 'CodeElement' &&
        node.properties.objectiveCKind === 'implementation-evidence' &&
        node.properties.filePath === 'SYModuleCaller.m',
    );
    expect(implementationEvidence.map((node) => node.properties.targetQualifiedName)).toEqual(
      expect.arrayContaining([
        'objc:class:SYModuleCaller',
        'objc:method:objc:class:SYModuleCaller:-:runTask:completion:',
      ]),
    );
    expect(
      implementationEvidence.some((node) =>
        hasRelationship('DECLARES', node.id, caller.id, 'objc: implementation of merged symbol'),
      ),
    ).toBe(true);
    expect(
      implementationEvidence.some((node) =>
        hasRelationship('DECLARES', node.id, runTask.id, 'objc: implementation of merged symbol'),
      ),
    ).toBe(true);
  });

  it('emits conservative Objective-C message-send call edges and unresolved evidence', () => {
    const runTask = expectNode(
      'objc:method:objc:class:SYModuleCaller:-:runTask:completion:',
      'Method',
    );
    const loadData = expectNode(
      'objc:method:objc:class:SYBaseCaller:-:loadData:completion:',
      'Method',
    );
    const traceEvent = expectNode(
      'objc:method:objc:category:SYModuleCaller:Tracing:-:traceEvent:',
      'Method',
    );
    const runProtocol = expectNode(
      'objc:method:objc:class:SYModuleCaller:-:runProtocol:',
      'Method',
    );
    const protocolRun = expectNode(
      'objc:method:objc:protocol:SYModuleRunnable:-:runTask:completion:',
      'Method',
    );

    expect(
      hasRelationship('CALLS', runTask.id, loadData.id, /objc-message: (super|local) receiver/),
    ).toBe(true);
    expect(hasRelationship('CALLS', runTask.id, loadData.id, 'objc-message: self receiver')).toBe(
      true,
    );
    expect(hasRelationship('CALLS', runTask.id, traceEvent.id, 'objc-message: self receiver')).toBe(
      true,
    );
    expect(
      hasRelationship('CALLS', runProtocol.id, protocolRun.id, 'objc-message: protocol receiver'),
    ).toBe(true);

    const unresolved = result().graph.nodes.find(
      (node) =>
        node.label === 'CodeElement' &&
        node.properties.objectiveCKind === 'unresolved-message' &&
        node.properties.receiver === 'dynamic',
    );
    expect(unresolved).toBeDefined();
    if (unresolved === undefined) throw new Error('Missing unresolved dynamic message evidence');
    expect(
      hasRelationship('CALLS', runTask.id, unresolved.id),
      'dynamic id receiver must not become a certain CALLS edge',
    ).toBe(false);
    expect(
      hasRelationship(
        'USES',
        runTask.id,
        unresolved.id,
        'objc-message: unresolved: id receiver is dynamic',
      ),
    ).toBe(true);
    expect(unresolved.properties.name).toContain('unresolved: id receiver is dynamic');

    const macroUnresolved = result().graph.nodes.find(
      (node) =>
        node.label === 'CodeElement' &&
        node.properties.objectiveCKind === 'unresolved-message' &&
        node.properties.receiver === 'SY_OBJC_RECEIVER(self)',
    );
    expect(macroUnresolved?.properties.name).toContain(
      'unresolved: macro receiver SY_OBJC_RECEIVER is dynamic',
    );

    const candidates = result().graph.nodes.find(
      (node) =>
        node.label === 'CodeElement' &&
        String(node.properties.qualifiedName).startsWith('objc:protocol-candidates:'),
    );
    expect(candidates).toBeDefined();
    if (candidates === undefined) throw new Error('Missing protocol candidate evidence');
    expect(
      hasRelationship(
        'USES',
        runProtocol.id,
        candidates.id,
        'objc-message: protocol receiver candidates: SYModuleRunnable runTask:completion:',
      ),
    ).toBe(true);
    expect(
      hasRelationship(
        'USES',
        candidates.id,
        runTask.id,
        'objc-protocol-candidate: SYModuleRunnable runTask:completion:',
      ),
    ).toBe(true);
    expect(
      hasRelationship('CALLS', runProtocol.id, runTask.id),
      'candidate implementations must not become certain CALLS edges',
    ).toBe(false);
  });

  it('resolves header member types across files and keeps static C helpers distinct', async () => {
    const crossFileRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-objc-cross-file-'));
    try {
      fs.writeFileSync(
        path.join(crossFileRepo, 'Helper.h'),
        '@interface Helper\n- (void)ping;\n@end\n',
      );
      fs.writeFileSync(
        path.join(crossFileRepo, 'Worker.h'),
        '#import "Helper.h"\n@interface Worker { Helper *_helper; }\n@property Helper *helper;\n- (void)run;\n@end\n',
      );
      fs.writeFileSync(
        path.join(crossFileRepo, 'Worker.m'),
        '#import "Worker.h"\n@implementation Worker\n- (void)run { [self.helper ping]; [_helper ping]; }\n@end\n',
      );
      fs.writeFileSync(
        path.join(crossFileRepo, 'First.m'),
        'static int helper(void) { return 1; }\n',
      );
      fs.writeFileSync(
        path.join(crossFileRepo, 'Second.m'),
        'static int helper(void) { return 2; }\n',
      );

      const crossFileResult = await runPipelineFromRepo(crossFileRepo, () => undefined, {
        workerPoolSize: 1,
      });
      const run = crossFileResult.graph.nodes.find(
        (node) =>
          node.label === 'Method' &&
          node.properties.qualifiedName === 'objc:method:objc:class:Worker:-:run',
      );
      const ping = crossFileResult.graph.nodes.find(
        (node) =>
          node.label === 'Method' &&
          node.properties.qualifiedName === 'objc:method:objc:class:Helper:-:ping',
      );
      expect(run).toBeDefined();
      expect(ping).toBeDefined();
      if (run === undefined || ping === undefined) {
        throw new Error('Missing cross-file Objective-C method nodes');
      }

      const memberCalls = crossFileResult.graph.relationships.filter(
        (relationship) =>
          relationship.type === 'CALLS' &&
          relationship.sourceId === run.id &&
          relationship.targetId === ping.id,
      );
      expect(memberCalls).toHaveLength(2);

      const staticHelpers = crossFileResult.graph.nodes.filter(
        (node) => node.label === 'Function' && node.properties.name === 'helper',
      );
      expect(staticHelpers.map((node) => node.properties.filePath).sort()).toEqual([
        'First.m',
        'Second.m',
      ]);
      expect(new Set(staticHelpers.map((node) => node.properties.qualifiedName)).size).toBe(2);
    } finally {
      fs.rmSync(crossFileRepo, { recursive: true, force: true });
    }
  });

  it('resolves inherited protocol members and candidates without looping on protocol cycles', async () => {
    const protocolRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-objc-protocols-'));
    try {
      fs.writeFileSync(
        path.join(protocolRepo, 'Protocols.h'),
        '@protocol Parent\n' +
          '- (void)ping;\n' +
          '@end\n' +
          '@protocol Child <Parent>\n' +
          '@end\n' +
          '@protocol CycleA <CycleB>\n' +
          '- (void)cycleA;\n' +
          '@end\n' +
          '@protocol CycleB <CycleA>\n' +
          '- (void)cycleB;\n' +
          '@end\n' +
          '@interface BaseWorker <Child>\n' +
          '@end\n' +
          '@interface ConcreteWorker : BaseWorker\n' +
          '- (void)ping;\n' +
          '@end\n' +
          '@interface Caller\n' +
          '- (void)run:(id<Child>)worker;\n' +
          '- (void)runCycle:(id<CycleA>)worker;\n' +
          '@end\n',
      );
      fs.writeFileSync(
        path.join(protocolRepo, 'Protocols.m'),
        '#import "Protocols.h"\n' +
          '@implementation ConcreteWorker\n' +
          '- (void)ping {}\n' +
          '@end\n' +
          '@implementation Caller\n' +
          '- (void)run:(id<Child>)worker { [worker ping]; }\n' +
          '- (void)runCycle:(id<CycleA>)worker { [worker cycleB]; }\n' +
          '@end\n',
      );

      const protocolResult = await runPipelineFromRepo(protocolRepo, () => undefined, {
        workerPoolSize: 1,
      });
      const node = (qualifiedName: string): GraphNode => {
        const found = protocolResult.graph.nodes.find(
          (item) => item.properties.qualifiedName === qualifiedName,
        );
        if (found === undefined) throw new Error(`Missing protocol fixture node ${qualifiedName}`);
        return found;
      };
      const has = (type: RelationshipType, sourceId: string, targetId: string): boolean =>
        protocolResult.graph.relationships.some(
          (relationship) =>
            relationship.type === type &&
            relationship.sourceId === sourceId &&
            relationship.targetId === targetId,
        );

      const caller = node('objc:method:objc:class:Caller:-:run:');
      const parentMethod = node('objc:method:objc:protocol:Parent:-:ping');
      const workerMethod = node('objc:method:objc:class:ConcreteWorker:-:ping');
      const cycleCaller = node('objc:method:objc:class:Caller:-:runCycle:');
      const cycleMethod = node('objc:method:objc:protocol:CycleB:-:cycleB');
      const candidateEvidence = protocolResult.graph.nodes.find(
        (item) =>
          item.label === 'CodeElement' &&
          String(item.properties.qualifiedName).startsWith('objc:protocol-candidates:'),
      );

      expect(has('CALLS', caller.id, parentMethod.id)).toBe(true);
      expect(has('CALLS', caller.id, workerMethod.id)).toBe(false);
      expect(candidateEvidence).toBeDefined();
      if (candidateEvidence === undefined)
        throw new Error('Missing inherited protocol candidate evidence');
      expect(has('USES', candidateEvidence.id, workerMethod.id)).toBe(true);
      expect(has('CALLS', cycleCaller.id, cycleMethod.id)).toBe(true);
    } finally {
      fs.rmSync(protocolRepo, { recursive: true, force: true });
    }
  });

  it('emits category membership only when the host class exists locally', async () => {
    const categoryRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-objc-category-host-'));
    try {
      fs.writeFileSync(
        path.join(categoryRepo, 'Categories.m'),
        '@interface LocalHost\n@end\n' +
          '@interface LocalHost (Tracing)\n@end\n' +
          '@interface UIView (Tracing)\n@end\n',
      );

      const categoryResult = await runPipelineFromRepo(categoryRepo, () => undefined, {
        workerPoolSize: 1,
      });
      const localHost = categoryResult.graph.nodes.find(
        (node) => node.properties.qualifiedName === 'objc:class:LocalHost',
      );
      const localCategory = categoryResult.graph.nodes.find(
        (node) => node.properties.qualifiedName === 'objc:category:LocalHost:Tracing',
      );
      const sdkCategory = categoryResult.graph.nodes.find(
        (node) => node.properties.qualifiedName === 'objc:category:UIView:Tracing',
      );
      expect(localHost).toBeDefined();
      expect(localCategory).toBeDefined();
      expect(sdkCategory).toBeDefined();
      if (localHost === undefined || localCategory === undefined || sdkCategory === undefined) {
        throw new Error('Missing category host fixture nodes');
      }

      expect(
        categoryResult.graph.relationships.some(
          (relationship) =>
            relationship.type === 'MEMBER_OF' &&
            relationship.sourceId === localCategory.id &&
            relationship.targetId === localHost.id,
        ),
      ).toBe(true);
      expect(
        categoryResult.graph.relationships.some(
          (relationship) =>
            relationship.type === 'MEMBER_OF' && relationship.sourceId === sdkCategory.id,
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(categoryRepo, { recursive: true, force: true });
    }
  });

  it('keeps category selector collisions as candidate evidence instead of certain calls', async () => {
    const collisionRepo = fs.mkdtempSync(
      path.join(os.tmpdir(), 'gitnexus-objc-category-collision-'),
    );
    try {
      fs.writeFileSync(
        path.join(collisionRepo, 'Collision.m'),
        `@interface CollisionWorker
- (void)run;
- (void)refresh;
@end

@interface CollisionWorker (Tracing)
- (void)refresh;
- (void)categoryOnly;
@end

@interface CollisionWorker (Metrics)
- (void)refresh;
@end

@implementation CollisionWorker
- (void)run {
  [self refresh];
  CollisionWorker *worker = self;
  [worker refresh];
  [self categoryOnly];
}
- (void)refresh {}
@end

@implementation CollisionWorker (Tracing)
- (void)refresh {}
- (void)categoryOnly {}
@end

@implementation CollisionWorker (Metrics)
- (void)refresh {}
@end
`,
      );

      const collisionResult = await runPipelineFromRepo(collisionRepo, () => undefined, {
        workerPoolSize: 1,
      });
      const node = (qualifiedName: string): GraphNode => {
        const found = collisionResult.graph.nodes.find(
          (item) => item.properties.qualifiedName === qualifiedName,
        );
        if (found === undefined)
          throw new Error(`Missing category collision node ${qualifiedName}`);
        return found;
      };
      const caller = node('objc:method:objc:class:CollisionWorker:-:run');
      const collisionTargets = [
        node('objc:method:objc:class:CollisionWorker:-:refresh'),
        node('objc:method:objc:category:CollisionWorker:Tracing:-:refresh'),
        node('objc:method:objc:category:CollisionWorker:Metrics:-:refresh'),
      ];
      const categoryOnly = node('objc:method:objc:category:CollisionWorker:Tracing:-:categoryOnly');
      const collisionTargetIds = new Set(collisionTargets.map((target) => target.id));
      const certainCollisionCalls = collisionResult.graph.relationships.filter(
        (relationship) =>
          relationship.type === 'CALLS' &&
          relationship.sourceId === caller.id &&
          collisionTargetIds.has(relationship.targetId),
      );

      expect(certainCollisionCalls).toHaveLength(0);

      const evidenceNodes = collisionResult.graph.nodes.filter(
        (item) =>
          item.label === 'CodeElement' &&
          String(item.properties.qualifiedName).startsWith('objc:category-dispatch-candidates:'),
      );
      expect(evidenceNodes).toHaveLength(2);

      for (const evidence of evidenceNodes) {
        expect(
          collisionResult.graph.relationships.some(
            (relationship) =>
              relationship.type === 'USES' &&
              relationship.sourceId === caller.id &&
              relationship.targetId === evidence.id &&
              relationship.confidence === 0.7,
          ),
        ).toBe(true);
        for (const target of collisionTargets) {
          expect(
            collisionResult.graph.relationships.some(
              (relationship) =>
                relationship.type === 'USES' &&
                relationship.sourceId === evidence.id &&
                relationship.targetId === target.id &&
                relationship.confidence === 0.5,
            ),
          ).toBe(true);
        }
      }

      const categoryOnlyCalls = collisionResult.graph.relationships.filter(
        (relationship) =>
          relationship.type === 'CALLS' &&
          relationship.sourceId === caller.id &&
          relationship.targetId === categoryOnly.id,
      );
      expect(categoryOnlyCalls).toHaveLength(1);
      expect(categoryOnlyCalls[0]?.confidence).toBe(0.9);

      const report = await objectiveCGraphReport(
        collisionRepo,
        new Set(['refresh', 'categoryOnly']),
        ['Collision.m'],
      );
      expect(report.sites.map(({ name, status, target }) => [name, status, target])).toEqual([
        ['refresh', 'ambiguous', undefined],
        ['refresh', 'ambiguous', undefined],
        ['categoryOnly', 'resolved', 'Collision.m#8:0'],
      ]);
      expect(report.edges).toEqual([{ from: 'Collision.m#2:0', to: 'Collision.m#8:0' }]);
    } finally {
      fs.rmSync(collisionRepo, { recursive: true, force: true });
    }
  });
});
