import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { rangesOverlap } from 'gitnexus-shared';
import { expect, it } from 'vitest';
import { compareCodeUnits } from '../../../src/lib/utils.js';
import { goProvider } from '../../../src/core/ingestion/languages/go.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';
import { decodeReceiverChain } from '../../../src/core/ingestion/utils/receiver-chain-codec.js';
import {
  loadParseCache,
  pruneCache,
  saveParseCache,
  type ParseCache,
} from '../../../src/storage/parse-cache.js';
import { clearParsedFileStore } from '../../../src/storage/parsedfile-store.js';
import { runtimeParseIdentity } from '../../helpers/runtime-parse-identity.js';
import { createTempDirPool } from '../../helpers/temp-dir-pool.js';
import {
  FIXTURES,
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from './helpers.js';

const stores = createTempDirPool('go-index-operands-');
const worker = new URL('../../../dist/core/ingestion/workers/parse-worker.js', import.meta.url);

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
    .sort((a, b) => a.id.localeCompare(b.id));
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
    expect(sites, caller).toHaveLength(1);
    return sites[0].receiverChain;
  };
  expect(chainFor('SliceFloat')).toBe('3|v|ilfraction');
  expect(chainFor('SliceImaginary')).toBe('3|v|ilimaginary');
  expect(chainFor('SlicePureZeroImaginary')).toBe('3|v|il0');
  expect(chainFor('ArrayRune')).toBe('3|v|il1');
  expect(chainFor('SliceHexFloat')).toBe('3|v|il1');
  expect(chainFor('NestedString')).toBe('3|v|il0|ibk');
  expect(decodeReceiverChain(chainFor('SliceExpression'))?.steps).toEqual([
    { kind: 'index', operand: { kind: 'literal', value: 'constant:i%2B1' } },
  ]);
});

it('keeps compiler-accepted Go targets with long receivers and operand names', async () => {
  const receiver = 'users'.padEnd(508, 'x');
  const operand = 'index'.padEnd(512, 'k');
  const caller = (name: string, base: string, index: string, annotation = '') => {
    const parameter = annotation ? `, ${index} ${annotation}` : '';
    return `func ${name}(${base} []User${parameter}) { ${base}[${index}].Save() }`;
  };
  const repo = stores.dir();
  writeFixtureRepo(repo, {
    'case.go': [
      'package example',
      'type User struct{}',
      'func (User) Save() {}',
      caller('GoodLongReceiver', receiver, '0'),
      caller('BadLongReceiver', receiver, 'true'),
      caller('GoodLongBinding', receiver, 'k', 'int'),
      caller('BadLongBinding', receiver, 'k', 'bool'),
      caller('StableName', 'v', operand, 'int'),
      caller('WrongName', 'v', operand, 'bool'),
      '',
    ].join('\n'),
  });
  const graph = await runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true });
  const callers = getRelationships(graph, 'CALLS')
    .filter(({ rel }) => rel.targetId === 'Method:case.go:User.Save#0')
    .map(({ source }) => source)
    .sort(compareCodeUnits);
  expect(callers).toEqual(['GoodLongBinding', 'GoodLongReceiver', 'StableName']);
});

it('uses the written type of each name in a Go const or var declaration', async () => {
  const repo = stores.dir();
  writeFixtureRepo(repo, {
    'main.go': `package example

type User struct{}
func (User) Save() {}

func AcceptedConst(v []User) { const first, key int = 0, 1; v[key].Save() }
func RejectedConst(v []User) { const first, key bool = false, true; v[key].Save() }
func AcceptedVar(v []User) { var _, key int = 0, 1; v[key].Save() }
func RejectedVar(v []User) { var _, key string = "", "x"; v[key].Save() }
`,
  });
  const result = await runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true });
  const callers = getRelationships(result, 'CALLS')
    .filter(({ rel }) => rel.targetId === 'Method:main.go:User.Save#0')
    .map(({ source }) => source)
    .sort(compareCodeUnits);
  expect(callers).toEqual(['AcceptedConst', 'AcceptedVar']);
});

