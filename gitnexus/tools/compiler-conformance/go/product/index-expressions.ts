import assert from 'node:assert/strict';
import { it } from 'node:test';
import { getRelationships } from '../../../../test/helpers/resolution-graph.js';
import { compareCodeUnits } from '../../compare.mjs';
import { analyzeFixture } from '../fixture.js';
import { readFile } from 'node:fs/promises';
it('checks the result types of written calls, conversions, literals and unary operators', async () => {
  const graph = await analyzeFixture('compiler-conformance/go-index-expression-evidence');
  const source = await readFile(
    new URL(
      '../../../../test/fixtures/compiler-conformance/go-index-expression-evidence/expr.go',
      import.meta.url,
    ),
    'utf8',
  );
  const calls = new Set(
    getRelationships(graph, 'CALLS')
      .filter(({ rel }) => rel.targetId === 'Method:expr.go:Item.Use#0')
      .map(({ source }) => source),
  );
  const declined = new Set(
    (graph.resolutionOutcomes ?? []).flatMap((entry) =>
      entry.kind === 'suppressed' &&
      entry.reason === 'receiver-unresolved' &&
      entry.name === 'Use' &&
      entry.siteKind === 'call'
        ? [entry.range.startLine]
        : [],
    ),
  );
  for (const name of [
    'GoodReturn',
    'GoodIntegerReturn',
    'GoodConversion',
    'GoodClosure',
    'GoodLiteral',
    'GoodWord',
    'GoodUntyped',
    'GoodSignedKey',
    'GoodDoubleMinus',
    'GoodPositiveKey',
    'GoodValue',
    'GoodPointerMethod',
    'GoodGeneric',
    'GoodTypeParam',
  ])
    assert.equal(calls.has(name), true, name);
  for (const name of [
    'BadReturn',
    'BadConversion',
    'BadClosure',
    'BadLiteral',
    'BadSigned',
    'BadSignedLiteral',
    'BadWord',
    'BadUntyped',
    'BadSignedUntyped',
    'BadSignedWord',
    'BadNegativeIndex',
    'BadNegativeKey',
    'BadMissingMethod',
    'BadPointerMethod',
    'BadGeneric',
    'BadTypeParam',
  ]) {
    assert.equal(calls.has(name), false, name);
    assert.equal(
      declined.has(
        source
          .split('\n')
          .findIndex(
            (line) => line.startsWith(`func ${name}(`) || line.startsWith(`func ${name}[`),
          ) + 1,
      ),
      true,
      name,
    );
  }
});

it('checks named collections, pointers to arrays, compiler-known noncontainers and call results', async () => {
  const data = await analyzeFixture('compiler-conformance/go-index-container-types');
  const containers = await readFile(
    new URL(
      '../../../../test/fixtures/compiler-conformance/go-index-container-types/containers.go',
      import.meta.url,
    ),
    'utf8',
  );
  for (const kind of ['CALLS', 'ACCESSES'] as const) {
    const edges = new Set(
      getRelationships(data, kind)
        .filter(({ rel }) => rel.targetId === 'Method:containers.go:Entry.Load#0')
        .map(({ source }) => source),
    );
    for (const name of [
      'GoodNamed',
      'GoodNamedMap',
      'GoodArrayPointer',
      'GoodReturn',
      'GoodConstant',
      'GoodField',
      'GoodConcreteField',
      'GoodVariadic',
      'GoodZeroVariadic',
      'GoodSpread',
    ])
      assert.equal(edges.has(name), true, kind + ' ' + name);
    for (const name of [
      'BadNamed',
      'BadNamedMap',
      'BadArrayPointer',
      'BadEmbedded',
      'BadAny',
      'BadPointer',
      'BadString',
      'BadReturn',
      'BadConstant',
      'BadConcreteField',
      'BadNestedField',
      'BadMissing',
      'BadSpread',
    ])
      assert.equal(edges.has(name), false, kind + ' ' + name);
  }
  const refusals = new Set(
    (data.resolutionOutcomes ?? []).flatMap((entry) =>
      entry.kind === 'suppressed' &&
      entry.name === 'Load' &&
      entry.reason === 'receiver-unresolved' &&
      entry.siteKind === 'call'
        ? [entry.range.startLine]
        : [],
    ),
  );
  for (const [index, line] of containers.split('\n').entries())
    if (line.startsWith('func Bad')) assert.equal(refusals.has(index + 1), true, line);
});

// go run prints User.Save for every call here: a range variable declared with :=
// hides an outer variable of the same name in its loop, and an inner range
// reads the type of the outer range variable.
it('binds a := range variable in the loop, not in the enclosing function', async () => {
  const calls = getRelationships(
    await analyzeFixture('compiler-conformance/go-range-shadow'),
    'CALLS',
  )
    .filter(({ target }) => target === 'Save')
    .map(({ source: caller, rel }) => [caller, rel.targetId]);
  assert.deepEqual(
    calls.sort(([a], [b]) => compareCodeUnits(a, b)),
    [
      ['nested', 'Method:main.go:User.Save#0'],
      ['nestedMap', 'Method:main.go:User.Save#0'],
      ['plainValue', 'Method:main.go:User.Save#0'],
      ['shadowOnly', 'Method:main.go:User.Save#0'],
      ['shadowedByKey', 'Method:main.go:User.Save#0'],
    ],
  );
});
