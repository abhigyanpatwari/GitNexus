import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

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

const exe = (items = '') => `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net11.0</TargetFramework>
  </PropertyGroup>
${items}
</Project>`;
const probe = `public static class Probe { public static string Bound() => new Lib.Widget(1).Origin; }`;
const program = `public static class Program { public static void Main() { System.Console.WriteLine(Probe.Bound()); } }`;
const shared = `<Project><ItemGroup><Compile Include="$(MSBuildThisFileDirectory)Shared/Widget.cs" /></ItemGroup></Project>`;

// Imported props add Compile items the project file does not show. App builds and prints the
// Origin of Shared/Widget.cs for both the implicit Directory.Build.props and an explicit Import.
const propsSources = {
  'Directory.Build.props': shared,
  'Shared/Widget.cs': origin('Lib', 'Widget', 'Shared/Widget.cs'),
  'App/App.csproj': exe(),
  'App/Probe.cs': probe,
  'App/Program.cs': program,
};
const importSources = {
  'shared.props': shared,
  'Shared/Widget.cs': origin('Lib', 'Widget', 'Shared/Widget.cs'),
  'App/App.csproj': exe('<Import Project="../shared.props" />'),
  'App/Probe.cs': probe,
  'App/Program.cs': program,
};

// A project reference the manifest alone does not settle. Transitive flow is switched off only in
// Release, so the default build binds the type in Leaf (Release is CS0246); and a
// Directory.Build.targets adds the reference to Lib. Both App projects build and print the Origin.
const library = (items = '') => `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup>
${items}
</Project>`;
const conditionalSources = {
  'Leaf/Leaf.csproj': library(),
  'Leaf/Widget.cs': origin('Lib', 'Widget', 'Leaf/Widget.cs'),
  'Bridge/Bridge.csproj': library(
    '<ItemGroup><ProjectReference Include="../Leaf/Leaf.csproj" /></ItemGroup>',
  ),
  'Bridge/Bridge.cs': 'public class Bridge {}',
  'App/App.csproj': exe(`  <PropertyGroup Condition="'$(Configuration)' == 'Release'">
    <DisableTransitiveProjectReferences>true</DisableTransitiveProjectReferences>
  </PropertyGroup>
  <ItemGroup><ProjectReference Include="../Bridge/Bridge.csproj" /></ItemGroup>`),
  'App/Probe.cs': probe,
  'App/Program.cs': program,
};
const targetsSources = {
  'Directory.Build.targets': `<Project>
  <ItemGroup Condition="'$(MSBuildProjectName)' == 'App'">
    <ProjectReference Include="$(MSBuildThisFileDirectory)Lib/Lib.csproj" />
  </ItemGroup>
</Project>`,
  'Lib/Lib.csproj': library(),
  'Lib/Widget.cs': origin('Lib', 'Widget', 'Lib/Widget.cs'),
  'App/App.csproj': exe(),
  'App/Probe.cs': probe,
  'App/Program.cs': program,
};

// Props that turn the default items off leave Skipped.cs out of the compilation, so Rejected is
// refused by the compiler (CS0234). Main and this head record the same edges for both calls.
const rejectedSources = {
  'Directory.Build.props': `<Project>
  <PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>
  <ItemGroup><Compile Include="$(MSBuildProjectDirectory)/Own.cs;$(MSBuildProjectDirectory)/Program.cs" /></ItemGroup>
</Project>`,
  'App/App.csproj': exe(),
  'App/Own.cs': `${origin('Lib', 'Real', 'App/Own.cs')}
public static class Probe {
  public static string Bound() => new Lib.Real(1).Origin;
  public static string Rejected() => new Lib.Ghost(1).Origin;
}`,
  'App/Skipped.cs': origin('Lib', 'Ghost', 'App/Skipped.cs'),
  'App/Program.cs': program,
};

// Props switch the default items off, so App does not compile its own Skipped.cs and the call
// binds the type in the referenced Lib: the program prints Lib/Widget.cs. Main records no target
// for the two same-named types, and this head must not pick the file the compiler leaves out.
const excludedSources = {
  'App/Directory.Build.props': `<Project>
  <PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>
  <ItemGroup><Compile Include="$(MSBuildProjectDirectory)/Probe.cs;$(MSBuildProjectDirectory)/Program.cs" /></ItemGroup>
</Project>`,
  'App/App.csproj': exe('<ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup>'),
  'App/Skipped.cs': origin('Lib', 'Widget', 'App/Skipped.cs'),
  'App/Probe.cs': probe,
  'App/Program.cs': program,
  'Lib/Lib.csproj': library(),
  'Lib/Widget.cs': origin('Lib', 'Widget', 'Lib/Widget.cs'),
};

