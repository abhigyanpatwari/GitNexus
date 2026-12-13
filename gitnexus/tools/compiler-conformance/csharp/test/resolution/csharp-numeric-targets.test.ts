import path from 'node:path';
import assert from 'node:assert/strict';
import {
  describe,
  expect,
  it,
  mock,
  FIXTURES,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';
import { csharpScopeResolver } from '../../../../../dist/core/ingestion/languages/csharp/scope-resolver.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { csharpConversionRank } from '../../../../../dist/core/ingestion/languages/csharp/extension-methods.js';

const describeCsharp = describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp));

it('erases nullable reference annotations and preserves lifted value conversions', () => {
  expect(csharpConversionRank('string?', 'object')).toBe(csharpConversionRank('string', 'object'));
  expect(csharpConversionRank('string?', 'object?')).toBe(14);
  expect(csharpConversionRank('string?', 'string')).toBe(0);
  expect(csharpConversionRank('object?', 'object')).toBe(0);
  expect(csharpConversionRank('string?', 'int')).toBe(Infinity);
  expect(csharpConversionRank('int?', 'int')).toBe(Infinity);
  expect(csharpConversionRank('int?', 'long?')).toBe(1);
});

describe('C# constant-expression conversions', () => {
  it.each([
    ['int', 'uint'],
    ['int', 'nuint'],
    ['int', 'ulong'],
    ['int', 'byte'],
    ['long', 'ulong'],
  ])('requires a value to prove %s to %s', (from, to) => {
    const unknown = { base: from, cv: 'unknown', indirection: 'value', pointerDepth: 0 } as const;
    const formal = to === 'nuint' ? { ...unknown, base: 'System.UIntPtr' } : undefined;
    expect(csharpConversionRank(from, to, undefined, formal)).toBeUndefined();
    expect(csharpConversionRank(from, to, unknown, formal)).toBeUndefined();
    expect(csharpConversionRank(from, to, { ...unknown, cv: 'none' }, formal)).toBe(Infinity);
    expect(csharpConversionRank(from, to, { ...unknown, cv: 'const' }, formal)).toBeUndefined();
    const one = { ...unknown, cv: 'const', integer: '1' } as const;
    expect(csharpConversionRank(from, to, one, formal)).toBeLessThan(Infinity);
  });
  it.each([
    ['nint', 'System.IntPtr', 'long'],
    ['nuint', 'System.UIntPtr', 'ulong'],
  ])('requires a builtin identity before widening %s', (name, base, target) => {
    const shape = { base, cv: 'none', indirection: 'value', pointerDepth: 0 } as const;
    expect(csharpConversionRank(name, target, shape)).toBe(1);
    expect(csharpConversionRank(name, target, { ...shape, base: name })).toBeUndefined();
    expect(csharpConversionRank(name, target)).toBeUndefined();
  });

  it('rejects negative constants for unsigned targets', () => {
    const literal = {
      base: 'int',
      cv: 'const',
      indirection: 'value',
      pointerDepth: 0,
      integer: '-1',
    } as const;
    expect(csharpConversionRank('int', 'uint', literal)).toBe(Infinity);
    expect(csharpConversionRank('long', 'ulong', { ...literal, base: 'long' })).toBe(Infinity);
    expect(csharpConversionRank('int', 'sbyte', literal)).toBeLessThan(Infinity);
  });
});

// Each chosen overload returns its declared type. Roslyn's executable probes
// use the same pairs, including mixed nullability and native integers.
const pairs = [
  ['Narrow', 'sbyte', 'int?', '1', 'sbyte'],
  ['Lifted', 'byte?', 'int?', '1', 'byte?'],
  ['Signed', 'int?', 'uint', '1', 'int?'],
  ['Wide', 'sbyte?', 'ulong', '1', 'sbyte?'],
  ['Narrowest', 'sbyte', 'ulong', '1', 'sbyte'],
  ['Widen', 'byte', 'short?', '1', 'byte'],
  ['ReverseLift', 'byte?', 'short', '1', 'short'],
  ['UnsignedLift', 'uint?', 'long', '1', 'long'],
  ['Native', 'uint', 'nint', '1', 'nint'],
  ['NativeLift', 'nint?', 'uint', '1', 'nint?'],
  ['LongLiteral', 'ulong', 'float', '1L', 'ulong'],
  ['SmallHex', 'byte', 'long', '0x7_F', 'byte'],
  ['OutOfRange', 'byte', 'long', '0x1_00', 'long'],
  ['Unordered', 'float', 'decimal', '1', undefined],
] as const;

const methods = pairs.flatMap(([name, x, y]) =>
  [x, y].flatMap((t) => [
    `public static string ${name}(${t} v) => "${t}";`,
    `public static string Ext${name}(this Calls c, ${t} v) => "${t}";`,
  ]),
);
const calls = pairs.flatMap(([name, , , arg]) => [
  `public string Call${name}() => Choices.${name}(${arg});`,
  `public static string CallExt${name}(Calls c) => c.Ext${name}(${arg});`,
]);

