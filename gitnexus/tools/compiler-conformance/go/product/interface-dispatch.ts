import assert from 'node:assert/strict';
import { compareCodeUnits } from '../../compare.mjs';
import { posix } from 'node:path';
import { before, describe, it } from 'node:test';
import { EdgeConfidence } from 'gitnexus-shared';
import { analyzeFixture, edgeSet, type PipelineResult } from '../fixture.js';
import { getRelationships } from '../../../../test/helpers/resolution-graph.js';

function assertIncludesAll(actual: string[], expected: string[]) {
  const found = new Set(actual);
  for (const row of expected) assert.ok(found.has(row), row);
}

function owningTypeName(result: PipelineResult, methodId: string): string {
  for (const rel of result.graph.iterRelationshipsByType('HAS_METHOD')) {
    if (rel.targetId !== methodId) continue;
    const owner = result.graph.getNode(rel.sourceId);
    return (owner?.properties.name ?? rel.sourceId) as string;
  }
  return '';
}

function callsFromFileToFile(result: PipelineResult): string[] {
  return getRelationships(result, 'CALLS').map(
    (e) =>
      `${e.sourceFilePath.split('/').at(-1)}:${e.source} → ` +
      `${e.target}@${posix.basename(e.targetFilePath)}`,
  );
}

function dispatchOwners(result: PipelineResult, caller: string, method = 'Save'): string[] {
  return getRelationships(result, 'CALLS')
    .filter(
      (edge) =>
        edge.source === caller &&
        edge.target === method &&
        edge.rel.reason === 'interface-dispatch',
    )
    .map((edge) => owningTypeName(result, edge.rel.targetId))
    .sort(compareCodeUnits);
}

describe('Go structural interface dispatch', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-structural-interface-dispatch');
  });
  it('emits signature-checked structural IMPLEMENTS edges only for valid implementors', () => {
    const implementsEdges = getRelationships(result, 'IMPLEMENTS').filter((edge) =>
      (edge.rel.reason ?? '').startsWith('go-structural-implements'),
    );
    assert.deepEqual(edgeSet(implementsEdges), [
      'File → ReadCloser',
      'File → Reader',
      'FileBase → Reader',
      'MemoryRepository → Repository',
      // ADDED in #2813, same deliberate reversal as the PointerOnlyThing pin
      // below: `func (p *PointerOnlyThing) Touch()` puts Touch in the method
      // set of *PointerOnlyThing, which is the type idiomatic Go stores in a
      // PointerOnly-typed field. This exact-set assertion was the second place
      // the #1966 value-only reading was encoded.
      'PointerOnlyThing → PointerOnly',
      'SqlRepository → Repository',
    ]);
    for (const { rel } of implementsEdges) {
      assert.equal(rel.confidence, EdgeConfidence.interfaceImplementation);
    }
  });

  for (const caller of ['precise', 'fallback']) {
    it(`exposes the runtime implementations for ${caller} with the interface-dispatch reason`, () => {
      assert.deepEqual(dispatchOwners(result, caller), ['MemoryRepository', 'SqlRepository']);
    });
  }
  it('records WHICH method set satisfies the interface', () => {
    const byPair = new Map(
      getRelationships(result, 'IMPLEMENTS').map((e) => [
        `${e.source} → ${e.target}`,
        e.rel.reason,
      ]),
    );
    assert.equal(byPair.get('PointerOnlyThing → PointerOnly'), 'go-structural-implements-pointer');
    // SqlRepository/MemoryRepository use VALUE receivers, so the value type
    // itself implements and the reason stays unsuffixed.
    assert.equal(byPair.get('SqlRepository → Repository'), 'go-structural-implements');
    assert.equal(byPair.get('MemoryRepository → Repository'), 'go-structural-implements');
  });

  it('fans out embedded-interface receivers only to complete implementors', () => {
    assert.deepEqual(dispatchOwners(result, 'fallbackReadCloser', 'Close'), ['File']);
  });
});

describe('Go cross-package structural interface dispatch', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-structural-interface-cross-package');
  });
  for (const caller of ['precise', 'fallback']) {
    it(`exposes the cross-package runtime implementation for ${caller}`, () => {
      assert.deepEqual(dispatchOwners(result, caller), ['GoodStore']);
    });
  }
  it('dispatches package-qualified embedded-interface receivers only to complete implementors', () => {
    assert.deepEqual(dispatchOwners(result, 'fallbackReadCloser', 'Close'), ['File']);
  });
});

