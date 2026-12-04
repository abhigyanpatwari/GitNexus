import { describe, expect, it } from 'vitest';
import { usePersistedMethodCalls } from '../../helpers/persisted-method-calls.js';

// Built with `dotnet build`, with each Exe printing the Origin of the type its call constructed.
// The plain directory has no project file: Lib.cs, Probe.cs and Program.cs compile and run
// together, while Invalid.cs is deliberately rejected by the compiler (CS0234) and is built
// separately with Lib.cs, so the complete directory is not one compilable program. Where project
// ownership cannot be read from the sources, the qualified constructor lookup must leave the call
// to the usual resolution instead of dropping its edge.
const origin = (namespace: string, name: string, file: string) =>
  `namespace ${namespace} { public class ${name} { public string Origin = "${file}"; public ${name}(int id) {} } }`;

// A directory without any project file is one loose compilation of its sources.
const plainSources = {
  'Plain/Lib.cs': `${origin('Lib', 'Widget', 'Plain/Lib.cs')}\n${origin('Other', 'Gadget', 'Plain/Lib.cs')}`,
  'Plain/Probe.cs': `public static class Probe { public static string Bound() => new Lib.Widget(1).Origin; }`,
  'Plain/Program.cs': `public static class Program { public static void Main() { System.Console.WriteLine(Probe.Bound()); } }`,
  'Plain/Invalid.cs': `public static class Refused { public static string Missing() => new Lib.Gadget(1).Origin; }`,
};

// The Compile glob is a manifest form the reader does not model, yet the project builds and the
// call binds to the type declared under Src.
const opaqueSources = {
  'Opaque/Opaque.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net11.0</TargetFramework>
    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>
  </PropertyGroup>
  <ItemGroup><Compile Include="Src/**/*.cs" /></ItemGroup>
</Project>`,
  'Opaque/Src/Widget.cs': origin('Parts', 'Widget', 'Opaque/Src/Widget.cs'),
  'Opaque/Src/Probe.cs': `public static class Probe { public static string Bound() => new Parts.Widget(1).Origin; }`,
  'Opaque/Src/Program.cs': `public static class Program { public static void Main() { System.Console.WriteLine(Probe.Bound()); } }`,
};

// Project P compiles only sources outside its directory, through a wildcard include, so no file
// below P is its own. R references P and constructs the type declared under Shared.
const wildSources = {
  'Wild/P/P.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net11.0</TargetFramework>
    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>
  </PropertyGroup>
  <ItemGroup><Compile Include="../Shared/**/*.cs" /></ItemGroup>
</Project>`,
  'Wild/Shared/Widget.cs': origin('Lib', 'Widget', 'Wild/Shared/Widget.cs'),
  'Wild/R/R.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net11.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup><ProjectReference Include="../P/P.csproj" /></ItemGroup>
</Project>`,
  'Wild/R/Probe.cs': `public static class Probe { public static string Bound() => new Lib.Widget(1).Origin; }`,
  'Wild/R/Program.cs': `public static class Program { public static void Main() { System.Console.WriteLine(Probe.Bound()); } }`,
};

describe('C# qualified constructors keep their edge when project ownership is unknown', () => {
  const plain = usePersistedMethodCalls(plainSources);
  const opaque = usePersistedMethodCalls(opaqueSources);
  const wild = usePersistedMethodCalls(wildSources);

  it('binds in a directory without project files and still refuses the wrong namespace', () => {
    const widget = 'Constructor:Plain/Lib.cs:Widget.Widget#1';
    const gadget = 'Constructor:Plain/Lib.cs:Gadget.Gadget#1';
    expect(plain.declarations.has(widget) && plain.declarations.has(gadget)).toBe(true);
    expect(plain.targetsOf('Method:Plain/Probe.cs:Probe.Bound#0')).toEqual([widget]);
    expect(plain.targetsOf('Method:Plain/Invalid.cs:Refused.Missing#0')).toEqual([]);
  });

  it('binds through a Compile glob the manifest reader leaves unknown', () => {
    const widget = 'Constructor:Opaque/Src/Widget.cs:Widget.Widget#1';
    expect(opaque.declarations.has(widget)).toBe(true);
    expect(opaque.targetsOf('Method:Opaque/Src/Probe.cs:Probe.Bound#0')).toEqual([widget]);
  });

  it('binds a type compiled only through a wildcard include from outside the project', () => {
    const widget = 'Constructor:Wild/Shared/Widget.cs:Widget.Widget#1';
    expect(wild.declarations.has(widget)).toBe(true);
    expect(wild.targetsOf('Method:Wild/R/Probe.cs:Probe.Bound#0')).toEqual([widget]);
  });
});
