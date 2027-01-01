import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadCsharpConstructorProjects,
  repoPath,
} from '../../../../src/core/ingestion/languages/csharp/constructor-projects.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-csharp-projects-'));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function projects(
  manifests: Record<string, string>,
  scan: { truncated?: boolean; extraDirs?: string[] } = {},
) {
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
  for (const projectDir of scan.extraDirs ?? [])
    configs.push({ projectDir, rootNamespace: 'Ignored' });
  const scope = await loadCsharpConstructorProjects(root, configs, scan.truncated);
  if (!scope) throw new Error('Expected the fixture manifests to produce a compilation scope');
  return scope;
}

// Project ids are repository paths, which the reader lowercases where the platform ignores case.
const id = (project: string) => (process.platform === 'win32' ? project.toLowerCase() : project);
function expectIds(actual: Iterable<string> | undefined, expected: readonly string[] | undefined) {
  expect(actual && [...actual]).toEqual(expected?.map(id));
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
    expectIds(scope.owners('RootFile.cs'), ['Root.csproj']);
    expectIds(scope.owners('Nestedish/Type.cs'), ['Root.csproj']);
    expectIds(scope.owners('Nested\\Inside\\Type.cs'), nested);
    expectIds(scope.owners(path.join(root, 'Nested', 'File.cs')), nested);
    expectIds(scope.owners('Both/File.cs'), ['Both/A.csproj', 'Both/B.csproj', 'Root.csproj']);
    expectIds(scope.owners('../Other/File.cs'), []);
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
    expectIds(scope.owners('Consumer/Globals.cs'), ['Producer/Producer.csproj']);
    expectIds(scope.owners('Consumer/Use.cs'), ['Consumer/Consumer.csproj']);
    expectIds(scope.owners('Consumer/Shared.cs'), [
      'Consumer/Consumer.csproj',
      'Producer/Producer.csproj',
    ]);
    expectIds(scope.owners('Producer/Unlisted.cs'), []);
    expectIds(scope.owners('Split/A.cs'), ['Split/A.csproj']);
    expectIds(scope.owners('Split/B.cs'), ['Split/B.csproj']);
    expectIds(scope.owners('Split/Both.cs'), ['Split/A.csproj', 'Split/B.csproj']);
    expectIds(scope.owners('Split/Gone.cs'), []);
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
    expectIds([...scope.references(id('Bridge/Bridge.csproj'), 'Inner')], ['Leaf/Leaf.csproj']);
    expectIds([...scope.references(id('Top/Top.csproj'), 'Outer')], ['Bridge/Bridge.csproj']);
    expectIds([...scope.references(id('Top/Top.csproj'), 'global')], ['Leaf/Leaf.csproj']);
    expectIds([...scope.references(id('Top/Top.csproj'), 'Inner')], []);
    expectIds(
      [...scope.references(id('Override/Override.csproj'), 'global')],
      ['Bridge/Bridge.csproj'],
    );
    expectIds([...scope.references(id('Override/Override.csproj'), 'Pick')], ['Leaf/Leaf.csproj']);
    expectIds(
      [...scope.references(id('Disabled/Disabled.csproj'), 'global')],
      ['Bridge/Bridge.csproj'],
    );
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
    expectIds(scope.owners('App/Maybe.cs'), undefined);
    expectIds(scope.owners('App/Definite.cs'), ['App/App.csproj']);
    expectIds(scope.owners('Wildcard/Unknown.cs'), undefined);
    expectIds(scope.owners('Wildcard/Certain.cs'), ['Wildcard/Wildcard.csproj']);
    expectIds([...scope.references(id('App/App.csproj'), 'global')], []);
    expectIds([...scope.references(id('App/App.csproj'), 'Maybe')], []);
    expectIds([...scope.references(id('Missing.csproj'), 'global')], []);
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
    expectIds(scope.owners('Outer/Main.cs'), ['Outer/Outer.csproj']);
    expectIds(scope.owners('Outer/Inner/Cog.cs'), [
      'Outer/Inner/Inner.csproj',
      'Outer/Outer.csproj',
    ]);
    expectIds(scope.owners('Outer/Retired/Bolt.cs'), ['Outer/Retired/Retired.csproj']);
    // Without an SDK a project compiles only its own Compile items.
    expectIds(scope.owners('Legacy/Own.cs'), ['Legacy/Legacy.csproj']);
    expectIds(scope.owners('Legacy/Other.cs'), []);
    expectIds(scope.owners('Legacy/Nested/Type.cs'), ['Legacy/Nested/Nested.csproj']);
    // A pattern this reader does not model leaves every file below that project unknown.
    expectIds(scope.owners('Opaque/Child/Type.cs'), undefined);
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
    // Every file here has a known answer: an unknown one must not read as excluded.
    const owners = tree.map((file) => scope.owners(`P/${file}`));
    expect(owners).not.toContain(undefined);
    const compiled = tree.filter((_file, index) => owners[index]?.length);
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
      expectIds(scope.owners('P/Main.cs'), compiled ? ['P/P.csproj'] : []);
    },
  );

  it('is not opaque while every project source set is known', async () => {
    const scope = await projects({ 'P/P.csproj': '', 'Q/Q.csproj': explicit });
    expect(scope.opaque).toBe(false);
  });

  it('treats a pattern that MSBuild reads differently as unknown', async () => {
    const scope = await projects({
      'P/P.csproj': '<ItemGroup><Compile Remove="Sub/**x" /></ItemGroup>',
      'Q/Q.csproj': '<ItemGroup><Compile Remove="../Q/Sub/**" /></ItemGroup>',
      'R/R.csproj': `<ItemGroup Condition="'$(Config)' == 'Debug'"><Compile Remove="Sub/**" /></ItemGroup>`,
    });
    for (const project of ['P', 'Q', 'R'])
      expect(scope.owners(`${project}/Main.cs`)).toBeUndefined();
    expect(scope.opaque).toBe(true);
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
      const visible = [...scope.references(id('Top/Top.csproj'), 'global')];
      expectIds(
        visible,
        flows ? ['Bridge/Bridge.csproj', 'Leaf/Leaf.csproj'] : ['Bridge/Bridge.csproj'],
      );
    },
  );

  it('normalizes repository paths as each platform does', () => {
    expect(repoPath('C:\\Repo', 'C:\\Repo\\Src\\App.CS', 'win32')).toBe('src/app.cs');
    expect(repoPath('C:\\Repo', 'Src\\Sub\\..\\App.cs', 'win32')).toBe('src/app.cs');
    expect(repoPath('/repo', '/repo/Src/App.CS', 'linux')).toBe('Src/App.CS');
    expect(repoPath('/repo', 'Src\\App.cs', 'linux')).toBe('Src/App.cs');
    expect(repoPath('/repo', '../Other/App.cs', 'darwin')).toBe('../Other/App.cs');
  });

  // Each form was built with `dotnet build` in a Top -> Bridge -> Leaf chain: the SDK declared by
  // the attribute, a child `<Sdk Name>`, or `<Import Sdk>` all let Top use a type of Leaf.
  const sdkForms: [string, (body: string) => string][] = [
    ['an Sdk attribute', (body) => `<Project Sdk="Microsoft.NET.Sdk">${body}</Project>`],
    ['a child Sdk element', (body) => `<Project><Sdk Name="Microsoft.NET.Sdk" />${body}</Project>`],
    [
      'an Import Sdk',
      (body) =>
        `<Project><Import Project="Sdk.props" Sdk="Microsoft.NET.Sdk" />${body}<Import Project="Sdk.targets" Sdk="Microsoft.NET.Sdk" /></Project>`,
    ],
  ];
  it.each(sdkForms)(
    'flows transitive references through a project declaring %s',
    async (_form, wrap) => {
      const reference = (name: string) =>
        `<ItemGroup><ProjectReference Include="../${name}/${name}.csproj"/></ItemGroup>`;
      for (const [bridge, top] of [
        [wrap(reference('Leaf')), wrap(reference('Bridge'))],
        [sdkForms[0][1](reference('Leaf')), wrap(reference('Bridge'))],
        [wrap(reference('Leaf')), sdkForms[0][1](reference('Bridge'))],
      ]) {
        const scope = await projects({
          'Leaf/Leaf.csproj': '',
          'Bridge/Bridge.csproj': bridge,
          'Top/Top.csproj': top,
        });
        expectIds(scope.references(id('Top/Top.csproj'), 'global'), [
          'Bridge/Bridge.csproj',
          'Leaf/Leaf.csproj',
        ]);
      }
    },
  );

  // MSBuild matches a Remove without regard to case but an Include names exactly one file, so on a
  // case-sensitive file system Foo.cs and foo.cs stay distinct. Checked with
  // `dotnet msbuild -getItem:Compile` on Linux: Include Foo.cs gives [Foo.cs], Remove foo.cs gives [].
  it.skipIf(process.platform === 'win32')(
    'keeps files that differ only by case apart unless a Remove matches them',
    async () => {
      const scope = await projects({
        'Pick/Pick.csproj': `${explicit}<ItemGroup><Compile Include="Foo.cs"/></ItemGroup>`,
        'Drop/Drop.csproj': '<ItemGroup><Compile Remove="foo.cs"/></ItemGroup>',
      });
      expect(scope.owners('Pick/Foo.cs')).toEqual(['Pick/Pick.csproj']);
      expect(scope.owners('Pick/foo.cs')).toEqual([]);
      expect(scope.owners('Drop/Foo.cs')).toEqual([]);
      expect(scope.owners('Drop/foo.cs')).toEqual([]);
      expect(scope.owners('Drop/Other.cs')).toEqual(['Drop/Drop.csproj']);
    },
  );

  it('lists colocated owners by path whatever order the directory is enumerated in', async () => {
    const readdir = fs.readdir.bind(fs) as (...args: unknown[]) => Promise<unknown[]>;
    const reversed = vi
      .spyOn(fs, 'readdir')
      .mockImplementation((async (...args: unknown[]) =>
        (await readdir(...args)).reverse()) as never);
    try {
      const scope = await projects({
        'Both/A.csproj': '',
        'Both/B.csproj': '',
        'Both/C.csproj': '',
      });
      expectIds(scope.owners('Both/File.cs'), ['Both/A.csproj', 'Both/B.csproj', 'Both/C.csproj']);
    } finally {
      reversed.mockRestore();
    }
  });

  // Whenever the manifests cannot show what a project compiles or references, the answer is
  // opaque so that a lookup that finds nothing defers instead of blocking the call.
  it.each<[string, Record<string, string>, boolean]>([
    ['an import without an SDK', { 'P/P.csproj': '<Import Project="../x.props"/>' }, true],
    [
      'an import without an SDK inside an ImportGroup',
      { 'P/P.csproj': '<ImportGroup><Import Project="../x.props"/></ImportGroup>' },
      true,
    ],
    [
      'an import of an SDK',
      { 'P/P.csproj': '<Import Project="Sdk.props" Sdk="Microsoft.NET.Sdk"/>' },
      false,
    ],
    [
      'an ancestor Directory.Build.props with Compile items',
      {
        'Directory.Build.props':
          '<Project><ItemGroup><Compile Include="a.cs"/></ItemGroup></Project>',
        'P/P.csproj': '',
      },
      false,
    ],
    [
      'a Directory.Build.targets that turns the default items off',
      {
        'P/Directory.Build.targets':
          '<Project><PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup></Project>',
        'P/P.csproj': '',
      },
      false,
    ],
    [
      'a Directory.Build.props that imports another file',
      {
        'Directory.Build.props': '<Project><Import Project="more.props"/></Project>',
        'P/P.csproj': '',
      },
      true,
    ],
    [
      'a Directory.Build.props that touches no compile input',
      {
        'Directory.Build.props': '<Project><PropertyGroup><A>1</A></PropertyGroup></Project>',
        'P/P.csproj': '',
      },
      false,
    ],
    [
      'a conditional project reference',
      {
        'P/P.csproj': `<ItemGroup Condition="'$(X)' == ''"><ProjectReference Include="../Q/Q.csproj"/></ItemGroup>`,
        'Q/Q.csproj': '',
      },
      true,
    ],
    [
      'a computed alias',
      {
        'P/P.csproj':
          '<ItemGroup><ProjectReference Include="../Q/Q.csproj" Aliases="$(A)"/></ItemGroup>',
        'Q/Q.csproj': '',
      },
      true,
    ],
    [
      'a wildcard project reference',
      {
        'P/P.csproj': '<ItemGroup><ProjectReference Include="../*/Q.csproj"/></ItemGroup>',
        'Q/Q.csproj': '',
      },
      true,
    ],
    [
      'an item definition group',
      {
        'P/P.csproj':
          '<ItemDefinitionGroup><ProjectReference><Aliases>Z</Aliases></ProjectReference></ItemDefinitionGroup>',
      },
      true,
    ],
    [
      'a reference that contributes no assembly',
      {
        'P/P.csproj':
          '<ItemGroup><ProjectReference Include="../Q/Q.csproj" ReferenceOutputAssembly="false"/></ItemGroup>',
        'Q/Q.csproj': '',
      },
      false,
    ],
    [
      'a reference to a project the scan did not find',
      {
        'P/P.csproj':
          '<ItemGroup><ProjectReference Include="../Missing/Missing.csproj"/></ItemGroup>',
      },
      true,
    ],
    ['plain, fully known projects', { 'P/P.csproj': '', 'Q/Q.csproj': '' }, false],
  ])('reports opaque for %s', async (_name, manifests, opaque) => {
    expect((await projects(manifests)).opaque).toBe(opaque);
  });

  // An import can switch the default items off, so a file the project would compile by default
  // has no known owner. A literal Compile item is still known.
  it.each<[string, Record<string, string>]>([
    ['an import without an SDK', { 'P/P.csproj': '<Import Project="../x.props"/>' }],
    [
      'a project without an SDK that imports its targets',
      { 'P/P.csproj': '<Project><Import Project="$(MSBuildToolsPath)/Microsoft.CSharp.targets"/>' },
    ],
  ])('leaves default membership unknown for %s', async (_name, manifests) => {
    const body = `${manifests['P/P.csproj']}<ItemGroup><Compile Include="Listed.cs"/></ItemGroup>`;
    const scope = await projects({
      ...manifests,
      'P/P.csproj': body.startsWith('<Project') ? `${body}</Project>` : body,
    });
    expect(scope.owners('P/Default.cs')).toBeUndefined();
    expectIds(scope.owners('P/Listed.cs'), ['P/P.csproj']);
  });

  it('drops default membership when Directory.Build.targets turns the default items off', async () => {
    const scope = await projects({
      'P/Directory.Build.targets':
        '<Project><PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup></Project>',
      'P/P.csproj': '<ItemGroup><Compile Include="Listed.cs"/></ItemGroup>',
    });
    expectIds(scope.owners('P/Default.cs'), []);
    expectIds(scope.owners('P/Listed.cs'), ['P/P.csproj']);
  });

  it('evaluates Directory.Build.props that compile named files and leave the rest out', async () => {
    const scope = await projects({
      'App/Directory.Build.props': `<Project>
        <PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>
        <ItemGroup>
          <Compile Include="$(MSBuildProjectDirectory)/Probe.cs" />
          <Compile Include="$(MSBuildThisFileDirectory)../Shared/Widget.cs" />
        </ItemGroup>
      </Project>`,
      'App/App.csproj': '<ItemGroup><ProjectReference Include="../Lib/Lib.csproj"/></ItemGroup>',
      'Lib/Lib.csproj': '',
    });
    expect(scope.opaque).toBe(false);
    expectIds(scope.owners('App/Skipped.cs'), []);
    expectIds(scope.owners('App/Probe.cs'), ['App/App.csproj']);
    expectIds(scope.owners('Shared/Widget.cs'), ['App/App.csproj']);
    expectIds(scope.owners('Lib/Widget.cs'), ['Lib/Lib.csproj']);
  });

  it('reports unknown inputs for an opaque project and for every project that reaches it', async () => {
    const reference = (target: string) =>
      `<ItemGroup><ProjectReference Include="../${target}/${target}.csproj"/></ItemGroup>`;
    const scope = await projects({
      'Opaque/Opaque.csproj': '<Import Project="../x.props"/>',
      'Direct/Direct.csproj': reference('Opaque'),
      'Indirect/Indirect.csproj': reference('Direct'),
      'Apart/Apart.csproj': reference('Leaf'),
      'Leaf/Leaf.csproj': '',
      'Dangling/Dangling.csproj': reference('Missing'),
    });
    const unknown = ['Opaque', 'Direct', 'Indirect', 'Apart', 'Leaf', 'Dangling'].filter((name) =>
      scope.inputsUnknown(id(`${name}/${name}.csproj`)),
    );
    expect(unknown).toEqual(['Opaque', 'Direct', 'Indirect', 'Dangling']);
  });

  it('keeps default membership when a Directory.Build file touches no input', async () => {
    const scope = await projects({
      'Directory.Build.props': '<Project><PropertyGroup><A>1</A></PropertyGroup></Project>',
      'P/P.csproj': '',
    });
    expectIds(scope.owners('P/Default.cs'), ['P/P.csproj']);
  });

  it('keeps default membership when a nearer empty props file hides a farther Compile props file', async () => {
    await fs.writeFile(
      path.join(root, 'Directory.Build.props'),
      '<Project><PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup><ItemGroup><Compile Include="../RootOnly.cs"/></ItemGroup></Project>',
    );
    await fs.mkdir(path.join(root, 'P'), { recursive: true });
    await fs.writeFile(path.join(root, 'P', 'Directory.Build.props'), '<Project/>');
    const scope = await projects({ 'P/P.csproj': '' });
    expect(scope.opaque).toBe(false);
    expectIds(scope.owners('P/Default.cs'), ['P/P.csproj']);
    expectIds(scope.owners('RootOnly.cs'), []);
  });

  it('lets a nearer empty props file hide farther props without hiding the nearest targets file', async () => {
    await fs.writeFile(
      path.join(root, 'Directory.Build.props'),
      '<Project><ItemGroup><Compile Include="RootOnly.cs"/></ItemGroup></Project>',
    );
    await fs.mkdir(path.join(root, 'P'), { recursive: true });
    await fs.writeFile(path.join(root, 'P', 'Directory.Build.props'), '<Project/>');
    await fs.writeFile(
      path.join(root, 'P', 'Directory.Build.targets'),
      '<Project><PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup></Project>',
    );
    const scope = await projects({
      'P/P.csproj': '<ItemGroup><Compile Include="Listed.cs"/></ItemGroup>',
    });
    expect(scope.opaque).toBe(false);
    expectIds(scope.owners('P/Default.cs'), []);
    expectIds(scope.owners('P/Listed.cs'), ['P/P.csproj']);
  });

  it('keeps a farther unmodelled compile import opaque when nearer props are compile-neutral', async () => {
    await fs.writeFile(
      path.join(root, 'Directory.Packages.props'),
      '<Project><ItemGroup><Compile Include="Shared.cs"/></ItemGroup></Project>',
    );
    await fs.mkdir(path.join(root, 'P'), { recursive: true });
    await fs.writeFile(path.join(root, 'P', 'Directory.Build.props'), '<Project/>');
    const scope = await projects({ 'P/P.csproj': '' });
    expect(scope.opaque).toBe(true);
    expect(scope.owners('P/Default.cs')).toBeUndefined();
  });

  it('fails closed when the nearest props file may compile and is not modelable', async () => {
    await fs.writeFile(path.join(root, 'Directory.Build.props'), '<Project/>');
    await fs.mkdir(path.join(root, 'P'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'P', 'Directory.Build.props'),
      '<Project><Import Project="more.props"/></Project>',
    );
    const scope = await projects({ 'P/P.csproj': '' });
    expect(scope.opaque).toBe(true);
    expect(scope.owners('P/Default.cs')).toBeUndefined();
  });

  it('treats a nearer empty Directory.Build.props as an empty import, not unknown usings', async () => {
    await fs.writeFile(
      path.join(root, 'Directory.Build.props'),
      '<Project><ItemGroup><Using Include="Vendor.Proto" /></ItemGroup></Project>',
    );
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'Directory.Build.props'), '<Project/>');
    const scope = await projects({ 'src/App/App.csproj': '' });
    expect(scope.opaque).toBe(false);
    expect(scope.globalUsings(id('src/App/App.csproj'))).toEqual([]);
  });

  it('reports opaque when the shared scan was truncated, even without projects', async () => {
    expect((await projects({ 'P/P.csproj': '' }, { truncated: true })).opaque).toBe(true);
    const empty = await loadCsharpConstructorProjects(root, [], true);
    expect(empty?.opaque).toBe(true);
    expect(empty?.owners('Any.cs')).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'reports opaque for a project directory that cannot be listed or hides a manifest',
    async () => {
      expect((await projects({ 'P/P.csproj': '' }, { extraDirs: ['Gone'] })).opaque).toBe(true);
      await fs.mkdir(path.join(root, 'Linked'), { recursive: true });
      await fs.writeFile(path.join(root, 'Linked', 'Real.xml'), '<Project/>');
      await fs.symlink('Real.xml', path.join(root, 'Linked', 'Linked.csproj'));
      expect((await projects({ 'P/P.csproj': '' }, { extraDirs: ['Linked'] })).opaque).toBe(true);
    },
  );

  it('reports opaque for a Directory.Build file that cannot be read', async () => {
    await fs.mkdir(path.join(root, 'P', 'Directory.Build.props'), { recursive: true });
    expect((await projects({ 'P/P.csproj': '' })).opaque).toBe(true);
  });

  it('assigns same-project files when omitted project files cannot be read', async () => {
    const pad = `<!--${'x'.repeat(4 * 1024 * 1024 + 64)}-->`;
    await fs.mkdir(path.join(root, 'P1'), { recursive: true });
    await fs.mkdir(path.join(root, 'P2'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'P1', 'P1.csproj'),
      `<Project Sdk="Microsoft.NET.Sdk">${pad}</Project>`,
    );
    await fs.writeFile(
      path.join(root, 'P2', 'P2.csproj'),
      `<Project Sdk="Microsoft.NET.Sdk">${pad}</Project>`,
    );
    const scope = await loadCsharpConstructorProjects(root, [], true, undefined, [
      'P1/P1.csproj',
      'P2/P2.csproj',
    ]);
    expect(scope?.opaque).toBe(true);
    expectIds(scope?.owners('P1/Probe.cs'), ['P1/P1.csproj']);
    expectIds(scope?.owners('P2/Widget.cs'), ['P2/P2.csproj']);
    expect(scope?.inputsUnreadableOnly?.('P1/P1.csproj')).toBe(true);
  });
});
