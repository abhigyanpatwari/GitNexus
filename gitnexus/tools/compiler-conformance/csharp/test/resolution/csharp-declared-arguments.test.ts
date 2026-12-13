import path from 'node:path';
import {
  beforeAll,
  describe,
  expect,
  it,
  FIXTURES,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';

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

describe('closed generic arguments with an object fallback', () => {
  const result = useFixture('csharp-closed-generic-arguments', {
    'Value.cs': `public class Box<T> {}
namespace Ns { public class Wrap<T> {} }
class Test {
  public static string Pick(Box<int> arg) => "int";
  public static string Pick(Box<string> arg) => "string";
  public static string Pick(Ns.Wrap<string> arg) => "wrap";
  public static string Pick(object arg) => "object";
  public static string Param(Box<int> val) => Pick(val);
  public static string Local() { Box<string> val = new(); return Pick(val); }
  public static string Qual(Ns.Wrap<string> val) => Pick(val);
}`,
  });
  it('preserves the complete types of generic parameters and locals', () => {
    const picks = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'Pick');
    expect(picks.map((edge) => [edge.source, edge.rel.targetId])).toEqual([
      ['Param', 'Method:Value.cs:Test.Pick#1~Box<int>'],
      ['Local', 'Method:Value.cs:Test.Pick#1~Box<string>'],
      ['Qual', 'Method:Value.cs:Test.Pick#1~Ns.Wrap<string>'],
    ]);
  });
});

