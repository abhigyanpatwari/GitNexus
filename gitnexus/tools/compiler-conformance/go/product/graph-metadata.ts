import assert from 'node:assert/strict';
import { compareCodeUnits } from '../../compare.mjs';
import { before, describe, it } from 'node:test';
import { analyzeFixture, edgeSet, type PipelineResult } from '../fixture.js';
import { goScopeResolver } from '../../../../dist/core/ingestion/languages/go/scope-resolver.js';
import {
  getRelationships,
  getNodesByLabel,
  getNodesByLabelFull,
} from '../../../../test/helpers/resolution-graph.js';

describe('Go package import & call resolution', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-pkg');
  });
  it('no OVERRIDES edges target Property nodes', () => {
    const overrides = getRelationships(result, 'METHOD_OVERRIDES');
    for (const edge of overrides) {
      const target = result.graph.getNode(edge.rel.targetId);
      assert.ok(target);
      assert.notEqual(target.label, 'Property');
    }
  });
});

describe('Go call resolution with arity filtering', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-calls');
  });
  it('resolves main → WriteAudit to internal/onearg/log.go via arity narrowing', () => {
    const calls = getRelationships(result, 'CALLS');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].source, 'main');
    assert.equal(calls[0].sourceFilePath, 'cmd/main.go');
    assert.equal(calls[0].target, 'WriteAudit');
    assert.equal(calls[0].targetFilePath, 'internal/onearg/log.go');
    assert.equal(calls[0].rel.reason, 'import-resolved');
  });
});

const userFields = ['User → Name', 'User → Address', 'Address → City'];
for (const [fixture, names, expectedMembers] of [
  ['go-field-types', ['Address', 'Name', 'City'], userFields],
  [
    'go-deep-field-chain',
    ['Address', 'City', 'ZipCode'],
    [...userFields, 'Address → Street', 'City → ZipCode'],
  ],
] as const) {
  describe(fixture, () => {
    let result: PipelineResult;
    before(async () => {
      result = await analyzeFixture('lang-resolution/' + fixture);
    });

    it('detects Property nodes for every named struct field', () => {
      const fields = new Set(getNodesByLabel(result, 'Property'));
      for (const name of names) assert.ok(fields.has(name), name);
    });

    it('publishes the complete HAS_PROPERTY edges with their original multiplicity', () => {
      assert.deepEqual(
        edgeSet(getRelationships(result, 'HAS_PROPERTY')),
        [...expectedMembers].sort(compareCodeUnits),
      );
    });

    if (fixture === 'go-field-types') {
      it('retains the field names in full Property records', () => {
        const properties = getNodesByLabelFull(result, 'Property');
        for (const name of names)
          assert.ok(
            properties.some((field) => field.name === name),
            name,
          );
      });
    }
  });
}

describe('Mixed field+call chain resolution (Go)', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-mixed-chain');
  });
  it('detects Property nodes for mixed-chain fields', () => {
    const properties = new Set(getNodesByLabel(result, 'Property'));
    assert.ok(properties.has('City'));
    assert.ok(properties.has('Address'));
  });
});

describe('Go cross-file binding propagation', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('cross-file-binding/go-cross-file');
  });
  it('emits HAS_METHOD edges linking Save and GetName to User', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const saveEdge = hasMethod.find((e) => e.source === 'User' && e.target === 'Save');
    const getNameEdge = hasMethod.find((e) => e.source === 'User' && e.target === 'GetName');
    assert.notEqual(saveEdge, undefined);
    assert.notEqual(getNameEdge, undefined);
  });
});

describe('Go method enrichment', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-method-enrichment');
  });
  it('marks Classify static and preserves its declared parameter type', () => {
    const classify = result.graph.getNode('Function:animal.go:Classify');
    assert.equal(classify?.properties.isStatic, true);
    assert.deepEqual(classify.properties.parameterTypes, ['string']);
  });
  it('marks the public Speak methods and distinguishes the abstract declaration', () => {
    const abstract = result.graph.getNode('Method:animal.go:Animal.Speak#0');
    const concrete = result.graph.getNode('Method:animal.go:Dog.Speak#0');
    assert.equal(abstract?.properties.visibility, 'public');
    assert.equal(concrete?.properties.visibility, 'public');
    assert.equal(abstract.properties.isAbstract, true);
    assert.equal(concrete.properties.isAbstract, false);
  });
});

describe('Go grouped type declaration scoping (#2837)', () => {
  const typeProps = (label: 'Struct' | 'Interface', name: string): Record<string, unknown> =>
    getNodesByLabelFull(result, label).find((n) => n.name === name)?.properties ?? {};
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-grouped-type-decl');
  });
  it('keeps the package-qualified name on every Go type', () => {
    assert.equal(typeProps('Struct', 'WaveService').qualifiedName, 'services.WaveService'); // plain
    assert.equal(typeProps('Struct', 'PickService').qualifiedName, 'services.PickService'); // grouped, 2nd
    assert.equal(typeProps('Interface', 'MetricSink').qualifiedName, 'repository.MetricSink'); // grouped iface, 2nd
  });

  it('keeps the godoc description on every Go type', () => {
    assert.ok(typeProps('Struct', 'WaveService').description); // plain
    assert.ok(typeProps('Struct', 'PickService').description); // grouped, 2nd
    assert.ok(typeProps('Interface', 'OrderRepository').description); // plain interface
  });

  it('attributes grouped-block members to their own struct', () => {
    const props = new Set(
      getRelationships(result, 'HAS_PROPERTY').map((e) => `${e.source}.${e.target}`),
    );
    assert.ok(props.has('PickService.orderRepo'));
    assert.ok(props.has('Decoy.orderRepo'));
    const methods = new Set(
      getRelationships(result, 'HAS_METHOD').map((e) => `${e.source}.${e.target}`),
    );
    assert.ok(methods.has('MetricSink.Observe'));
    assert.ok(!methods.has('AuditSink.Observe'));
  });
});

describe('Go undecided interface satisfaction', () => {
  let result: PipelineResult;
  before(async () => {
    result = await analyzeFixture('lang-resolution/go-undecided-satisfaction');
  });
  it('reports the interface it could not decide, and only that one', () => {
    const undecided = result.undecidedSatisfaction
      .map((entry) => entry.interfaceName)
      .sort(compareCodeUnits);
    assert.deepEqual(undecided, ['Drawer']);
  });

  it('names the candidate type, so a query on the implementation can be hedged', () => {
    const drawer = result.undecidedSatisfaction.find((e) => e.interfaceName === 'Drawer');
    assert.deepEqual(drawer?.candidateNames, ['Canvas']);
  });
});

it('captures the Go module manifests once without reloading them', async (t) => {
  const capture = t.mock.method(goScopeResolver, 'captureResolutionConfig');
  const reload = t.mock.method(goScopeResolver, 'loadResolutionConfig');
  await analyzeFixture('lang-resolution/go-multi-module-workspace');
  assert.equal(capture.mock.callCount(), 1);
  assert.equal(reload.mock.callCount(), 0);
});
