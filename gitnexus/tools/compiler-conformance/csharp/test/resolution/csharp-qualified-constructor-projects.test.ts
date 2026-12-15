import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

// Every project here was built with `dotnet build` and each Exe printed the Origin of the type its
// call constructed. The Blocked and Aliased projects are intentional negatives: the compiler
// rejects their construction, so the graph must hold no target for them.
function project(kind: 'Exe' | 'Library', groups = '') {
  return `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>${kind}</OutputType>
    <TargetFramework>net11.0</TargetFramework>
  </PropertyGroup>
${groups}
</Project>`;
}

const reference = (name: string) =>
  `<ItemGroup><ProjectReference Include="../${name}/${name}.csproj" /></ItemGroup>`;
const disable = (value: boolean) =>
  `<DisableTransitiveProjectReferences>${value}</DisableTransitiveProjectReferences>`;

const part = (namespace: string, name: string, origin: string) =>
  `namespace ${namespace} { public class ${name} { public string Origin = "${origin}"; public ${name}(int id) {} } }`;

const main = (...calls: string[]) =>
  `public static class Program { public static void Main() { ${calls
    .map((call) => `System.Console.WriteLine(${call});`)
    .join(' ')} } }`;

const sources = {
  // A nested project directory is still compiled by the project above it, unless that project
  // removes it, and a project compiles every file below it that nothing removes.
  'Gears/Gears.csproj': project('Exe', '<ItemGroup><Compile Remove="Retired/**" /></ItemGroup>'),
  'Gears/Program.cs': main('Probe.Nested()', 'Probe.Kept()', 'InnerProbe.Own()'),
  'Gears/Probe.cs': `public static class Probe {
  public static string Nested() => new Parts.Cog(1).Origin;
  public static string Kept() => new Parts.Bolt(1).Origin;
}`,
  'Gears/Bolt.cs': part('Parts', 'Bolt', 'Gears/Bolt.cs'),
  'Gears/Inner/Inner.csproj': project('Library'),
  'Gears/Inner/Cog.cs': part('Parts', 'Cog', 'Gears/Inner/Cog.cs'),
  'Gears/Inner/Use.cs': `public static class InnerProbe { public static string Own() => new Parts.Cog(1).Origin; }`,
  'Gears/Retired/Retired.csproj': project('Library'),
  'Gears/Retired/Bolt.cs': part('Parts', 'Bolt', 'Gears/Retired/Bolt.cs'),
  'Gears/Retired/Use.cs': `public static class RetiredProbe { public static string Own() => new Parts.Bolt(1).Origin; }`,
  'Decoy/Decoy.csproj': project('Library'),
  'Decoy/Cog.cs': part('Parts', 'Cog', 'Decoy/Cog.cs'),

  // A reference flows through the SDK unless the last DisableTransitiveProjectReferences
  // assignment is true. A global using stays in the compilation that declares it.
  'Chain/Leaf/Leaf.csproj': project('Library'),
  'Chain/Leaf/Link.cs': part('Chains', 'Link', 'Chain/Leaf/Link.cs'),
  'Chain/Leaf/Globals.cs': 'global using LeafAlias = Chains;',
  'Chain/Bridge/Bridge.csproj': project('Library', reference('Leaf')),
  'Chain/Bridge/Bridge.cs': 'public class Bridge {}',
  'Chain/Unlinked/Unlinked.csproj': project('Library'),
  'Chain/Unlinked/Link.cs': part('Chains', 'Link', 'Chain/Unlinked/Link.cs'),
  'Chain/Reset/Reset.csproj': project(
    'Exe',
    `<PropertyGroup>${disable(true)}</PropertyGroup><PropertyGroup>${disable(false)}</PropertyGroup>${reference('Bridge')}`,
  ),
  'Chain/Reset/Program.cs': main('ResetProbe.Link()'),
  'Chain/Reset/Probe.cs': `public static class ResetProbe { public static string Link() => new Chains.Link(1).Origin; }`,
  'Chain/Repeated/Repeated.csproj': project(
    'Exe',
    `<PropertyGroup>${disable(true)}${disable(false)}</PropertyGroup>${reference('Bridge')}`,
  ),
  'Chain/Repeated/Program.cs': main('RepeatedProbe.Link()'),
  'Chain/Repeated/Probe.cs': `public static class RepeatedProbe { public static string Link() => new Chains.Link(1).Origin; }`,
  'Chain/Blocked/Blocked.csproj': project(
    'Library',
    `<PropertyGroup>${disable(false)}</PropertyGroup><PropertyGroup>${disable(true)}</PropertyGroup>${reference('Bridge')}`,
  ),
  'Chain/Blocked/Probe.cs': `public static class BlockedProbe { public static string Link() => new Chains.Link(1).Origin; }`,
  // One source file compiled by two projects binds the same written name to a different type in
  // each compilation, so the call constructs both.
  'Twin/Left/Left.csproj': project(
    'Exe',
    '<ItemGroup><Compile Include="../Shared/Probe.cs" /></ItemGroup>',
  ),
  'Twin/Left/Widget.cs': part('Twin', 'Widget', 'Twin/Left/Widget.cs'),
  'Twin/Left/Program.cs': main('TwinProbe.Bound()'),
  'Twin/Right/Right.csproj': project(
    'Exe',
    '<ItemGroup><Compile Include="../Shared/Probe.cs" /></ItemGroup>',
  ),
  'Twin/Right/Widget.cs': part('Twin', 'Widget', 'Twin/Right/Widget.cs'),
  'Twin/Right/Program.cs': main('TwinProbe.Bound()'),
  'Twin/Shared/Probe.cs': `public static class TwinProbe { public static string Bound() => new Twin.Widget(1).Origin; }`,
  'Chain/Aliased/Aliased.csproj': project('Library', reference('Bridge')),
  'Chain/Aliased/Probe.cs': `public static class AliasedProbe { public static string Link() => new LeafAlias.Link(1).Origin; }`,
};

