import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';
import {
  goIndexedElementType,
  goMapValueType,
  normalizeGoReturnType,
  normalizeGoTypeName,
} from '../../../../dist/core/ingestion/languages/go/interpret.js';
import { runGoOracle } from '../go-report.mjs';
import { compareGoSnapshot, extractGitNexusGoSnapshot } from '../check.mjs';

const root = fileURLToPath(
  new URL('../../../../test/fixtures/compiler-conformance/go-range-bindings/', import.meta.url),
);

test('range declarations have the Go type of each iteration value in the loop block', async () => {
  const expected = {
    convertedOffset: 'int',
    convertedRune: 'rune',
    convertedItem: 'Item',
    convertedCount: 'Count',
    bidirectional: '*Item',
    received: 'Item',
    element: '*Item',
    made: 'Item',
    key: 'Key',
    mapKey: 'Key',
    mapValue: '*Item',
    index: 'int',
    sliceValue: 'Item',
    offset: 'int',
    arrayValue: 'Item',
    integer: 'uint16',
    number: 'Count',
    literal: 'int',
    position: 'int',
    character: 'rune',
    quoted: 'rune',
    yielded: '*Item',
    entryKey: 'Key',
    entryValue: '*Item',
    first: 'Key',
    second: '*Item',
    single: '*Item',
    pairKey: 'Key',
    pairValue: '*Item',
    produced: '*Item',
    sibling: '*Item',
    shared: 'Key',
    methodItem: '*Item',
    methodKey: 'Key',
    batch: '[]Item',
    member: 'Item',
  };
  const types = {};
  const oracle = runGoOracle(root);
  let observation;
  const result = await runPipelineFromRepo(root, () => {}, {
    onScopeResolved(value) {
      observation = value;
      // The pipeline root is the fixture module. Nested packages test rejection and shadowing.
      for (const file of value.parsedFiles) {
        if (file.filePath !== 'ranges.go' && file.filePath !== 'iterators.go') continue;
        for (const scope of file.scopes) {
          for (const [name, type] of scope.typeBindings) {
            if (!Object.hasOwn(expected, name)) continue;
            assert.equal(scope.kind, 'Block', name);
            assert.ok(!Object.hasOwn(types, name), name);
            types[name] = type.rawName;
          }
        }
      }
    },
  });
  assert.deepEqual(types, expected);
  compareGoSnapshot(oracle, extractGitNexusGoSnapshot(result, observation));
});

test('indexing peels one bracketed type and preserves its element spelling', () => {
  for (const [type, element] of [
    [' [] *Item ', '*Item'],
    ['[count]  [4]*model.Item', '[4]*model.Item'],
    ['[count]\n\t*model.Item', '*model.Item'],
    ['map[Key] *model.Item', '*model.Item'],
    ['map[Key] /* result */ Item', 'Item'],
    ['[3] /* element */ * /* pointer */ model.Item', '*model.Item'],
    ['[] /* unfinished', undefined],
    ['map[[2]int]*model.Item', '*model.Item'],
    ['map [struct{ Key int `json:"]"` }][]Item', '[]Item'],
    ["[']']*Item", '*Item'],
    [`[3]${' '.repeat(65536)}*Item`, '*Item'],
    ['[3]   ', undefined],
    ['[3', undefined],
    ['model.Item', undefined],
    ['[3]struct {\nValue int\n}', undefined],
  ]) {
    assert.equal(goIndexedElementType(type), element);
  }
  assert.equal(goMapValueType('map[]Item'), undefined);
  assert.equal(goMapValueType('map[Key]'), undefined);
  assert.equal(goMapValueType('map[Key]\t'), undefined);
  assert.equal(goMapValueType('map[Key]   '), undefined);
  assert.equal(goMapValueType('map[Key]\n'), undefined);
  assert.equal(normalizeGoTypeName('map[Key] /* result */ Item'), 'Item');
});

test('function bindings keep the first result spelling across parameter whitespace', () => {
  const signature = 'func(key Key)\n\t*model.Item';
  assert.equal(normalizeGoTypeName(signature), 'Item');
  assert.equal(normalizeGoReturnType(signature), '*model.Item');
  for (const normalize of [normalizeGoTypeName, normalizeGoReturnType]) {
    assert.equal(normalize('func()'), '');
    assert.equal(normalize('func(key'), 'func(key');
    assert.equal(normalize('func()struct {\nValue int\n}'), 'func()struct {\nValue int\n}');
  }
});
