import { describe, expect, it } from 'vitest';
import { csharpProvider } from '../../../../src/core/ingestion/languages/csharp.js';
import { integralCast } from '../../../../src/core/ingestion/languages/csharp/constructor-arguments.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';

const source = `using System;
using System.Linq;
using static Lib.Types;
namespace Lib {
    public class Types {
        public static string Caption => "ok";
        public static int Calculate() => 5;
        public const int Limit = 0xff;
        public const float Zero = 0.0e2f;
        public const nuint NativeZero = 0;
        public const decimal Fraction = 0.125M;
        public enum Shade { Gray }
        public class Pick {
            public Pick(int value) {}
            public Pick(string text) {}
            public Pick(Shade color) {}
        }
        public class Packet(int? first, params int[] tail) {
            public Packet(string text) : this(first: null) {}
        }
        public class Move { public Move(ref int value) {} }
        public class Any { public Any(object value) {} }
        public readonly struct Weight {
            public static implicit operator long(Weight value) => 0L;
            public static explicit operator Weight(int value) => new Weight();
        }
    }
    public static class Names { public static int @nameof(string arg) => 0; }
}
namespace Client {
    public class Cases {
        private string field = "s";
        private int Number => 9;
        public Func<Func<Pick>> Captured(int n) => () => () => new Pick(n);
        public Func<Pick> CapturedLocal(int n) { Func<Pick> Get() => () => new Pick(n); return Get(); }
        public Pick Recursive(object v) => v is string { Length: > 0 } s ? new Pick(s) : null;
        public Any ListCapture(int[] v) => v is [_, ..] field ? new Any(field) : null;
        public Pick NonNull(int? v) => v is { } n ? new Pick(n) : null;
        public Any NullableCapture(int? v) => v is var n ? new Any(n) : null;
        public Pick Nested(string v) => v is { Length: var field } ? new Pick(field) : null;
        public Pick Switched(int v) => v switch { var x => new Pick(x) };
        public Pick Section(string v) { switch (v) { case var x: return new Pick(x); } }
        public Pick Scoped(object v) { while (v is int field) { v = null; } return new Pick(field); }
        public Pick LiteralPattern() => 1 is var i ? new Pick(i) : null;
        public Func<object, Pick> InLambda() => v => v is int field ? new Pick(field) : null;
        public Move ByRef(object v) => v is int n ? new Move(ref n) : null;
        public Func<int, Pick> TypedShadow() => (int field) => new Pick(field);
        public Func<int, Pick> ImplicitShadow() => field => new Pick(field);
        public Pick SiblingLocal() { { string n = field; _ = n; } { int n = 9; return new Pick(n); } }
        public Pick Property() => new Pick(Number);
        public Pick Field() => new Pick(this.field);
        public Pick Constant() { const int n = -7; return new Pick(n); }
        public Pick NonConstant() { var n = -7; return new Pick(n); }
        public Pick SignedCast() => new Pick((sbyte)-1);
        public Pick UnsignedCast() => new Pick((ushort)2);
        public Any NativeSigned() => new Any((nint)3);
        public Any NativeUnsigned() => new Any((nuint)3);
        public Any WideSigned() => new Any(unchecked((nint)4294967296L));
        public Any WideUnsigned() => new Any(unchecked((nuint)4294967296UL));
        public Any WideThenLong() => new Any((long)unchecked((nint)4294967296L));
        public Any BoxedText() => new Any((object)"text");
        public Any FloatZero() => new Any(0e3F);
        public Any DecimalZero() => new Any((decimal)0U);
        public Any RealVariable(decimal d) => new Any((int)d);
        public Any Truncated() => new Any((long)(-2.75f));
        public Any FractionToZero() => new Any((int)0.9m);
        public Any DecimalBoundary() => new Any((int)2147483647.99999999999999m);
        public Any FloatBoundary() => new Any((int)2147483647f);
        public Any OutsideByte() => new Any((byte)256.9d);
        public Any RealNative() => new Any((nint)3.5d);
        public Any DoubleZero() => new Any(-0.0D);
        public Any Nonzero() => new Any(-0.125M);
        public Any BuiltinNameof() => new Any(nameof(field));
        public Move Passing(int n) => new Move(value: ref n);
        public Packet Named() => new Packet(tail: new int[2], first: null);
        public Pick SourceResult() => new Pick(Read());
        public Pick UnknownResult() => new Pick(System.Math.Abs(-1));
        public Pick ImportedValue() => new Pick(Caption);
        public Pick ImportedCall() => new Pick(Calculate());
        public Pick ImportedEnum() => new Pick(Shade.Gray);
        private int Read() => 3;
    }
}
namespace ShadowClient {
    using static Lib.Names;
    public class Shadows {
        private string field = "s";
        public Pick Deconstruction() { var (field, other) = (1, 2); return new Pick(field); }
        public Pick Query() => (from field in new[] { 1 } select new Pick(field)).Single();
        public Pick ContextualNameof() => new Pick(nameof(field));
    }
}`;

