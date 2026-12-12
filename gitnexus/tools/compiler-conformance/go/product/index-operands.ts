import assert from 'node:assert/strict';
import { it } from 'node:test';
import { getRelationships } from '../../../../test/helpers/resolution-graph.js';
import { compareCodeUnits } from '../../compare.mjs';
import { analyzeFixture } from '../fixture.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { rangesOverlap } from 'gitnexus-shared';
import { goProvider } from '../../../../dist/core/ingestion/languages/go.js';
import { extractParsedFile } from '../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { decodeReceiverChain } from '../../../../dist/core/ingestion/utils/receiver-chain-codec.js';
import {
  loadParseCache,
  pruneCache,
  saveParseCache,
  type ParseCache,
} from '../../../../dist/storage/parse-cache.js';
import { clearParsedFileStore } from '../../../../dist/storage/parsedfile-store.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { bundledParseWorker, runtimeParseIdentity } from '../../bundled-worker.mjs';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';
import type { PipelineResult } from '../fixture.js';
const FIXTURES = path.resolve(import.meta.dirname, '../../../../test/fixtures/lang-resolution');
function rejectedStoreCallLines(graph: PipelineResult): Set<number> {
  const lines = new Set<number>();
  for (const site of graph.resolutionOutcomes ?? []) {
    if (
      site.kind === 'suppressed' &&
      site.reason === 'receiver-unresolved' &&
      site.name === 'Store' &&
      site.siteKind === 'call'
    ) {
      lines.add(site.range.startLine);
    }
  }
  return lines;
}

function callSnapshot(result: PipelineResult) {
  return getRelationships(result, 'CALLS')
    .map(({ rel }) => rel)
    .sort((a, b) => compareCodeUnits(a.id, b.id));
}

it('captures Go index constants and binding names at each written subscript', async () => {
  const file = 'main.go';
  const source = await readFile(path.join(FIXTURES, 'go-index-operands', file), 'utf8');
  const parsed = extractParsedFile(goProvider, source, file);
  const calls = parsed.referenceSites.filter(
    (site) => site.kind === 'call' && site.name === 'Save',
  );
  const chainFor = (caller: string) => {
    const range = parsed.localDefs.find((def) => def.qualifiedName === caller)?.declarationRange;
    const sites = calls.filter((site) => range && rangesOverlap(range, site.atRange));
    assert.equal(sites.length, 1, caller);
    return sites[0].receiverChain;
  };
  assert.equal(chainFor('SliceFloat'), '3|v|ilfraction');
  assert.equal(chainFor('SliceImaginary'), '3|v|ilimaginary');
  assert.equal(chainFor('SlicePureZeroImaginary'), '3|v|il0');
  assert.equal(chainFor('ArrayRune'), '3|v|il1');
  assert.equal(chainFor('SliceHexFloat'), '3|v|il1');
  assert.equal(chainFor('NestedString'), '3|v|il0|ibk');
  assert.deepEqual(decodeReceiverChain(chainFor('SliceExpression'))?.steps, [
    { kind: 'index', operand: { kind: 'literal', value: 'constant:i%2B1' } },
  ]);
});

it('keeps compiler-accepted Go targets with long receivers and operand names', async () => {
  const graph = await analyzeFixture('compiler-conformance/go-index-long-identifiers');
  const callers = getRelationships(graph, 'CALLS')
    .filter(({ rel }) => rel.targetId === 'Method:case.go:User.Save#0')
    .map(({ source }) => source)
    .sort(compareCodeUnits);
  assert.deepEqual(callers, ['GoodLongBinding', 'GoodLongReceiver', 'StableName']);
});

it('uses the written type of each name in a Go const or var declaration', async () => {
  const result = await analyzeFixture('compiler-conformance/go-index-multi-name');
  const callers = getRelationships(result, 'CALLS')
    .filter(({ rel }) => rel.targetId === 'Method:main.go:User.Save#0')
    .map(({ source }) => source)
    .sort(compareCodeUnits);
  assert.deepEqual(callers, ['AcceptedConst', 'AcceptedVar']);
});

it('preserves Go method values and rejects both call and read edges from invalid slice indices', async () => {
  const result = await analyzeFixture('compiler-conformance/go-index-method-values');
  const method = 'Method:main.go:User.Save#0';
  const field = 'Property:main.go:User.Callback';
  const callers = (kind: 'CALLS' | 'ACCESSES', target: string) =>
    getRelationships(result, kind)
      .filter(({ rel }) => rel.targetId === target)
      .map(({ source }) => source);
  for (const kind of ['CALLS', 'ACCESSES'] as const) {
    const sources = [...callers(kind, method), ...callers(kind, field)];
    const rejected = sources.filter((name) => name.startsWith('Bad'));
    assert.deepEqual(rejected, [], kind);
  }
  for (const name of ['Call', 'NestedCall'])
    assert.ok(callers('CALLS', method).includes(name), name);
  for (const name of ['Read', 'NestedRead', 'ReadExpression', 'PlainRead'])
    assert.ok(callers('ACCESSES', method).includes(name), name);
  assert.ok(callers('CALLS', field).includes('CallCallback'));
  for (const name of ['ReadCallback', 'CallCallback'])
    assert.ok(callers('ACCESSES', field).includes(name), name);
});

