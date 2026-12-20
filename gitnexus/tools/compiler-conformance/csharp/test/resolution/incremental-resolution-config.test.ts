import { it } from '../../../support/fixtures.js';
import {
  checkConfigChanges,
  withIgnoredConfig,
  type ConfigCase,
} from '../../../support/incremental.js';

const project = (reference = '') => `<Project Sdk="Microsoft.NET.Sdk">
<PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
${reference}
</Project>
`;
const client = (version: string) =>
  project(
    `<ItemGroup><ProjectReference Include="../${version}/${version}.csproj" Aliases="Target" /></ItemGroup>`,
  );
const ticket = (ns: string) =>
  `namespace ${ns} { public class Ticket { public Ticket(int id) {} } }\n`;

const cases: ConfigCase[] = [
  ...withIgnoredConfig({
    name: 'aliased ProjectReference',
    files: {
      'Legacy/Legacy.csproj': project(),
      'Legacy/Ticket.cs': ticket('Versions'),
      'Modern/Modern.csproj': project(),
      'Modern/Ticket.cs': ticket('Versions'),
      'App/App.csproj': client('Legacy'),
      'App/Main.cs':
        'extern alias Target;\npublic class Client {\n  public void Activate() { _ = new Target::Versions.Ticket(1); }\n}\n',
    },
    edit: { 'App/App.csproj': client('Modern') },
    caller: 'Method:App/Main.cs:Client.Activate#0',
    before: ['Constructor:Legacy/Ticket.cs:Ticket.Ticket#1'],
    after: ['Constructor:Modern/Ticket.cs:Ticket.Ticket#1'],
  }),
  {
    name: 'Directory.Build.props removes a global using',
    files: {
      'Directory.Build.props':
        '<Project><ItemGroup><Using Include="Legacy" /></ItemGroup></Project>\n',
      'App/App.csproj': project(),
      'App/Legacy.cs': ticket('Legacy'),
      'App/Main.cs':
        'namespace Client { public class Entry { public void Activate() { _ = new Ticket(1); } } }\n',
    },
    edit: { 'Directory.Build.props': '<Project />\n' },
    caller: 'Method:App/Main.cs:Entry.Activate#0',
    before: ['Constructor:App/Legacy.cs:Ticket.Ticket#1'],
    after: [],
  },
];

it.each(cases)('$name matches a cold rebuild', checkConfigChanges, 180_000);
