import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadCsharpConstructorProjects } from '../../../../src/core/ingestion/languages/csharp/constructor-projects.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-csharp-projects-'));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function projects(manifests: Record<string, string>) {
  const configs = await Promise.all(
    Object.entries(manifests).map(async ([name, contents]) => {
      const file = path.join(root, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const raw = contents.startsWith('<Project');
      await fs.writeFile(
        file,
        raw ? contents : `<Project Sdk="Microsoft.NET.Sdk">${contents}</Project>`,
      );
      return { projectDir: path.dirname(name), rootNamespace: 'Ignored' };
    }),
  );
  const scope = await loadCsharpConstructorProjects(root, configs);
  if (!scope) throw new Error('Expected the fixture manifests to produce a compilation scope');
  return scope;
}

const explicit =
  '<PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>';

describe('C# constructor compilation scope', () => {
  it('assigns a file to every project that compiles it', async () => {
    expect(await loadCsharpConstructorProjects(root, [])).toBeUndefined();
    const scope = await projects({
      'Root.csproj': '',
      'Nested/App.csproj': '',
      'Both/A.csproj': '',
      'Both/B.csproj': '',
    });
    const nested = ['Nested/App.csproj', 'Root.csproj'];
    expect(scope.owners('RootFile.cs')).toEqual(['Root.csproj']);
    expect(scope.owners('Nestedish/Type.cs')).toEqual(['Root.csproj']);
    expect(scope.owners('Nested\\Inside\\Type.cs')).toEqual(nested);
    expect(scope.owners(path.join(root, 'Nested', 'File.cs'))).toEqual(nested);
    expect(scope.owners('Both/File.cs')).toEqual(['Both/A.csproj', 'Both/B.csproj', 'Root.csproj']);
    expect(scope.owners('../Other/File.cs')).toEqual([]);
  });

  it('assigns linked files and separates colocated explicit projects by their Compile items', async () => {
    const scope = await projects({
      'Producer/Producer.csproj':
        explicit +
        `<ItemGroup>
        <Compile Include="Library.cs;../Consumer/Globals.cs" Link="Globals.cs" />
        <Compile Include="../Consumer/Shared.cs" />
      </ItemGroup>`,
      'Consumer/Consumer.csproj': '<ItemGroup><Compile Remove="Globals.cs" /></ItemGroup>',
      'Split/A.csproj':
        explicit +
        '<ItemGroup><Compile Include="A.cs;Both.cs;Gone.cs"/><Compile Remove="Gone.cs"/></ItemGroup>',
      'Split/B.csproj': explicit + '<ItemGroup><Compile Include="B.cs;Both.cs"/></ItemGroup>',
    });
    expect(scope.owners('Consumer/Globals.cs')).toEqual(['Producer/Producer.csproj']);
    expect(scope.owners('Consumer/Use.cs')).toEqual(['Consumer/Consumer.csproj']);
    expect(scope.owners('Consumer/Shared.cs')).toEqual([
      'Consumer/Consumer.csproj',
      'Producer/Producer.csproj',
    ]);
    expect(scope.owners('Producer/Unlisted.cs')).toEqual([]);
    expect(scope.owners('Split/A.cs')).toEqual(['Split/A.csproj']);
    expect(scope.owners('Split/B.cs')).toEqual(['Split/B.csproj']);
    expect(scope.owners('Split/Both.cs')).toEqual(['Split/A.csproj', 'Split/B.csproj']);
    expect(scope.owners('Split/Gone.cs')).toEqual([]);
  });

  it('preserves direct reference aliases and models transitive SDK references for this consumer', async () => {
    const bridge = '<ProjectReference Include="../Bridge/Bridge.csproj"/>';
    const scope = await projects({
      'Leaf/Leaf.csproj': '',
      'Secret/Secret.csproj': '',
      'Bridge/Bridge.csproj': `<ItemGroup>
        <ProjectReference Include="..\\Leaf\\Leaf.csproj"><Aliases>Inner</Aliases></ProjectReference>
        <ProjectReference Include="../Secret/Secret.csproj" PrivateAssets="all"/>
      </ItemGroup>`,
      'Top/Top.csproj':
        '<ItemGroup><ProjectReference Include="../Bridge/Bridge.csproj" Aliases="Outer"/></ItemGroup>',
      'Override/Override.csproj': `<ItemGroup>${bridge}<ProjectReference Include="../Leaf/Leaf.csproj" Aliases="Pick"/></ItemGroup>`,
      'Disabled/Disabled.csproj': `<PropertyGroup><DisableTransitiveProjectReferences>true</DisableTransitiveProjectReferences></PropertyGroup><ItemGroup>${bridge}</ItemGroup>`,
    });
    expect([...scope.references('Bridge/Bridge.csproj', 'Inner')]).toEqual(['Leaf/Leaf.csproj']);
    expect([...scope.references('Top/Top.csproj', 'Outer')]).toEqual(['Bridge/Bridge.csproj']);
    expect([...scope.references('Top/Top.csproj', 'global')]).toEqual(['Leaf/Leaf.csproj']);
    expect([...scope.references('Top/Top.csproj', 'Inner')]).toEqual([]);
    expect([...scope.references('Override/Override.csproj', 'global')]).toEqual([
      'Bridge/Bridge.csproj',
    ]);
    expect([...scope.references('Override/Override.csproj', 'Pick')]).toEqual(['Leaf/Leaf.csproj']);
    expect([...scope.references('Disabled/Disabled.csproj', 'global')]).toEqual([
      'Bridge/Bridge.csproj',
    ]);
  });

  it('uses only unconditional, literal source membership and assembly references', async () => {
    const scope = await projects({
      'Lib/Lib.csproj': '',
      'App/App.csproj': `<ItemGroup Condition="'$(Config)' == 'Debug'">
        <ProjectReference Include="../Lib/Lib.csproj"/><Compile Remove="Maybe.cs"/>
      </ItemGroup><ItemGroup>
        <ProjectReference Include="../Lib/Lib.csproj" ReferenceOutputAssembly="false"/>
        <ProjectReference Include="../Lib/Lib.csproj"><Aliases Condition="'$(Flag)' != ''">Maybe</Aliases></ProjectReference>
        <ProjectReference Include="../Lib/Lib.csproj" Aliases="$(Aliases)" />
        <Compile Update="Definite.cs" Link="Sub/Definite.cs"/>
      </ItemGroup>`,
      'Wildcard/Wildcard.csproj':
        explicit +
        '<ItemGroup><Compile Include="$(SharedSources)"/><Compile Include="Certain.cs"/></ItemGroup>',
    });
    expect(scope.owners('App/Maybe.cs')).toEqual([]);
    expect(scope.owners('App/Definite.cs')).toEqual(['App/App.csproj']);
    expect(scope.owners('Wildcard/Unknown.cs')).toEqual([]);
    expect(scope.owners('Wildcard/Certain.cs')).toEqual(['Wildcard/Wildcard.csproj']);
    expect([...scope.references('App/App.csproj', 'global')]).toEqual([]);
    expect([...scope.references('App/App.csproj', 'Maybe')]).toEqual([]);
    expect([...scope.references('Missing.csproj', 'global')]).toEqual([]);
  });

  it('compiles nested project files in each ancestor SDK project that does not remove them', async () => {
    const legacy =
      '<Project ToolsVersion="15.0"><ItemGroup><Compile Include="Own.cs"/></ItemGroup></Project>';
    const scope = await projects({
      'Outer/Outer.csproj': '<ItemGroup><Compile Remove="Retired\\**" /></ItemGroup>',
      'Outer/Inner/Inner.csproj': '',
      'Outer/Retired/Retired.csproj': '',
      'Legacy/Legacy.csproj': legacy,
      'Legacy/Nested/Nested.csproj': '',
      'Opaque/Opaque.csproj': '<ItemGroup><Compile Remove="Weird**/*.cs" /></ItemGroup>',
      'Opaque/Child/Child.csproj': '',
    });
    expect(scope.owners('Outer/Main.cs')).toEqual(['Outer/Outer.csproj']);
    expect(scope.owners('Outer/Inner/Cog.cs')).toEqual([
      'Outer/Inner/Inner.csproj',
      'Outer/Outer.csproj',
    ]);
    expect(scope.owners('Outer/Retired/Bolt.cs')).toEqual(['Outer/Retired/Retired.csproj']);
    // Without an SDK a project compiles only its own Compile items.
    expect(scope.owners('Legacy/Own.cs')).toEqual(['Legacy/Legacy.csproj']);
    expect(scope.owners('Legacy/Other.cs')).toEqual([]);
    expect(scope.owners('Legacy/Nested/Type.cs')).toEqual(['Legacy/Nested/Nested.csproj']);
    // A pattern this reader does not model leaves every file below that project unknown.
    expect(scope.owners('Opaque/Child/Type.cs')).toEqual([]);
  });

  // Each row lists the files that `dotnet msbuild -getItem:Compile` no longer reports once the
  // Compile items are edited; every other file below the project stays compiled.
  const tree = [
    'Main.cs',
    'Sub/W.cs',
    'Sub/W2.cs',
    'Sub/Wx.cs',
    'Sub/deep/D.cs',
    'Sub/deep/er/E.cs',
    'Other/O.cs',
    'Sub2/X.cs',
    'Sub.Sub/Y.cs',
    'a b/S.cs',
  ];
  const subtree = ['Sub/W.cs', 'Sub/W2.cs', 'Sub/Wx.cs', 'Sub/deep/D.cs', 'Sub/deep/er/E.cs'];
  it.each<[string, string[]]>([
    ['<Compile Remove="Sub/**" />', subtree],
    ['<Compile Remove="Sub\\**" />', subtree],
    ['<Compile Remove="sub/**" />', subtree],
    ['<Compile Remove="Sub/**/*.cs" />', subtree],
    ['<Compile Remove="Sub/*.cs" />', ['Sub/W.cs', 'Sub/W2.cs', 'Sub/Wx.cs']],
    ['<Compile Remove="Sub/W?.cs" />', ['Sub/W2.cs', 'Sub/Wx.cs']],
    ['<Compile Remove="**/W.cs" />', ['Sub/W.cs']],
    ['<Compile Remove="Sub/**/deep/D.cs" />', ['Sub/deep/D.cs']],
    ['<Compile Remove="Sub/W2.CS" />', ['Sub/W2.cs']],
    ['<Compile Remove="Sub*/**" />', [...subtree, 'Sub2/X.cs', 'Sub.Sub/Y.cs']],
    [
      '<Compile Remove="*/*.cs" />',
      ['Other/O.cs', 'Sub2/X.cs', 'Sub.Sub/Y.cs', 'a b/S.cs', 'Sub/W.cs', 'Sub/W2.cs', 'Sub/Wx.cs'],
    ],
    ['<Compile Remove="Sub/**;Other/*.cs" />', [...subtree, 'Other/O.cs']],
    ['<Compile Remove="Sub/**" /><Compile Include="Sub/W.cs" />', subtree.slice(1)],
    ['<Compile Include="Sub/W.cs" /><Compile Remove="Sub/**" />', subtree],
  ])('matches MSBuild Compile membership for %s', async (items, removed) => {
    const scope = await projects({ 'P/P.csproj': `<ItemGroup>${items}</ItemGroup>` });
    const compiled = tree.filter((file) => scope.owners(`P/${file}`).length > 0);
    expect(compiled).toEqual(tree.filter((file) => !removed.includes(file)));
  });

  // `dotnet msbuild -getItem:Compile` with the property set to each value.
  it.each<[string, boolean]>([
    ['true', true],
    ['True', true],
    ['', true],
    [' ', true],
    [' true ', false],
    ['false', false],
    ['no', false],
  ])(
    'follows the SDK default-item gate for EnableDefaultCompileItems=%j',
    async (value, compiled) => {
      const scope = await projects({
        'P/P.csproj': `<PropertyGroup><EnableDefaultCompileItems>${value}</EnableDefaultCompileItems></PropertyGroup>`,
      });
      expect(scope.owners('P/Main.cs')).toEqual(compiled ? ['P/P.csproj'] : []);
    },
  );

  it('treats a pattern that MSBuild reads differently as unknown', async () => {
    const scope = await projects({
      'P/P.csproj': '<ItemGroup><Compile Remove="Sub/**x" /></ItemGroup>',
      'Q/Q.csproj': '<ItemGroup><Compile Remove="../Q/Sub/**" /></ItemGroup>',
      'R/R.csproj': `<ItemGroup Condition="'$(Config)' == 'Debug'"><Compile Remove="Sub/**" /></ItemGroup>`,
    });
    for (const project of ['P', 'Q', 'R']) expect(scope.owners(`${project}/Main.cs`)).toEqual([]);
  });

  // Rows are the PropertyGroup content of a project that references a bridge to a leaf. The
  // expectation is whether `dotnet build` let the project use a type declared in the leaf.
  const disable = (value: string) =>
    `<DisableTransitiveProjectReferences>${value}</DisableTransitiveProjectReferences>`;
  const group = (...content: string[]) => `<PropertyGroup>${content.join('')}</PropertyGroup>`;
  it.each<[string, string, boolean]>([
    ['unset', '', true],
    ['true', group(disable('true')), false],
    ['true, then false', group(disable('true')) + group(disable('false')), true],
    ['false, then true', group(disable('false')) + group(disable('true')), false],
    ['true then false in one group', group(disable('true'), disable('false')), true],
    ['empty', group(disable('')), true],
    [
      'a conditional false',
      `<PropertyGroup Condition="'$(Configuration)' == 'Release'">${disable('false')}</PropertyGroup>`,
      true,
    ],
    ['surrounding spaces and case', group(disable(' TRUE ')), false],
    [
      'true, then a conditional reset',
      group(disable('true')) +
        `<PropertyGroup Condition="'$(Configuration)' == 'Release'">${disable('false')}</PropertyGroup>`,
      false,
    ],
  ])(
    'follows the last DisableTransitiveProjectReferences assignment: %s',
    async (_name, groups, flows) => {
      const scope = await projects({
        'Leaf/Leaf.csproj': '',
        'Bridge/Bridge.csproj':
          '<ItemGroup><ProjectReference Include="../Leaf/Leaf.csproj"/></ItemGroup>',
        'Top/Top.csproj': `${groups}<ItemGroup><ProjectReference Include="../Bridge/Bridge.csproj"/></ItemGroup>`,
      });
      const visible = [...scope.references('Top/Top.csproj', 'global')];
      expect(visible).toEqual(
        flows ? ['Bridge/Bridge.csproj', 'Leaf/Leaf.csproj'] : ['Bridge/Bridge.csproj'],
      );
    },
  );
});