const endpoints = {
  innerCog: 'Constructor:Gears/Inner/Cog.cs:Cog.Cog#1',
  decoyCog: 'Constructor:Decoy/Cog.cs:Cog.Cog#1',
  gearsBolt: 'Constructor:Gears/Bolt.cs:Bolt.Bolt#1',
  retiredBolt: 'Constructor:Gears/Retired/Bolt.cs:Bolt.Bolt#1',
  leafLink: 'Constructor:Chain/Leaf/Link.cs:Link.Link#1',
  unlinkedLink: 'Constructor:Chain/Unlinked/Link.cs:Link.Link#1',
  leftWidget: 'Constructor:Twin/Left/Widget.cs:Widget.Widget#1',
  rightWidget: 'Constructor:Twin/Right/Widget.cs:Widget.Widget#1',
} as const;

type Endpoint = (typeof endpoints)[keyof typeof endpoints];
const cases: [caller: string, expected: Endpoint | null, ...alternatives: Endpoint[]][] = [
  ['Method:Gears/Probe.cs:Probe.Nested#0', endpoints.innerCog, endpoints.decoyCog],
  ['Method:Gears/Probe.cs:Probe.Kept#0', endpoints.gearsBolt, endpoints.retiredBolt],
  ['Method:Gears/Inner/Use.cs:InnerProbe.Own#0', endpoints.innerCog, endpoints.decoyCog],
  ['Method:Gears/Retired/Use.cs:RetiredProbe.Own#0', endpoints.retiredBolt, endpoints.gearsBolt],
  ['Method:Chain/Reset/Probe.cs:ResetProbe.Link#0', endpoints.leafLink, endpoints.unlinkedLink],
  [
    'Method:Chain/Repeated/Probe.cs:RepeatedProbe.Link#0',
    endpoints.leafLink,
    endpoints.unlinkedLink,
  ],
  [
    'Method:Chain/Blocked/Probe.cs:BlockedProbe.Link#0',
    null,
    endpoints.leafLink,
    endpoints.unlinkedLink,
  ],
  [
    'Method:Chain/Aliased/Probe.cs:AliasedProbe.Link#0',
    null,
    endpoints.leafLink,
    endpoints.unlinkedLink,
  ],
];

describe('C# constructors follow the compiler source set and reference flow', () => {
  const calls = usePersistedMethodCalls(sources);

  it.each(cases)('%s', (caller, expected, ...alternatives) => {
    const targets = expected === null ? [] : [expected];
    const missing = [caller, ...targets, ...alternatives].filter(
      (id) => !calls.declarations.has(id),
    );
    expect(missing, 'declarations absent from the persisted graph').toEqual([]);
    expect(calls.targetsOf(caller)).toEqual(targets);
  });

  it('constructs the type each compilation binds for a source file compiled by two projects', () => {
    const caller = 'Method:Twin/Shared/Probe.cs:TwinProbe.Bound#0';
    const both = [endpoints.leftWidget, endpoints.rightWidget];
    const missing = [caller, ...both].filter((id) => !calls.declarations.has(id));
    expect(missing, 'declarations absent from the persisted graph').toEqual([]);
    expect(calls.targetsOf(caller)).toEqual(both);
  });
});
