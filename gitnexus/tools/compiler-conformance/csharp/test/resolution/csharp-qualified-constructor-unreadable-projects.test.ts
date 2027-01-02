import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

const CAP = 4 * 1024 * 1024;
const oversized = (kind: 'Exe' | 'Library') =>
  `<Project Sdk="Microsoft.NET.Sdk">\n<!--${'x'.repeat(CAP + 64)}-->\n  <PropertyGroup>\n    <OutputType>${kind}</OutputType>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n`;
const readable = (kind: 'Exe' | 'Library', extra = '') =>
  `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <OutputType>${kind}</OutputType>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n${extra}\n</Project>\n`;
const origin = (file: string) =>
  `namespace Lib { public class Widget { public string Origin = "${file}"; public Widget(int id) {} } }`;
const probe = `public static class Probe { public static string Bound() => new Lib.Widget(1).Origin; }`;
const program = `public static class Program { public static void Main() { System.Console.WriteLine(Probe.Bound()); } }`;

const bothOversized = {
  'P1/P1.csproj': oversized('Exe'),
  'P1/Widget.cs': origin('P1/Widget.cs'),
  'P1/Probe.cs': probe,
  'P1/Program.cs': program,
  'P2/P2.csproj': oversized('Library'),
  'P2/Widget.cs': origin('P2/Widget.cs'),
};
const onlyP2Oversized = {
  'P1/P1.csproj': oversized('Exe'),
  'P1/Probe.cs': probe,
  'P1/Program.cs': program,
  'P2/P2.csproj': oversized('Library'),
  'P2/Widget.cs': origin('P2/Widget.cs'),
};
const mixedReadable = {
  'P1/P1.csproj': readable('Exe'),
  'P1/Widget.cs': origin('P1/Widget.cs'),
  'P1/Probe.cs': probe,
  'P1/Program.cs': program,
  'P2/P2.csproj': oversized('Library'),
  'P2/Widget.cs': origin('P2/Widget.cs'),
};
const referencedOversized = {
  'P1/P1.csproj': readable(
    'Exe',
    '  <ItemGroup><ProjectReference Include="../P2/P2.csproj" /></ItemGroup>',
  ),
  'P1/Widget.cs': origin('P1/Widget.cs'),
  'P1/Probe.cs': probe,
  'P1/Program.cs': program,
  'P2/P2.csproj': oversized('Library'),
};
const referencedOversizedOnlyP2 = {
  'P1/P1.csproj': readable(
    'Exe',
    '  <ItemGroup><ProjectReference Include="../P2/P2.csproj" /></ItemGroup>',
  ),
  'P1/Probe.cs': probe,
  'P1/Program.cs': program,
  'P2/P2.csproj': oversized('Library'),
  'P2/Widget.cs': origin('P2/Widget.cs'),
};
const excludedByProps = {
  'App/Directory.Build.props': `<Project>
  <PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>
  <ItemGroup>
    <Compile Include="$(MSBuildProjectDirectory)/Probe.cs" />
    <Compile Include="$(MSBuildProjectDirectory)/Program.cs" />
  </ItemGroup>
</Project>`,
  'App/App.csproj': readable(
    'Exe',
    '  <ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup>',
  ),
  'App/Skipped.cs': origin('App/Skipped.cs'),
  'App/Probe.cs': probe,
  'App/Program.cs': program,
  'Lib/Lib.csproj': readable('Library'),
  'Lib/Widget.cs': origin('Lib/Widget.cs'),
};

describe('C# qualified constructors when project inputs cannot be read', () => {
  const both = usePersistedMethodCalls(bothOversized);
  const onlyP2 = usePersistedMethodCalls(onlyP2Oversized);
  const mixed = usePersistedMethodCalls(mixedReadable);
  const referenced = usePersistedMethodCalls(referencedOversized);
  const referencedOnlyP2 = usePersistedMethodCalls(referencedOversizedOnlyP2);
  const props = usePersistedMethodCalls(excludedByProps);

  it('keeps the same-project constructor when both oversized projects declare the type', () => {
    const local = 'Constructor:P1/Widget.cs:Widget.Widget#1';
    expect(both.declarations.has(local)).toBe(true);
    expect(both.targetsOf('Method:P1/Probe.cs:Probe.Bound#0')).toEqual([]);
  });

  it('does not bind a type declared only by an unrelated oversized project', () => {
    const other = 'Constructor:P2/Widget.cs:Widget.Widget#1';
    expect(onlyP2.declarations.has(other)).toBe(true);
    expect(onlyP2.targetsOf('Method:P1/Probe.cs:Probe.Bound#0')).toEqual([]);
  });

  it('keeps a readable same-project constructor beside an omitted project file', () => {
    const local = 'Constructor:P1/Widget.cs:Widget.Widget#1';
    expect(mixed.declarations.has(local)).toBe(true);
    expect(mixed.targetsOf('Method:P1/Probe.cs:Probe.Bound#0')).toEqual([local]);
  });

  it('keeps a readable same-project constructor when a referenced project file is omitted', () => {
    const local = 'Constructor:P1/Widget.cs:Widget.Widget#1';
    expect(referenced.declarations.has(local)).toBe(true);
    expect(referenced.targetsOf('Method:P1/Probe.cs:Probe.Bound#0')).toEqual([local]);
  });

  it('does not bind a constructor whose only declaration is in an omitted referenced project', () => {
    const other = 'Constructor:P2/Widget.cs:Widget.Widget#1';
    expect(referencedOnlyP2.declarations.has(other)).toBe(true);
    expect(referencedOnlyP2.targetsOf('Method:P1/Probe.cs:Probe.Bound#0')).toEqual([]);
  });

  it('binds the referenced constructor when imported props leave the local file out', () => {
    const referenced = 'Constructor:Lib/Widget.cs:Widget.Widget#1';
    expect(props.declarations.has(referenced)).toBe(true);
    expect(props.targetsOf('Method:App/Probe.cs:Probe.Bound#0')).toEqual([referenced]);
  });
});
