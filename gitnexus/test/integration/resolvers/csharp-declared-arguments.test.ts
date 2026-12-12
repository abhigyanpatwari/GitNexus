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

describe('C# member arguments in instance and extension lookup', () => {
  let edges: ReturnType<typeof getRelationships>;
  beforeAll(async () => {
    const result = await runPipelineFromRepo(
      path.resolve(FIXTURES, '../csharp-member-extension-arguments'),
      () => {},
    );
    edges = getRelationships(result, 'CALLS');
  });

  it.each([
    ['cInside', 'Hidden', 'Receiver.Hidden#1'],
    ['cInsideDefault', 'HiddenDefault', 'Receiver.HiddenDefault#1'],
    ['cHidden', 'Hidden', 'Extensions.Hidden#2'],
    ['cDefaultPrivate', 'HiddenDefault', 'Extensions.HiddenDefault#2'],
    ['cInterface', 'Open', 'IReadable.Open#1'],
    ['cOpen', 'Select', 'Program.Select#1~string'],
    ['cTitle', 'Select', 'Program.Select#1~string'],
    ['cMethod', 'Relay', 'Extensions.Relay#2'],
    ['cProperty', 'Relay', 'Extensions.Relay#2'],
    ['cField', 'Relay', 'Extensions.Relay#2'],
    ['cInt', 'Relay', 'Receiver.Relay#1'],
  ])('%s reaches %s', (caller, method, target) => {
    const matches = edges.filter((edge) => edge.source === caller && edge.target === method);
    expect(matches.map((edge) => edge.rel.targetId)).toEqual(['Method:Program.cs:' + target]);
  });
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
  // Roslyn selects int? over object here. A nullable int boxes to object.
  ['cNull', 'Rate', 'Factory.Rate#1~int?'],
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

const nativeIntegerCases = [
  {
    fixture: 'builtin',
    calls: [
      ['cNative', 'Ext.Native#2'],
      ['cNativeU', 'Ext.NativeU#2'],
      ['cNativeChar', 'Service.Prefer#1~nint'],
      ['cAlias', 'AliasReceiver.Alias#1', 'Unrelated.cs'],
      ['cInherited', 'Derived.Nested#1', 'Unrelated.cs'],
      ['cUnrelated', 'Proof.Check#2', 'Unrelated.cs'],
    ],
  },
  {
    fixture: 'shadowed',
    calls: [['cNative', 'Service.Native#1']],
  },
  {
    fixture: 'no-conversion',
    calls: [['NoConversion', 'Extensions.Native#2']],
  },
  {
    fixture: 'ambiguous',
    calls: [['cNativeAmbiguous', undefined]],
  },
];

describe.each(nativeIntegerCases)(
  'C# native integers with $fixture names',
  ({ fixture, calls }) => {
    let edges: ReturnType<typeof getRelationships>;
    beforeAll(async () => {
      const result = await runPipelineFromRepo(
        path.resolve(FIXTURES, '../csharp-native-arguments', fixture),
        () => {},
      );
      edges = getRelationships(result, 'CALLS');
    });
    it.each(calls)('%s calls %s', (caller, target, file = 'Program.cs') => {
      const targets = edges
        .filter((edge) => edge.source === caller)
        .map((edge) => edge.rel.targetId);
      expect(targets).toEqual(target === undefined ? [] : ['Method:' + file + ':' + target]);
    });
  },
);