it(
  'preserves the compiler-accepted Go targets through a worker parse and a disk-cache hit',
  { timeout: 120_000 },
  async (t) => {
    const storage = await mkdtemp(path.join(tmpdir(), 'go-index-operands-'));
    t.after(() => rm(storage, { recursive: true, force: true }));
    const identity = await runtimeParseIdentity();
    const analyze = (parseCache: ParseCache) =>
      runPipelineFromRepo(path.join(FIXTURES, 'go-index-operands'), () => {}, {
        workerPoolSize: 1,
        parseWorkerUrl: bundledParseWorker,
        skipGraphPhases: true,
        parseCache,
      });
    const coldCache = await loadParseCache(storage, identity, storage);
    const result = await analyze(coldCache);
    assert.equal(result.usedWorkerPool, true);
    const calls = getRelationships(result, 'CALLS').filter((edge) => edge.target === 'Save');
    const callers = (target: string) =>
      calls
        .filter((edge) => edge.rel.targetId === target)
        .map((edge) => edge.source)
        .sort(compareCodeUnits);
    const main = callers('Method:main.go:User.Save#0');
    const siblings = callers('Method:shadow/users.go:ShadowUser.Save#0');
    assert.deepEqual(main, [
      'AfterValueShadow',
      'ArrayRune',
      'ArrayWide',
      'GoodArrayKey',
      'GoodChannel',
      'GoodEmbeddedEmpty',
      'GoodEmbeddedMethod',
      'GoodReceiveChannel',
      'GoodStructKey',
      'MapAliasBuiltin',
      'MapAliasKey',
      'MapAnyNil',
      'MapArrayKey',
      'MapBool',
      'MapByteRune',
      'MapComplex',
      'MapComplex128Wide',
      'MapDistinctBool',
      'MapDistinctLiteral',
      'MapEmptyInterface',
      'MapFloat',
      'MapFloat32Round',
      'MapFloat64Wide',
      'MapIntFloat',
      'MapInterfaceDefined',
      'MapInterfaceEmptyBool',
      'MapInterfaceNil',
      'MapLocalType',
      'MapNamedEmpty',
      'MapNamedMethodKey',
      'MapNamedType',
      'MapNegativeKey',
      'MapPointerNil',
      'MapShadowKey',
      'MapSlices',
      'MapString',
      'MixedNested',
      'ReceiverShadow',
      'ShadowedStringKey',
      'SliceAssignedOffset',
      'SliceDeclaredBeforeBody',
      'SliceExpression',
      'SliceFloatInteger',
      'SliceHexFloat',
      'SliceLateType',
      'SliceNamedType',
      'SlicePureZeroImaginary',
      'SliceRune',
      'SliceShadowNil',
      'SliceShadowParameter',
      'SliceShadowRange',
      'SliceShadowShort',
      'SliceShadowTrue',
      'SliceShadowType',
      'SliceTypeParameter',
      'SliceUint64',
      'SliceUnknownCall',
      'UntypedConstant',
    ]);
    assert.deepEqual(siblings, ['SiblingKey', 'SiblingType', 'SiblingValue']);
    assert.equal(calls.length, main.length + siblings.length);

    pruneCache(coldCache, coldCache.usedKeys);
    await saveParseCache(storage, coldCache);
    await clearParsedFileStore(storage);
    const warm = await analyze(await loadParseCache(storage, identity, storage));
    assert.equal(warm.reparsedFileCount, 0);
    assert.equal(warm.parseCacheHitFileCount, result.reparsedFileCount);
    assert.deepEqual(callSnapshot(warm), callSnapshot(result));
  },
);

it('owns type parameters inside each generic Go type declaration', async () => {
  const file = 'main.go';
  const source = await readFile(path.join(FIXTURES, 'go-index-operands', file), 'utf8');
  const parsed = extractParsedFile(goProvider, source, file);
  for (const name of [
    'VecKey',
    'MapKey',
    'ArrayKey',
    'PointerKey',
    'ChannelKey',
    'FunctionKey',
    'AliasKey',
  ]) {
    const owners = parsed.scopes.filter((scope) => scope.bindings.has(name));
    assert.equal(owners.map((scope) => scope.id).length, 1, name);
    assert.notEqual(owners[0].id, parsed.moduleScope, name);
    assert.equal(owners[0].bindings.get(name)?.[0].def.type, 'Typedef', name);
  }
});