// The project file lists its own sources, and imported props add Shared/Widget.cs from outside the
// project. That file and the referenced Lib both declare Lib.Widget; the compiled source wins over
// the reference (CS0436 warning) and the program prints Shared/Widget.cs. Main records no target
// for the two same-named types, and this head must not pick the referenced one.
const shadowedSources = {
  'P/Directory.Build.props': `<Project>
  <ItemGroup><Compile Include="$(MSBuildThisFileDirectory)../Shared/Widget.cs" /></ItemGroup>
</Project>`,
  'P/P.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net11.0</TargetFramework>
    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>
  </PropertyGroup>
  <ItemGroup><Compile Include="Probe.cs;Program.cs" /></ItemGroup>
  <ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup>
</Project>`,
  'P/Probe.cs': probe,
  'P/Program.cs': program,
  'Shared/Widget.cs': origin('Lib', 'Widget', 'Shared/Widget.cs'),
  'Lib/Lib.csproj': library(),
  'Lib/Widget.cs': origin('Lib', 'Widget', 'Lib/Widget.cs'),
};

// The scan stops at 24 directories deep, so the referenced Lib.csproj below is never found.
const depth = Array.from({ length: 26 }, (_, index) => `d${index + 1}`).join('/');
const deepSources = {
  [`${depth}/Lib/Lib.csproj`]: `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup>
</Project>`,
  [`${depth}/Lib/Widget.cs`]: origin('Lib', 'Widget', `${depth}/Lib/Widget.cs`),
  'App/App.csproj': exe(
    `<ItemGroup><ProjectReference Include="../${depth}/Lib/Lib.csproj" /></ItemGroup>`,
  ),
  'App/Probe.cs': probe,
  'App/Program.cs': program,
};

describe('C# qualified constructors keep their edge when project ownership is unknown', () => {
  const plain = usePersistedMethodCalls(plainSources);
  const opaque = usePersistedMethodCalls(opaqueSources);
  const wild = usePersistedMethodCalls(wildSources);
  const props = usePersistedMethodCalls(propsSources);
  const imported = usePersistedMethodCalls(importSources);
  const conditional = usePersistedMethodCalls(conditionalSources);
  const viaTargets = usePersistedMethodCalls(targetsSources);
  const rejected = usePersistedMethodCalls(rejectedSources);
  const excluded = usePersistedMethodCalls(excludedSources);
  const shadowed = usePersistedMethodCalls(shadowedSources);
  const deep = usePersistedMethodCalls(deepSources);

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

  it.each([
    ['an implicit Directory.Build.props', () => props, 'Shared/Widget.cs'],
    ['an explicit Import', () => imported, 'Shared/Widget.cs'],
    ['a transitive reference that one configuration disables', () => conditional, 'Leaf/Widget.cs'],
    ['a project reference from Directory.Build.targets', () => viaTargets, 'Lib/Widget.cs'],
  ])('binds a type the project sees only through %s', (_form, fixture, file) => {
    const widget = `Constructor:${file}:Widget.Widget#1`;
    const calls = fixture();
    expect(calls.declarations.has(widget)).toBe(true);
    expect(calls.targetsOf('Method:App/Probe.cs:Probe.Bound#0')).toEqual([widget]);
  });

  it('records the same edges as main when props leave a file out of the compilation', () => {
    const real = 'Constructor:App/Own.cs:Real.Real#1';
    const ghost = 'Constructor:App/Skipped.cs:Ghost.Ghost#1';
    expect(rejected.declarations.has(real) && rejected.declarations.has(ghost)).toBe(true);
    expect(rejected.targetsOf('Method:App/Own.cs:Probe.Bound#0')).toEqual([real]);
    // The compiler rejects this call (CS0234); main also links the name, and so does this head.
    expect(rejected.targetsOf('Method:App/Own.cs:Probe.Rejected#0')).toEqual([ghost]);
  });

  it('does not bind a file that imported props leave out of the compilation', () => {
    const skipped = 'Constructor:App/Skipped.cs:Widget.Widget#1';
    const real = 'Constructor:Lib/Widget.cs:Widget.Widget#1';
    expect(excluded.declarations.has(skipped) && excluded.declarations.has(real)).toBe(true);
    expect(excluded.targetsOf('Method:App/Probe.cs:Probe.Bound#0')).toEqual([]);
  });

  it('does not bind a referenced type that an imported Compile item shadows', () => {
    const local = 'Constructor:Shared/Widget.cs:Widget.Widget#1';
    const referenced = 'Constructor:Lib/Widget.cs:Widget.Widget#1';
    expect(shadowed.declarations.has(local) && shadowed.declarations.has(referenced)).toBe(true);
    expect(shadowed.targetsOf('Method:P/Probe.cs:Probe.Bound#0')).toEqual([]);
  });

  it('binds through a project reference the depth-capped scan never found', () => {
    const widget = `Constructor:${depth}/Lib/Widget.cs:Widget.Widget#1`;
    expect(deep.declarations.has(widget)).toBe(true);
    expect(deep.targetsOf('Method:App/Probe.cs:Probe.Bound#0')).toEqual([widget]);
  });
});