it('preserves Go method values and rejects both call and read edges from invalid slice indices', async () => {
  const repo = stores.dir();
  writeFixtureRepo(repo, {
    'main.go': `package example

type User struct{ Callback func() }
func (User) Save() {}

func Call(v []User) { v[0].Save() }
func BadCall(v []User) { v[true].Save() }
func NestedCall(v [][]User) { v[0][0].Save() }
func BadFirstCall(v [][]User) { v[true][0].Save() }
func BadLastCall(v [][]User, k string) { v[0][k].Save() }
func Read(v []User) func() { return v[0].Save }
func BadRead(v []User) func() { return v[true].Save }
func NestedRead(v [][]User) func() { return v[0][0].Save }
func BadFirstRead(v [][]User) func() { return v[true][0].Save }
func BadLastRead(v [][]User, k string) func() { return v[0][k].Save }
func ReadExpression(v []User, n int) func() { return v[n+1].Save }
func PlainRead(v User) func() { return v.Save }
func ReadCallback(v []User) func() { return v[0].Callback }
func CallCallback(v []User) { v[0].Callback() }
func BadCallback(v []User) func() { return v[true].Callback }
`,
  });
  const result = await runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true });
  const method = 'Method:main.go:User.Save#0';
  const field = 'Property:main.go:User.Callback';
  const callers = (kind: 'CALLS' | 'ACCESSES', target: string) =>
    getRelationships(result, kind)
      .filter(({ rel }) => rel.targetId === target)
      .map(({ source }) => source);
  for (const kind of ['CALLS', 'ACCESSES'] as const) {
    const sources = [...callers(kind, method), ...callers(kind, field)];
    const rejected = sources.filter((name) => name.startsWith('Bad'));
    expect(rejected, kind).toEqual([]);
  }
  expect(callers('CALLS', method)).toEqual(expect.arrayContaining(['Call', 'NestedCall']));
  expect(callers('ACCESSES', method)).toEqual(
    expect.arrayContaining(['Read', 'NestedRead', 'ReadExpression', 'PlainRead']),
  );
  expect(callers('CALLS', field)).toContain('CallCallback');
  expect(callers('ACCESSES', field)).toEqual(
    expect.arrayContaining(['ReadCallback', 'CallCallback']),
  );
});

it('preserves the compiler-accepted Go targets through a worker parse and a disk-cache hit', async () => {
  const storage = stores.dir();
  const identity = await runtimeParseIdentity();
  const analyze = (parseCache: ParseCache) =>
    runPipelineFromRepo(path.join(FIXTURES, 'go-index-operands'), () => {}, {
      workerPoolSize: 1,
      workerUrlForTest: worker,
      skipGraphPhases: true,
      parseCache,
    });
  const coldCache = await loadParseCache(storage, identity, storage);
  const result = await analyze(coldCache);
  expect(result.usedWorkerPool).toBe(true);
  const calls = getRelationships(result, 'CALLS').filter((edge) => edge.target === 'Save');
  const callers = (target: string) =>
    calls
      .filter((edge) => edge.rel.targetId === target)
      .map((edge) => edge.source)
      .sort(compareCodeUnits);
  const main = callers('Method:main.go:User.Save#0');
  const siblings = callers('Method:shadow/users.go:ShadowUser.Save#0');
  expect(main).toEqual([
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
  expect(siblings).toEqual(['SiblingKey', 'SiblingType', 'SiblingValue']);
  expect(calls).toHaveLength(main.length + siblings.length);

  pruneCache(coldCache, coldCache.usedKeys);
  await saveParseCache(storage, coldCache);
  await clearParsedFileStore(storage);
  const warm = await analyze(await loadParseCache(storage, identity, storage));
  expect(warm.reparsedFileCount).toBe(0);
  expect(warm.parseCacheHitFileCount).toBe(result.reparsedFileCount);
  expect(callSnapshot(warm)).toEqual(callSnapshot(result));
}, 120_000);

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
    expect(
      owners.map((scope) => scope.id),
      name,
    ).toHaveLength(1);
    expect(owners[0].id, name).not.toBe(parsed.moduleScope);
    expect(owners[0].bindings.get(name)?.[0].def.type, name).toBe('Typedef');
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
    expect.soft([...new Set(actual)].sort(compareCodeUnits), kind).toEqual(accepted);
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
    expect.soft(declined.has(line), name).toBe(true);
  }
});

it.each([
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
])('$title', async ({ fixture, file, expected }) => {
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
    expect.soft(actual).toEqual(expected);
  }
  const rejected = rejectedStoreCallLines(graph);
  for (const [index, line] of source.split('\n').entries()) {
    if (line.startsWith('func Bad')) expect.soft(rejected.has(index + 1), line).toBe(true);
  }
});