describe('Go interface-typed struct field dispatch (#2813)', () => {
  let result: PipelineResult;
  let callsWithReason: Set<string>;
  let callsToFile: Set<string>;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-interface-field-dispatch');
    const calls = getRelationships(result, 'CALLS');
    callsWithReason = new Set(calls.map((e) => `${e.source} → ${e.target}:${e.rel.reason}`));
    callsToFile = new Set(
      calls.map((e) => `${e.source} → ${e.target}@${posix.basename(e.targetFilePath)}`),
    );
  });
  it('resolves an interface-typed field call to the implementation', () => {
    assert.ok(callsToFile.has('StartSession → DeleteItem@order_repo.go'));
  });

  it('resolves an interface-typed field call from a handler to the implementation', () => {
    assert.ok(callsToFile.has('Delete → DeleteItem@order_repo.go'));
  });

  it('fans out to every implementor, not only the first', () => {
    assert.ok(callsToFile.has('StartSession → DeleteItem@mock_repo.go'));
  });

  it('emits the implementation edge with reason interface-dispatch', () => {
    assert.ok(callsWithReason.has('StartSession → DeleteItem:interface-dispatch'));
  });

  it('does not fan out a concrete-typed field receiver that implements nothing', () => {
    assert.ok(!callsWithReason.has('GetPickQueue → LogAuditEventAsync:interface-dispatch'));
  });

  it('does not fan out a concrete field whose own type is an implementor', () => {
    assert.ok(callsToFile.has('Recount → UnsplitOrder@order_repo.go'));
    assert.ok(!callsWithReason.has('Recount → UnsplitOrder:interface-dispatch'));
    assert.ok(!callsToFile.has('Recount → UnsplitOrder@mock_repo.go'));
  });

  it('emits dispatch edges at the same confidence as the primary edge', () => {
    const deleteCalls = getRelationships(result, 'CALLS').filter(
      (e) => e.source === 'StartSession' && e.target === 'DeleteItem',
    );
    for (const file of ['order_repo.go', 'interfaces.go']) {
      const confidences = new Set(
        deleteCalls
          .filter((e) => posix.basename(e.targetFilePath) === file)
          .map((e) => e.rel.confidence),
      );
      assert.ok(confidences.has(EdgeConfidence.resolvedReference), file);
    }
  });

  it('emits exactly one dispatch edge per implementor per call site', () => {
    const deleteItemDispatch = getRelationships(result, 'CALLS').filter(
      (e) => e.target === 'DeleteItem' && e.rel.reason === 'interface-dispatch',
    );
    // 3 call sites on DeleteItem (pick_service StartSession, wave_service
    // Release, handlers Delete) x 2 implementors (OrderRepo, MockOrderRepo).
    assert.equal(deleteItemDispatch.length, 6);
    const targets = [...new Set(deleteItemDispatch.map((e) => posix.basename(e.targetFilePath)))];
    targets.sort(compareCodeUnits);
    assert.deepEqual(targets, ['mock_repo.go', 'order_repo.go']);
  });

  it('resolves the same field shape identically across two service files', () => {
    assertIncludesAll(callsFromFileToFile(result), [
      'wave_service.go:Release → DeleteItem@order_repo.go',
      'wave_service.go:Queue → GetPickQueue@order_repo.go',
      'pick_service.go:StartSession → DeleteItem@order_repo.go',
      'picking.go:Queue → GetPickQueue@order_repo.go',
    ]);
  });
});

describe('Go grouped type declaration scoping (#2837)', () => {
  let rows: string[];
  before(async () => {
    rows = callsFromFileToFile(await analyzeFixture('lang-resolution/go-grouped-type-decl'));
  });
  it('resolves a field receiver whose struct is declared plainly', () => {
    assert.ok(rows.includes('wave_service.go:Release → DeleteItem@order_repo.go'));
  });

  it('resolves a field receiver whose struct is declared second in a grouped block', () => {
    assert.ok(rows.includes('pick_service.go:Release → DeleteItem@order_repo.go'));
  });

  it('resolves a field receiver whose struct is declared first in a grouped block', () => {
    assert.ok(rows.includes('sort_service.go:Release → DeleteItem@order_repo.go'));
  });

  it('emits the same field-receiver edges for plain and grouped declarations', () => {
    const forFile = (f: string): string[] =>
      rows
        .filter((r) => r.startsWith(`${f}:`))
        .map((r) => r.slice(f.length + 1))
        .sort(compareCodeUnits);
    assert.deepEqual(forFile('pick_service.go'), forFile('wave_service.go'));
    assert.deepEqual(forFile('sort_service.go'), forFile('wave_service.go'));
  });
});

it('expands composite aliases in the declaring file and keeps defined types distinct', async () => {
  const result = await analyzeFixture('compiler-conformance/go-signature-aliases');
  const relationships = getRelationships(result, 'IMPLEMENTS').filter((edge) =>
    edge.rel.reason?.startsWith('go-structural-implements'),
  );
  assert.deepEqual(edgeSet(relationships), [
    'Clock → Timer',
    'Consumer → Service',
    'Pipe → Stream',
    'Raw → ByteStore',
    'Receiver → Channel',
    'Runner → Callable',
    'Store → MapStore',
    'Worker → Handler',
  ]);
});