describeCsharp('C# numeric overload targets', () => {
  const result = useFixture('csharp-numeric-targets', {
    'Numeric.cs': `public static class Choices {\n${methods.join('\n')}\n}\npublic class Calls {\n${calls.join('\n')}\n}\n`,
    'Ties.cs': `class Ties {
    static string Triple(byte v) => "byte";
    static string Triple(sbyte? v) => "sbyte?";
    static string Triple(decimal v) => "decimal";
    static string Three() => Triple(1);
}`,
    'Variables.cs': `public static class Variables {
    public static string Pick(this Calls c, uint n) => "uint";
    public static string Pick(this Calls c, long n) => "long";
    public static string FromVariable(Calls c, int n) => c.Pick(n);
    public static string FromConstant(Calls c) { const int n = 1; return c.Pick(n); }
}`,
  });
  it.each(pairs)(
    '%s follows the compiler in ordinary and extension calls',
    (name, _x, _y, _arg, winner) => {
      const edges = getRelationships(result(), 'CALLS');
      for (const [member, suffix] of [
        [name, '#1~'],
        ['Ext' + name, '#2~Calls,'],
      ]) {
        const actual = edges
          .filter((e) => e.source === 'Call' + member && e.target === member)
          .map((e) => e.rel.targetId);
        expect(actual).toEqual(
          winner ? ['Method:Numeric.cs:Choices.' + member + suffix + winner] : [],
        );
      }
    },
  );
  it('requires one overload to beat every competitor', () => {
    const edges = getRelationships(result(), 'CALLS');
    expect(edges.filter((e) => e.source === 'Three' && e.target === 'Triple')).toEqual([]);
  });
  it('uses the constant classification of a typed integer argument', () => {
    const calls = getRelationships(result(), 'CALLS').filter((e) => e.target === 'Pick');
    const variable = calls.filter((e) => e.source === 'FromVariable');
    expect(variable.map((e) => e.rel.targetId)).toEqual([
      'Method:Variables.cs:Variables.Pick#2~Calls,long',
    ]);
    const constant = calls.filter((e) => e.source === 'FromConstant');
    expect(constant.map((e) => e.rel.targetId)).toEqual([
      'Method:Variables.cs:Variables.Pick#2~Calls,uint',
    ]);
  });
});

describeCsharp('C# contextual numeric names', () => {
  const result = useFixture('csharp-numeric-target-shadow', {
    'Shadow.cs': `public class nint {
    public static implicit operator nint(int value) => new nint();
}
public class Input {}
public static class Extensions {
    public static string Pick(this Input target, nint value) => "custom";
    public static string Pick(this Input target, uint value) => "uint";
    public static string Ambiguous(Input input) => input.Pick(1);
}
`,
  });
  it('keeps the ambiguous user-defined conversion when nint is a class', () => {
    const edges = getRelationships(result(), 'CALLS');
    expect(edges.filter((e) => e.source === 'Ambiguous' && e.target === 'Pick')).toEqual([]);
  });
});

describeCsharp('C# overloads with incomplete parameter evidence', () => {
  const cases = [
    ['Single', 'Pick', 'Program.Pick#1~'],
    ['Two', 'Pair', 'Program.Pair#2~string,'],
    ['Member', 'Choose', 'Receiver.Choose#1~'],
  ] as const;

  it.each(['complete', 'absent', 'truncated'] as const)(
    'checks %s parameter types',
    async (mode) => {
      const populate = csharpScopeResolver.populateWorkspaceReferences;
      assert.ok(populate);
      const hook = mock.method(csharpScopeResolver, 'populateWorkspaceReferences');
      try {
        if (mode !== 'complete') {
          hook.mock.mockImplementation((files, context) => {
            populate(files, context);
            for (const file of files) {
              const definitions = new Set([
                ...file.localDefs,
                ...file.scopes.flatMap((scope) => scope.ownedDefs),
              ]);
              for (const def of definitions) {
                const types = def.declaredParameterTypes ?? def.parameterTypes;
                if (
                  !types ||
                  types[0] === 'int' ||
                  types.at(-1) !== (mode === 'absent' ? 'short' : 'long')
                )
                  continue;
                const retained = mode === 'absent' ? undefined : types.slice(0, -1);
                Object.assign(def, {
                  parameterTypes: retained,
                  declaredParameterTypes: retained,
                  parameterTypeClasses: undefined,
                });
              }
            }
          });
        }
        const result = await runPipelineFromRepo(
          path.resolve(FIXTURES, '../csharp-overload-parameter-evidence'),
          () => {},
        );
        const edges = getRelationships(result, 'CALLS');
        for (const [caller, name, signature] of cases) {
          const targets = edges
            .filter((e) => e.source === caller && e.target === name)
            .map((e) => e.rel.targetId);
          const prefix = 'Method:Program.cs:' + signature;
          // Roslyn prints short, string-short and member-short for the complete program.
          expect(targets).toEqual(mode === 'complete' ? [prefix + 'short'] : []);
          if (mode !== 'complete') {
            const outcome = result.resolutionOutcomes?.find(
              (event) =>
                event.kind === 'suppressed' &&
                event.filePath === 'Program.cs' &&
                event.name === name,
            );
            expect(outcome).toMatchObject({
              reason: 'overload-unknown',
              candidateGraphIds: [prefix + 'short', prefix + 'long'],
            });
          }
        }
        expect(edges.filter((edge) => edge.source === 'Reject' && edge.target === 'Pair')).toEqual(
          [],
        );
        expect(result.resolutionOutcomes).toContainEqual(
          expect.objectContaining({
            kind: 'suppressed',
            filePath: 'Rejected.cs',
            name: 'Pair',
            reason: 'overload-inapplicable',
          }),
        );
      } finally {
        hook.mock.restore();
      }
    },
  );
});
