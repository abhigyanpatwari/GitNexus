import { describe, expect, it } from 'vitest';
import { usePersistedMethodCalls } from '../../helpers/persisted-method-calls.js';
import { useFixture } from './helpers.js';

describe('constructors of a nested type split across partial declarations', () => {
  const calls = usePersistedMethodCalls({
    'Imports.cs': `using static Matrix.Shelf;
namespace Matrix;
public static class ImportedCalls {
 public static object CaseImportedAbstract() => new Split(1);
 public static object CaseImportedDerived() => new Child();
}`,
    'Parts.cs': `using System.Reflection;
namespace Matrix;
public static partial class Shelf {
 public abstract partial class Split {}
 public static object CaseAbstract() => new Split(1);
 public static object CaseDerived() { var c = new Child(); Witness.Last = typeof(Split).GetConstructors(BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public)[0].Attributes.ToString(); return c; }
}`,
    'Types.cs': `namespace Matrix;
public static class Witness { public static string Last; }
public static partial class Shelf {
 public partial class Split(int x) {}
 public sealed class Child() : Split(1) {}
}`,
  });

  it.each(['Parts.cs:Shelf.CaseDerived', 'Imports.cs:ImportedCalls.CaseImportedDerived'])(
    'binds %s to the concrete primary constructor',
    (caller) => {
      expect(calls.targetsOf(`Method:${caller}#0`)).toEqual(['Constructor:Types.cs:Child.Child#0']);
    },
  );

  it.each(['Parts.cs:Shelf.CaseAbstract', 'Imports.cs:ImportedCalls.CaseImportedAbstract'])(
    'refuses %s based on the abstract modifier from the other partial',
    (caller) => {
      const callerId = `Method:${caller}#0`;
      expect(calls.targetsOf(callerId)).toEqual([]);
      expect(calls.outcomes).toContainEqual(
        expect.objectContaining({ callerId, detail: 'abstract type' }),
      );
    },
  );
});

describe('primary constructor visibility across files', () => {
  const result = useFixture('partial-primary-constructor', {
    'Parts.cs': `namespace Matrix;
public static partial class Shelf {
 public abstract partial class Split {}
 public partial class Ordinary {}
}`,
    'Types.cs': `namespace Matrix;
public static partial class Shelf {
 public partial class Split(int x) {}
 public partial class Ordinary(int x) {}
 public sealed class Child() : Split(1) {}
 public static class Factory {
  public static object Create() => new Ordinary(0);
  public static object Invalid() => new Split(0);
 }
}`,
  });

  it('uses the abstract modifier for the graph and the enclosing type for lookup', () => {
    const { graph } = result();
    const split = 'Constructor:Types.cs:Split.Split#1';
    const ordinary = 'Constructor:Types.cs:Ordinary.Ordinary#1';
    expect(graph.getNode(split)?.properties.visibility).toBe('protected');
    expect(graph.getNode(ordinary)?.properties.visibility).toBe('public');
    const targets = (caller: string) =>
      Array.from(graph.iterRelationshipsByType('CALLS'))
        .filter((edge) => edge.sourceId === caller)
        .map((edge) => edge.targetId);
    expect(targets('Method:Types.cs:Factory.Create#0')).toEqual([ordinary]);
    expect(targets('Method:Types.cs:Factory.Invalid#0')).toEqual([]);
    expect(targets('Constructor:Types.cs:Child.Child#0')).toEqual([split]);
  });
});

describe('one primary constructor shared by two projects', () => {
  const project = `<Project Sdk="Microsoft.NET.Sdk">
    <PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup>
    <ItemGroup><Compile Include="../Shared/Types.cs" /></ItemGroup>
  </Project>`;
  const parts = (modifier: string) => `namespace Matrix;
public ${modifier}partial class Mixed {}
public abstract partial class Both {}
public partial class Ordinary {}`;
  const result = useFixture('shared-primary-constructor', {
    'Left/Left.csproj': project,
    'Right/Right.csproj': project,
    'Left/Parts.cs': parts('abstract '),
    'Right/Parts.cs': parts(''),
    'Shared/Types.cs': `namespace Matrix;
public partial class Mixed(int value) {}
public partial class Both(int value) {}
public partial class Ordinary(int value) {}`,
  });

  it.each([
    ['Mixed', undefined],
    ['Both', 'protected'],
    ['Ordinary', 'public'],
  ] as const)(
    'publishes only the visibility shared by both compilations for %s',
    (name, expected) => {
      const node = result().graph.getNode(`Constructor:Shared/Types.cs:${name}.${name}#1`);
      expect(node).toBeDefined();
      expect(node?.properties.visibility).toBe(expected);
    },
  );
});