it('checks structural map operands and symbolic array bounds on calls and method values', async () => {
  const repo = path.join(FIXTURES, 'go-index-operands');
  const source = await readFile(path.join(repo, 'main.go'), 'utf8');
  const graph = await runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true });
  const accepted = [
    'GoodMethod',
    'GoodPointer',
    'GoodPromoted',
    'GoodEmbeddedPointer',
    'GoodNil',
    'GoodEmpty',
    'GoodArithmetic',
    'GoodNamedBound',
    'GoodShadowedBound',
    'GoodRepeatedBound',
    'GoodSpacedMap',
    'GoodTag',
    'GoodQuotedTag',
    'GoodRuneBound',
    'GoodComment',
    'GoodAnyFloat',
    'GoodRuneLength',
  ].sort(compareCodeUnits);
  for (const kind of ['CALLS', 'ACCESSES'] as const) {
    const actual = getRelationships(graph, kind)
      .filter(({ rel }) => rel.targetId === 'Method:main.go:Item.Store#0')
      .map(({ source }) => source);
    assert.deepEqual([...new Set(actual)].sort(compareCodeUnits), accepted, kind);
  }
  const declined = rejectedStoreCallLines(graph);
  const lines = source.split('\n');
  for (const name of [
    'BadPointer',
    'BadAlias',
    'BadDoublePointer',
    'BadPointerToInterface',
    'BadChannel',
    'BadArray',
    'BadFunction',
    'BadEmpty',
    'BadArithmetic',
    'BadNamedBound',
    'BadConstantIndex',
    'BadShadowedBound',
    'BadRepeatedBound',
    'BadSpacedMap',
    'BadAnyInt',
    'BadQuotedArray',
    'BadTagDelimiter',
    'BadRuneLength',
  ]) {
    const line = lines.findIndex((source) => source.startsWith(`func ${name}(`)) + 1;
    assert.equal(declined.has(line), true, name);
  }
});

for (const { title, fixture, file, expected } of [
  {
    title: 'binds type arguments in a generic field receiver with optional whitespace',
    fixture: 'go-instantiated-field-key',
    file: 'keys.go',
    expected: ['GoodCompact', 'GoodPointer', 'GoodSpaced'],
  },
  {
    title: 'checks the signatures required by a Go map interface key',
    fixture: 'go-method-map-key',
    file: 'main.go',
    expected: [
      'Accepted',
      'AcceptedAlias',
      'AcceptedEmbedded',
      'AcceptedEquivalent',
      'AcceptedError',
      'AcceptedInline',
      'AcceptedWider',
    ],
  },
  {
    title: 'checks composite type identity inside a Go map key or required method',
    fixture: 'go-composite-map-key',
    file: 'keys.go',
    expected: [
      'GoodEmbeddedInterface',
      'GoodFunc',
      'GoodInterface',
      'GoodLiteralInterface',
      'GoodMap',
      'GoodMethod',
    ],
  },
  {
    title: 'checks promoted methods on struct values used as interface map keys',
    fixture: 'go-promoted-map-key',
    file: 'keys.go',
    expected: [
      'GoodAlias',
      'GoodAnonymous',
      'GoodCycle',
      'GoodDirect',
      'GoodEmptyInterface',
      'GoodInterface',
      'GoodPtrEmbed',
      'GoodPtrOuter',
      'GoodShallow',
    ],
  },
  {
    title: 'checks the ordered fields and tags of a Go struct key',
    fixture: 'go-struct-map-key',
    file: 'keys.go',
    expected: [
      'GoodByteTag',
      'GoodEmbedded',
      'GoodEmptyTag',
      'GoodGroups',
      'GoodInterpreted',
      'GoodNamed',
      'GoodUnicode',
    ],
  },
])
  it(title, async () => {
    const repo = path.join(FIXTURES, fixture);
    const source = await readFile(path.join(repo, file), 'utf8');
    const graph = await runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true });
    const calls = getRelationships(graph, 'CALLS');
    const reads = getRelationships(graph, 'ACCESSES');
    for (const edges of [calls, reads]) {
      const actual = edges
        .filter(({ rel }) => rel.targetId === `Method:${file}:Item.Store#0`)
        .map(({ source }) => source)
        .sort(compareCodeUnits);
      assert.deepEqual(actual, expected);
    }
    const rejected = rejectedStoreCallLines(graph);
    for (const [index, line] of source.split('\n').entries()) {
      if (line.startsWith('func Bad')) assert.equal(rejected.has(index + 1), true, line);
    }
  });