function parse(input: string) {
  const file = extractParsedFile(csharpProvider, input, 'Cases.cs');
  if (!file) throw new Error('Failed to parse C# constructor evidence fixture');
  return file;
}

const parsed = parse(source);

function construction(method: string) {
  const line = source.split('\n').findIndex((text) => text.includes(` ${method}(`)) + 1;
  const site = parsed.referenceSites.find(
    (ref) => ref.callForm === 'constructor' && ref.atRange.startLine === line,
  );
  if (!site) throw new Error(`Missing constructor call in ${method}`);
  return site;
}

describe('C# constructor call argument evidence', () => {
  it.each([
    ['Captured', 'int'],
    ['CapturedLocal', 'int'],
    ['Recursive', 'string'],
    ['ListCapture', 'int[]'],
    ['NonNull', 'int'],
    ['NullableCapture', 'int?'],
    ['Nested', ''],
    ['Switched', 'int'],
    ['Section', 'string'],
    ['Scoped', 'string'],
    ['InLambda', 'int'],
    ['ByRef', 'int'],
    ['TypedShadow', 'int'],
    // The delegate supplies this untyped lambda parameter. It shadows the field.
    ['ImplicitShadow', ''],
    ['SiblingLocal', 'int'],
    ['Property', 'int'],
    ['Field', 'string'],
    ['SourceResult', 'int'],
    ['UnknownResult', ''],
    ['Deconstruction', 'int'],
    ['Query', ''],
  ])('looks up the argument at its use in %s', (method, type) => {
    expect(construction(method).argumentTypes).toEqual([type]);
  });

  it('reserves workspace lookup for source names without a nearer lexical declaration', () => {
    expect(construction('ImportedValue').argumentDetails?.[0]?.lookup).toEqual({
      name: 'Caption',
      kind: 'value',
    });
    expect(construction('ImportedCall').argumentDetails?.[0]?.lookup).toEqual({
      name: 'Calculate',
      kind: 'call',
    });
    expect(construction('ImportedEnum').argumentDetails?.[0]?.lookup).toEqual({
      name: 'Gray',
      kind: 'value',
      qualifier: 'Shade',
    });
    expect(construction('ImplicitShadow').argumentDetails?.[0]?.lookup).toBeUndefined();
    expect(construction('Deconstruction').argumentDetails?.[0]?.lookup).toBeUndefined();
    expect(construction('Query').argumentDetails?.[0]?.lookup).toEqual({
      kind: 'sequence',
      name: 'Select',
      inputType: 'int[]',
    });
    expect(construction('UnknownResult').argumentDetails?.[0]?.lookup).toBeUndefined();
    const definition = (name: string) => parsed.localDefs.find((d) => d.qualifiedName === name);
    expect(definition('Caption')).toMatchObject({
      declaredType: 'string',
      valueNamespaceRestrictions: ['public', 'static'],
    });
    expect(definition('Calculate')).toMatchObject({
      returnType: 'int',
      valueNamespaceRestrictions: ['public', 'static'],
    });
    expect(definition('Limit')).toMatchObject({
      declaredType: 'int',
      constantValue: '255',
      valueNamespaceRestrictions: expect.arrayContaining(['public', 'static', 'const']),
    });
    expect(definition('Shade')?.enumMembers).toEqual(['Gray']);
    expect(definition('Zero')?.constantValue).toBe('0');
    expect(definition('NativeZero')?.constantValue).toBe('0');
    expect(definition('Fraction')?.constantValue).toBeUndefined();
  });

  it('reserves the contextual nameof operator for names without an ordinary binding', () => {
    for (const method of ['BuiltinNameof', 'ContextualNameof']) {
      expect(construction(method)).toMatchObject({
        argumentTypes: [''],
        argumentDetails: [{ lookup: { name: 'nameof', kind: 'call', fallbackType: 'string' } }],
      });
    }
  });

  it('does not transfer a literal constant to a mutable pattern variable', () => {
    expect(construction('LiteralPattern').argumentTypes).toEqual(['int']);
    expect(construction('LiteralPattern').argumentDetails?.[0]?.constantValue).toBeUndefined();
  });

  it('distinguishes a constant initializer from a variable with the same initial value', () => {
    expect(construction('Constant')).toMatchObject({
      argumentTypes: ['int'],
      argumentDetails: [{ constantValue: '-7' }],
    });
    const variable = construction('NonConstant');
    expect(variable.argumentTypes).toEqual(['int']);
    expect(variable.argumentDetails?.[0]?.constantValue).toBeUndefined();
  });

  it('records the converted type and value of an in-range integral cast', () => {
    expect(construction('SignedCast')).toMatchObject({
      argumentTypes: ['sbyte'],
      argumentDetails: [{ constantValue: '-1' }],
    });
    expect(construction('UnsignedCast')).toMatchObject({
      argumentTypes: ['ushort'],
      argumentDetails: [{ constantValue: '2' }],
    });
    const invalid = parse(source.replace('(ushort)2', '(byte)256'));
    const site = construction('UnsignedCast');
    expect(
      invalid.referenceSites.find(
        (candidate) =>
          candidate.callForm === 'constructor' &&
          candidate.atRange.startLine === site.atRange.startLine,
      )?.argumentTypes,
    ).toEqual(['']);
  });

  it.each([
    ['NativeSigned', 'nint', '3'],
    ['NativeUnsigned', 'nuint', '3'],
    ['BoxedText', 'object', undefined],
    ['FloatZero', 'float', '0'],
    ['DecimalZero', 'decimal', '0'],
    ['RealVariable', 'int', undefined],
    ['Truncated', 'long', '-2'],
    ['FractionToZero', 'int', '0'],
    ['DecimalBoundary', 'int', '2147483647'],
    ['FloatBoundary', '', undefined],
    ['OutsideByte', '', undefined],
    ['RealNative', 'nint', '3'],
    ['DoubleZero', 'double', '0'],
    ['Nonzero', 'decimal', undefined],
  ] as const)('retains the declared numeric or reference type in %s', (method, type, value) => {
    const site = construction(method);
    expect(site.argumentTypes).toEqual([type]);
    expect(site.argumentDetails?.[0]?.constantValue).toBe(value);
  });

  it.each(['nint', 'nuint'])('keeps the type but no platform-dependent value for %s', (type) => {
    const input = { type: 'long', constantValue: '4294967296' };
    expect(integralCast(type, input, true)).toEqual({ type });
    expect(integralCast('int', input, true)).toEqual({ type: 'int', constantValue: '0' });
  });

  it.each([
    ['WideSigned', 'nint', 'nint'],
    ['WideUnsigned', 'nuint', 'nuint'],
    ['WideThenLong', 'long', 'nint'],
  ])('keeps the cast type without assuming a native width in %s', (caller, type, builtin) => {
    const site = construction(caller);
    expect(site.argumentTypes).toEqual([type]);
    expect(site.argumentDetails?.[0]?.requiredBuiltin).toBe(builtin);
    expect(site.argumentDetails?.[0]?.constantValue).toBeUndefined();
  });

  it('carries the contextual type required by a numeric cast', () => {
    expect(construction('NativeSigned').argumentDetails?.[0]?.requiredBuiltin).toBe('nint');
    expect(construction('NativeUnsigned').argumentDetails?.[0]?.requiredBuiltin).toBe('nuint');
    expect(construction('RealNative').argumentDetails?.[0]?.requiredBuiltin).toBe('nint');
  });

  it('records the declared source, target and kind of user-defined conversions', () => {
    const conversions = parsed.localDefs.filter((d) =>
      d.valueNamespaceRestrictions?.some(
        (mode) => mode === 'implicit conversion' || mode === 'explicit conversion',
      ),
    );
    expect(conversions.map((d) => [d.declaredParameterTypes, d.returnType])).toEqual([
      [['Weight'], 'long'],
      [['int'], 'Weight'],
    ]);
  });

  it('keeps labels and passing modes aligned with the actual expressions', () => {
    expect(construction('Passing')).toMatchObject({
      argumentTypes: ['int'],
      argumentDetails: [{ name: 'value', mode: 'ref' }],
    });
    expect(construction('Named')).toMatchObject({
      argumentTypes: ['int[]', 'null'],
      argumentDetails: [{ name: 'tail' }, { name: 'first' }],
    });
  });

  it('preserves the passing mode and full nominal spelling for readonly references', () => {
    const source = extractParsedFile(
      csharpProvider,
      `class Host {
        int Take(ref readonly N.Widget<int> x, in N.Widget<int> y) => 1;
        int Take(ref readonly M.Widget<int> x, ref N.Widget<int> y) => 2;
      }`,
      'Readonly.cs',
    );
    expect(
      source?.localDefs
        .filter((def) => def.qualifiedName === 'Take')
        .map((def) => def.declaredParameterTypes),
    ).toEqual([
      ['ref readonly N.Widget<int>', 'in N.Widget<int>'],
      ['ref readonly M.Widget<int>', 'ref N.Widget<int>'],
    ]);
  });

  it('keeps names in declaration order for a locally declared callable', () => {
    const local = extractParsedFile(
      csharpProvider,
      'class Host { void Run() { int Pick(int first, int second) => first; Pick(second: 2, first: 1); } }',
      'Local.cs',
    );
    expect(
      local?.localDefs.find((def) => def.type === 'Function' && def.qualifiedName === 'Pick')
        ?.parameterNames,
    ).toEqual(['first', 'second']);
  });

  it('retains the variadic primary signature alongside the explicit overload', () => {
    const ctors = parsed.localDefs.filter(
      (def) => def.type === 'Constructor' && def.qualifiedName === 'Packet',
    );
    expect(ctors).toHaveLength(2);
    expect(ctors).toContainEqual(
      expect.objectContaining({
        parameterNames: ['first', 'tail'],
        declaredParameterTypes: ['int?', 'int[]'],
        requiredParameterCount: 1,
        parameterTypes: expect.arrayContaining(['params']),
      }),
    );
  });
});