describe('Go signatures naming out-of-repo packages', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-extern-qualified-signatures');
  });
  it('dispatches an interface-typed field call to the implementor', () => {
    const dispatched = getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === 'Remove' && edge.rel.reason === 'interface-dispatch')
      .map((edge) => `${owningTypeName(result, edge.rel.targetId)}.${edge.target}`);
    assert.deepEqual(dispatched, ['Mem.Delete']);
  });
});

describe('Go interface dispatch from a decorator (#2836)', () => {
  const ownedCalls = (): string[] =>
    getRelationships(result, 'CALLS').map(
      (e) =>
        `${owningTypeName(result, e.rel.sourceId)}.${e.source} → ` +
        `${owningTypeName(result, e.rel.targetId)}.${e.target}:${e.rel.reason}`,
    );
  const selfLoops = () =>
    getRelationships(result, 'CALLS').filter((e) => e.rel.sourceId === e.rel.targetId);
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-interface-decorator-dispatch');
  });
  it('keeps the decorator self-loop marked as interface-dispatch-self', () => {
    const decoratorSelf = selfLoops().filter(
      (e) => owningTypeName(result, e.rel.sourceId) === 'loggingRepo',
    );
    assertIncludesAll(
      decoratorSelf.map((e) => `${e.source}→${e.target}:${e.rel.reason}@${e.rel.confidence}`),
      [
        `DeleteItem→DeleteItem:interface-dispatch-self@${EdgeConfidence.resolvedReference}`,
        `Count→Count:interface-dispatch-self@${EdgeConfidence.resolvedReference}`,
      ],
    );
    assert.equal(
      decoratorSelf.every((e) => e.rel.reason === 'interface-dispatch-self'),
      true,
    );
  });

  it('keeps same-implementation dispatch through a parameter, local, or field, marked', () => {
    assertIncludesAll(ownedCalls(), [
      'dirNode.Walk → dirNode.Walk:interface-dispatch-self',
      'dirNode.Walk → leafNode.Walk:interface-dispatch',
      'dirNode.Walk → linkNode.Walk:interface-dispatch',
      'dirNode.Walk → treeNode.Walk:interface-dispatch',
      'linkNode.Walk → linkNode.Walk:interface-dispatch-self',
      'linkNode.Walk → leafNode.Walk:interface-dispatch',
      'treeNode.Walk → treeNode.Walk:interface-dispatch-self',
      'treeNode.Walk → leafNode.Walk:interface-dispatch',
    ]);
    const nodeOwners = new Set(['dirNode', 'linkNode', 'treeNode']);
    const nodeSelf = selfLoops().filter((e) =>
      nodeOwners.has(owningTypeName(result, e.rel.sourceId)),
    );
    assert.ok(nodeSelf.length >= 3);
    for (const { rel } of nodeSelf) {
      assert.equal(rel.reason, 'interface-dispatch-self');
      assert.equal(rel.confidence, EdgeConfidence.resolvedReference);
    }
  });

  it('still dispatches from the decorator to the other implementation', () => {
    assert.ok(
      ownedCalls().includes('loggingRepo.DeleteItem → SqlRepo.DeleteItem:interface-dispatch'),
    );
    assert.ok(ownedCalls().includes('loggingRepo.Count → SqlRepo.Count:interface-dispatch'));
  });

  it("keeps dispatch to the decorator's other methods", () => {
    assert.ok(
      ownedCalls().includes('loggingRepo.DeleteItem → loggingRepo.Count:interface-dispatch'),
    );
  });

  it('keeps the full fan-out for a caller that is not an implementation', () => {
    const serviceFanout = ownedCalls()
      .filter((row) => row.startsWith('Service.Run →') && row.endsWith(':interface-dispatch'))
      .sort(compareCodeUnits);
    assert.deepEqual(serviceFanout, [
      'Service.Run → SqlRepo.DeleteItem:interface-dispatch',
      'Service.Run → loggingRepo.DeleteItem:interface-dispatch',
    ]);
  });

  it('never leaves an interface-dispatch self-loop unmarked', () => {
    assert.deepEqual(
      selfLoops().filter((e) => e.rel.reason === 'interface-dispatch'),
      [],
    );
  });
});

for (const [fixture, expected] of [
  [
    'go-structural-interface-cross-package',
    ['File → ReadCloser', 'File → Reader', 'GoodStore → Saver'],
  ],
  ['go-extern-qualified-signatures', ['Mem → Store']],
  ['go-undecided-satisfaction', ['Label → Named']],
] as const) {
  it(`labels the inferred structural relationships in ${fixture}`, async () => {
    const result = await analyzeFixture(`lang-resolution/${fixture}`);
    const relationships = getRelationships(result, 'IMPLEMENTS').filter((edge) =>
      edge.rel.reason?.startsWith('go-structural-implements'),
    );
    assert.deepEqual(edgeSet(relationships), expected);
  });
}
