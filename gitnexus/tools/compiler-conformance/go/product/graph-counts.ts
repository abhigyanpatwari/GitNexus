import assert from 'node:assert/strict';
import { it } from 'node:test';
import { getNodesByLabel, getRelationships } from '../../../../test/helpers/resolution-graph.js';
import { analyzeFixture } from '../fixture.js';

it('retains the multiplicity of package nodes and edges', async () => {
  const result = await analyzeFixture('lang-resolution/go-pkg');
  for (const [label, count] of [
    ['Struct', 2],
    ['Interface', 1],
    ['Function', 5],
  ] as const) {
    assert.equal(getNodesByLabel(result, label).length, count, label);
  }
  for (const [label, count] of [
    ['CALLS', 7],
    ['IMPORTS', 7],
    ['EXTENDS', 1],
    ['IMPLEMENTS', 0],
  ] as const) {
    assert.equal(getRelationships(result, label).length, count, label);
  }
});

it('keeps both Handler declarations when two packages declare the same name', async () => {
  const result = await analyzeFixture('lang-resolution/go-ambiguous');
  assert.equal(getNodesByLabel(result, 'Struct').filter((name) => name === 'Handler').length, 2);
});

const twoSaveCalls = new Set([
  'go-receiver-resolution',
  'go-constructor-type-inference',
  'go-pointer-constructor-inference',
  'go-nullable-receiver',
]);

for (const fixture of [
  'go-receiver-resolution',
  'go-constructor-type-inference',
  'go-pointer-constructor-inference',
  'go-multi-return-inference',
  'go-return-type-inference',
  'go-nullable-receiver',
  'go-assignment-chain',
  'go-map-range',
  'go-for-call-expr',
]) {
  it(`preserves the two distinct Save declarations in ${fixture}`, async () => {
    const result = await analyzeFixture(`lang-resolution/${fixture}`);
    assert.equal(getNodesByLabel(result, 'Method').filter((name) => name === 'Save').length, 2);
    const calls = getRelationships(result, 'CALLS').filter(({ target }) => target === 'Save');
    if (twoSaveCalls.has(fixture)) {
      assert.equal(calls.length, 2);
    }
    if (fixture === 'go-nullable-receiver') {
      for (const file of ['models/user.go', 'models/repo.go']) {
        assert.equal(calls.filter(({ targetFilePath }) => targetFilePath === file).length, 1);
      }
    }
    if (fixture === 'go-assignment-chain') {
      for (const caller of ['processEntities', 'processWithVar']) {
        assert.equal(
          calls.filter((edge) => edge.source === caller && edge.targetFilePath.endsWith('user.go'))
            .length,
          1,
        );
      }
    }
  });
}

it('emits one embedding edge for a single embedded base', async () => {
  const result = await analyzeFixture('lang-resolution/go-parent-resolution');
  assert.equal(getRelationships(result, 'EXTENDS').length, 1);
});

it('publishes one call per mixed chain', async () => {
  const result = await analyzeFixture('lang-resolution/go-mixed-chain');
  const calls = getRelationships(result, 'CALLS');
  for (const [caller, method] of [
    ['processWithService', 'Save'],
    ['processWithUser', 'GetName'],
  ]) {
    assert.equal(
      calls.filter(({ source, target }) => source === caller && target === method).length,
      1,
    );
  }
});

it('publishes one Who edge per promoted-field call', async () => {
  const result = await analyzeFixture('compiler-conformance/go-promoted-field-shadow');
  const calls = getRelationships(result, 'CALLS');
  for (const caller of ['use', 'useDirect', 'useVarShort', 'useVarSpec', 'useVarDirect']) {
    assert.equal(calls.filter((e) => e.source === caller && e.target === 'Who').length, 1, caller);
  }
});
