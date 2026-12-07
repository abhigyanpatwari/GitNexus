import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runPipelineFromRepo } from '../../../src/core/ingestion/pipeline.js';
import { FIXTURES, getRelationships } from './helpers.js';

it('declines an overload whose only remaining conversion is unproved (CS1503)', async () => {
  const result = await runPipelineFromRepo(
    path.resolve(FIXTURES, '../csharp-unproven-conversion'),
    () => {},
  );
  const calls = getRelationships(result, 'CALLS');
  expect(calls.some((edge) => edge.source === 'Main' && edge.target === 'Rejected')).toBe(true);
  expect(calls.filter((edge) => edge.source === 'Rejected' && edge.target === 'Pick')).toEqual([]);
});

// Running the fixture as a console project prints the compiler-selected overload for each caller.
const rows = [
  ['cU1', 'U1', 'S.U1#2~string,int'],
  ['cU3', 'U3', 'S.U3#2~Foo,string'],
  ['cField', 'Pick', 'S.Pick#1~string'],
  ['cThis', 'Pick', 'S.Pick#1~string'],
  ['cInt', 'Number', 'S.Number#1~int'],
  ['cNonconstant', 'Numeric', 'S.Numeric#1~double'],
  ['cClass', 'Pick', 'S.Pick#1~Foo'],
  ['cInnerWiden', 'Pick', 'S.Pick#1~Foo'],
  ['cVar', 'Pick', 'S.Pick#1~Foo'],
  ['cStatic', 'Pick', 'S.Pick#1~string'],
  ['cChain', 'Pick', 'S.Pick#1~Foo'],
  ['cProperty', 'Pick', 'S.Pick#1~Foo'],
  ['cReceiverField', 'Pick', 'S.Pick#1~Foo'],
  ['cSameReturn', 'Pick', 'S.Pick#1~string'],
  ['cOverload', 'Pick', undefined],
  ['cGeneric', 'Pick', undefined],
  ['cExtensionResult', 'Pick', undefined],
  ['cDynamic', 'Pick', undefined],
  ['cShadow', 'Pick', undefined],
  ['cLocal', 'Pick', undefined],
  ['cExtensionFallback', 'Pick', undefined],
  ['cDynamicCall', 'Pick', undefined],
  ['cEscaped', 'Pick', 'S.Pick#1~Foo'],
  ['cNull', 'Rate', undefined],
  ['cDefault', 'Number', undefined],
  ['cNameof', 'Pick', undefined],
  ['cLambda', 'Func', undefined],
  ['cTie', 'Mix', 'S.Mix#2~double,int'],
  ['cLiftedChoice', 'Lifted', 'S.Lifted#2~float,string'],
  ['cFloat', 'Tone', 'Factory.Tone#1~double'],
] as const;

describe('C# overloads with declared member types', () => {
  let edges: ReturnType<typeof getRelationships>;
  beforeAll(async () => {
    const result = await runPipelineFromRepo(
      path.resolve(FIXTURES, '../csharp-declared-arguments'),
      () => {},
    );
    edges = getRelationships(result, 'CALLS');
  });

  it.each(rows)('%s calls %s', (caller, method, target) => {
    const actual = edges
      .filter((edge) => edge.source === caller && edge.target === method)
      .map((edge) => edge.rel.targetId);
    expect(actual).toEqual(target === undefined ? [] : ['Method:Declarations.cs:' + target]);
  });
});

describe.each([
  {
    fixture: 'builtin',
    calls: [
      ['cNative', 'Ext.Native#2'],
      ['cNativeU', 'Ext.NativeU#2'],
      ['cNativeChar', 'Service.Prefer#1~nint'],
    ],
  },
  {
    fixture: 'shadowed',
    calls: [['cNative', 'Service.Native#1']],
  },
  {
    fixture: 'ambiguous',
    calls: [['cNativeAmbiguous', undefined]],
  },
])('C# native integers with $fixture names', ({ fixture, calls }) => {
  let edges: ReturnType<typeof getRelationships>;
  beforeAll(async () => {
    const result = await runPipelineFromRepo(
      path.resolve(FIXTURES, '../csharp-native-arguments', fixture),
      () => {},
    );
    edges = getRelationships(result, 'CALLS');
  });
  it.each(calls)('%s calls %s', (caller, target) => {
    const targets = edges.filter((edge) => edge.source === caller).map((edge) => edge.rel.targetId);
    expect(targets).toEqual(target === undefined ? [] : ['Method:Program.cs:' + target]);
  });
});
