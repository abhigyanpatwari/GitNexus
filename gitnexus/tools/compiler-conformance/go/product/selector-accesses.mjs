import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareCodeUnits, compareStringTuples } from '../../compare.mjs';
import { emitGoScopeCaptures } from '../../../../dist/core/ingestion/languages/go/captures.js';
import { interpretGoTypeBinding } from '../../../../dist/core/ingestion/languages/go/interpret.js';
import { goScopeResolver } from '../../../../dist/core/ingestion/languages/go/scope-resolver.js';
import { resolveGoMember } from '../../../../dist/core/ingestion/languages/go/selector.js';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';
import {
  decodeReceiverChain,
  encodeReceiverChain,
} from '../../../../dist/core/ingestion/utils/receiver-chain-codec.js';

async function accesses(fixture) {
  const dir = fileURLToPath(
    new URL('../../../../test/fixtures/compiler-conformance/' + fixture, import.meta.url),
  );
  const { graph } = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
  return [...graph.iterRelationshipsByType('ACCESSES')]
    .map((edge) => [edge.sourceId, edge.targetId, edge.reason])
    .sort(compareStringTuples);
}

test('reads the field declared at the nearest accessible embedding depth', async () => {
  assert.deepEqual(await accesses('go-selector-promotion'), [
    ['Function:main.go:byPointer', 'Property:foreign/base.go:Base.Entry', 'read'],
    ['Function:main.go:byValue', 'Property:foreign/base.go:Base.Entry', 'read'],
    ['Function:main.go:direct', 'Property:main.go:Shadow.Entry', 'read'],
    ['Function:main.go:genericField', 'Property:foreign/base.go:Generic.Entry', 'read'],
    ['Function:main.go:inherited', 'Property:main.go:Shadow.Entry', 'read'],
  ]);
});

test('rejects ambiguous and inaccessible member reads', async () => {
  const members = (await accesses('go-selector-rejections')).filter(([caller]) =>
    /:(ambiguousField|ambiguousMethod|hiddenField|hiddenMethod|copyAmbiguous|copyHidden)$/.test(
      caller,
    ),
  );
  assert.deepEqual(members, []);
});

test('private fields are visible to same-package tests only', async () => {
  const reads = (await accesses('go-selector-rejections')).filter(([caller]) =>
    caller.includes('_test.go:'),
  );
  assert.deepEqual(reads, [
    ['Function:lib/internal_test.go:internalField', 'Property:lib/lib.go:Foreign.secret', 'read'],
  ]);
});

for (const [fixture, receiver, rejection] of [
  ['go-map-element-methods', 'm["k"]', 'map element is not addressable'],
  ['go-selector-rejections', 'v.Member', 'ambiguous selector at the same embedding depth'],
]) {
  test(`a truncated ${receiver} cannot establish a selector rejection`, async (t) => {
    const member = t.mock.method(goScopeResolver, 'resolveReceiverMember');
    await accesses(fixture);
    const rejected = member.mock.calls.find(
      ({ arguments: [, , site], result }) =>
        site.kind === 'call' &&
        site.explicitReceiver?.name === receiver &&
        result?.detail === rejection,
    );
    assert.ok(rejected, `expected the complete ${receiver} to reject this call`);

    // Replay the real hook input with the codec's truncation marker.
    const [owner, name, site, scopes, model] = rejected.arguments;
    const chain = decodeReceiverChain(site.receiverChain);
    assert.ok(chain && !chain.truncated);
    const receiverChain = encodeReceiverChain(chain.baseReceiverName, chain.steps, {
      truncated: true,
    });
    assert.ok(receiverChain);
    assert.equal(
      resolveGoMember(owner, name, { ...site, receiverChain }, scopes, model),
      undefined,
    );
  });
}

for (const [fixture, file, paths] of [
  ['go-promoted-field-shadow', 'main.go', ['p.In', 'p.In', 'v.Logger']],
  ['go-package-variable-alias', 'main.go', ['p.Address', 'p.Address']],
  ['go-qualified-chain-values', 'values/values.go', ['p.Save']],
]) {
  test(`selector assignments in ${fixture} carry value lookup paths`, () => {
    const source = readFileSync(
      new URL(`../../../../test/fixtures/compiler-conformance/${fixture}/${file}`, import.meta.url),
      'utf8',
    );
    const matches = emitGoScopeCaptures(source, file).filter(
      (match) => match['@type-binding.member-access'],
    );
    const bindings = matches.map(interpretGoTypeBinding);
    const actualPaths = bindings.map((binding) => binding.rawTypeName);
    actualPaths.sort(compareCodeUnits);
    assert.deepEqual(actualPaths, paths);
    assert.ok(bindings.every((binding) => binding.source === 'assignment-inferred'));
    for (const match of matches) assert.equal(match['@type-binding.type'], undefined);
  });
}