describe('C# declaration scopes in nested calls', () => {
  const result = useFixture('csharp-null-argument-scopes', {
    'Api.cs': `namespace Api {
      public record struct Key;
      public record Item;
      public class Factory {
        public int Read(Key key) => 1;
        public int Load(Item item) => 2;
      }
    }`,
    'Client.cs': `namespace Client {
      public class Key {}
      public struct Item {}
      public class Caller {
        public void Pick(int n) {}
        public void Pick(string s) {}
        public void Value(Api.Factory f) => Pick(f.Read(null));
        public void Reference(Api.Factory f) => Pick(f.Load(null));
      }
    }`,
  });
  it('uses record kind in the member declaration, even across files', () => {
    const picks = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'Pick');
    expect(picks.map((edge) => [edge.source, edge.rel.targetId])).toEqual([
      ['Reference', 'Method:Client.cs:Caller.Pick#1~int'],
    ]);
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
  // The pattern variable hides the string member in the successful branch.
  ['cShadow', 'Pick', 'S.Pick#1~Foo'],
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

const ARGUMENT_CASES = `using System;
using System.Collections.Generic;
public class Separate { public struct nint {} }
public class Derived : object {
    public string Prefer(nint value) => "native";
    public string Prefer(object value) => "object";
}
public class Qualified : System.Object {
    public string Prefer(nint value) => "native";
    public string Prefer(object value) => "object";
}
public class Receiver {
    public string Native(nint value) => "native";
    public string Large(ulong value) => "ulong";
    public string NativeU(nuint value) => "unsigned";
    public string Widen(nint? value) => "lifted";
    public string Refuse(ref int value) => "field";
}
public static class Extensions {
    public static string Native(this Receiver r, object value) => "extension";
    public static string Longer(this Receiver r, long? value) => "extension";
    public static string Large(this Receiver r, object value) => "extension";
    public static string NativeU(this Receiver r, object value) => "extension";
    public static string Widen(this Receiver r, object value) => "extension";
    public static string Refuse(this Receiver r, ref string value) => "string";
}
public class Numbers {
    public const int Base = 1;
    public const int Alias = Base;
    public const long Wide = Base;
}
public class Program {
    public static string Choose(List < int > values) => "list";
    public static string Choose(List<string> values) => "strings";
    public static string Choose(object value) => "object";
    public static string Pick(int n) => "int";
    public static string Pick(long n) => "long";
    public static string Pick(string n) => "string";
    public static string Narrow(byte value) => "byte";
    public static string Narrow(object value) => "object";
    public static string Spaced(List<int> values) => Choose(values);
    public static string SpacedArgument(List < string > values) => Choose(values);
    public static string Other(List <double> values) => Choose(values);
    public static string Alias() => Pick(Numbers.Alias);
    public static string WideAlias() => Pick(Numbers.Wide);
    public static string UnknownNarrowing() => Narrow(Numbers.Alias);
    public static string Signed(Receiver r, nint value) => r.Native(value);
    public static string Unsigned(Receiver r, nuint value) => r.NativeU(value);
    public static string Lifted(Receiver r, nint value) => r.Widen(value);
    public static string AlreadyLifted(Receiver r, nint? value) => r.Widen(value);
    public static string Wider(Receiver r, nint? value) => r.Longer(value);
    public static string Generic<nint>(Receiver r, nint? value) where nint : struct => r.Longer(value);
    public static string UserType(Receiver r, Separate.nint? value) => r.Longer(value);
    public static string Shadow<nint>(Receiver r, nint value) => r.Native(value);
    public static string Mismatch(Receiver r, nuint value) => r.Native(value);
    public static string NativeLocal(Receiver r) { nint n = 1; return r.Native(n); }
    public static string Big(Receiver r) => r.Large((ulong)2147483648);
    public static string BaseKeyword(Derived r) => r.Prefer('a');
    public static string BaseQualified(Qualified r) => r.Prefer('a');
    public static string Max(Receiver r) => r.Large((ulong)0xffff_ffff_ffff_ffffUL);
    private static int field;
    public static string Lambda(Receiver r) {
        Func<object, bool> check = o => o is string field;
        return r.Refuse(ref field);
    }
    public static string LocalFunction(Receiver r) {
        bool Read() => int.TryParse("2", out var field);
        return r.Refuse(ref field);
    }
    public static string LocalShadow(Receiver r) {
        string field = "other";
        return r.Refuse(ref field);
    }
}`;

describe('C# argument evidence in overload and extension lookup', () => {
  const result = useFixture('csharp-argument-evidence', { 'Input.cs': ARGUMENT_CASES });
  it.each([
    ['Spaced', 'Choose', 'Program.Choose#1~List < int >'],
    ['SpacedArgument', 'Choose', 'Program.Choose#1~List<string>'],
    ['Other', 'Choose', 'Program.Choose#1~object'],
    ['Alias', 'Pick', 'Program.Pick#1~int'],
    ['WideAlias', 'Pick', 'Program.Pick#1~long'],
    ['Signed', 'Native', 'Receiver.Native#1'],
    ['BaseKeyword', 'Prefer', 'Derived.Prefer#1~nint'],
    ['BaseQualified', 'Prefer', 'Qualified.Prefer#1~nint'],
    ['Big', 'Large', 'Receiver.Large#1'],
    ['Max', 'Large', 'Receiver.Large#1'],
    ['Unsigned', 'NativeU', 'Receiver.NativeU#1'],
    ['Lifted', 'Widen', 'Receiver.Widen#1'],
    ['AlreadyLifted', 'Widen', 'Receiver.Widen#1'],
    ['Wider', 'Longer', 'Extensions.Longer#2'],
    ['Mismatch', 'Native', 'Extensions.Native#2'],
    ['NativeLocal', 'Native', 'Receiver.Native#1'],
    ['Lambda', 'Refuse', 'Receiver.Refuse#1'],
    ['LocalFunction', 'Refuse', 'Receiver.Refuse#1'],
    ['LocalShadow', 'Refuse', 'Extensions.Refuse#2'],
  ])('binds %s to %s', (caller, method, target) => {
    const calls = getRelationships(result(), 'CALLS');
    const matches = calls.filter((edge) => edge.source === caller && edge.target === method);
    expect(matches.map((edge) => edge.rel.targetId)).toEqual(['Method:Input.cs:' + target]);
  });

  it('does not mistake a method type parameter for a native integer', () => {
    const calls = getRelationships(result(), 'CALLS');
    const matches = calls.filter((edge) => edge.source === 'Shadow' && edge.target === 'Native');
    expect(matches.map((edge) => edge.rel.targetId)).not.toContain(
      'Method:Input.cs:Receiver.Native#1',
    );
  });

  it.each(['Generic', 'UserType'])('withholds a lifted conversion for %s', (caller) => {
    const calls = getRelationships(result(), 'CALLS');
    expect(calls.filter((edge) => edge.source === caller && edge.target === 'Longer')).toEqual([]);
  });

  it('does not infer that an unfolded constant must box', () => {
    const calls = getRelationships(result(), 'CALLS');
    const matches = calls.filter(
      (edge) => edge.source === 'UnknownNarrowing' && edge.target === 'Narrow',
    );
    expect(matches.map((edge) => edge.rel.targetId)).not.toContain(
      'Method:Input.cs:Program.Narrow#1~object',
    );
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

const aliasedTargets = useFixture('csharp-member-aliased-overload', {
  'Caller.cs': `namespace M {
    public class Target {}
    public class Info { public Target Value => new Target(); }
    public class Client {
        public void Run(Info i, Receiver r) => r.Take(i.Value);
    }
}`,
  'Overloads.cs': `using Target = System.String;
public class Receiver {
    public void Take(Target t) {}
    public void Take(object t) {}
}`,
});

it('keeps an overload-local alias distinct from a member result of the same name', () => {
  // Roslyn binds object. If the alias cannot be expanded, decline the
  // call instead of choosing the unrelated System.String overload.
  const calls = getRelationships(aliasedTargets(), 'CALLS').filter(
    (edge) => edge.source === 'Run' && edge.target === 'Take',
  );
  expect(calls).toEqual([]);
});

const assemblyCases = useFixture('csharp-member-cross-assembly', {
  'Lib/Lib.csproj':
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>',
  'App/App.csproj':
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup></Project>',
  'Lib/Base.cs': `namespace Lib {
    public class Base {
        protected internal int Shared() => 1;
        internal int Key => 2;
    }
}`,
  'App/Calls.cs': `using Lib;
public class Derived : Base {
    public void Pick(int value) {}
    public void Pick(string value) {}
    public void ThroughDerived(Derived d) => Pick(d.Shared());
    public void ThroughBase(Base b) => Pick(b.Shared()); // CS1540
    public void AssemblyOnly(Derived d) => Pick(d.Key); // CS1061
}`,
});

it('requires a valid protected receiver for protected internal across assemblies', () => {
  const calls = getRelationships(assemblyCases(), 'CALLS').filter((edge) => edge.target === 'Pick');
  expect(calls.map((edge) => edge.source)).toEqual(['ThroughDerived']);
});
