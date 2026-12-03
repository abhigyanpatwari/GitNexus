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
      await fs.writeFile(file, `<Project Sdk="Microsoft.NET.Sdk">${contents}</Project>`);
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
  it('uses the nearest project directory and requires an unambiguous owner', async () => {
    expect(await loadCsharpConstructorProjects(root, [])).toBeUndefined();
    const scope = await projects({
      'Root.csproj': '',
      'Nested/App.csproj': '',
      'Both/A.csproj': '',
      'Both/B.csproj': '',
    });
    expect(scope.owner('RootFile.cs')).toBe('Root.csproj');
    expect(scope.owner('Nestedish/Type.cs')).toBe('Root.csproj');
    expect(scope.owner('Nested\\Inside\\Type.cs')).toBe('Nested/App.csproj');
    expect(scope.owner(path.join(root, 'Nested', 'File.cs'))).toBe('Nested/App.csproj');
    expect(scope.owner('Both/File.cs')).toBeUndefined();
    expect(scope.owner('../Other/File.cs')).toBeUndefined();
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
    expect(scope.owner('Consumer/Globals.cs')).toBe('Producer/Producer.csproj');
    expect(scope.owner('Consumer/Use.cs')).toBe('Consumer/Consumer.csproj');
    expect(scope.owner('Consumer/Shared.cs')).toBeUndefined();
    expect(scope.owner('Producer/Unlisted.cs')).toBeUndefined();
    expect(scope.owner('Split/A.cs')).toBe('Split/A.csproj');
    expect(scope.owner('Split/B.cs')).toBe('Split/B.csproj');
    expect(scope.owner('Split/Both.cs')).toBeUndefined();
    expect(scope.owner('Split/Gone.cs')).toBeUndefined();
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
    expect(scope.owner('App/Maybe.cs')).toBeUndefined();
    expect(scope.owner('App/Definite.cs')).toBe('App/App.csproj');
    expect(scope.owner('Wildcard/Unknown.cs')).toBeUndefined();
    expect(scope.owner('Wildcard/Certain.cs')).toBe('Wildcard/Wildcard.csproj');
    expect([...scope.references('App/App.csproj', 'global')]).toEqual([]);
    expect([...scope.references('App/App.csproj', 'Maybe')]).toEqual([]);
    expect([...scope.references('Missing.csproj', 'global')]).toEqual([]);
  });
});
