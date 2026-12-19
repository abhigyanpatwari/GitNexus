/**
 * C#: the global-name fallback must not guess a type whose namespace the
 * caller cannot see.
 *
 * Repro from a Unity project vendoring a protobuf package: `new Color(1f, 0.5f,
 * 0f)` in a file with only `using UnityEngine;` names `UnityEngine.Color`
 * (external), yet received a 0.5 `global-name-fallback` CALLS edge to the
 * vendored `Vendor.Proto.Color` — a type C# would never bind there.
 *
 * Every visibility channel that DOES make the bare name legal must keep its
 * edge: an explicit `using`, an enclosing namespace, a `global using` in
 * another file, an MSBuild `<Using Include>` item, and a qualified call.
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  getRelationships,
  getResolutionOutcomes,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { compilerPath } from '../../../toolchain.mjs';
import os from 'node:os';
import path from 'node:path';

const VENDOR_COLOR = `namespace Vendor.Proto
{
    public sealed class Color
    {
        public Color() { }
    }
}
`;

function callTargetsFrom(result: PipelineResult, caller: string, file: string) {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.sourceFilePath === file)
    .map((edge) => [edge.target, edge.targetFilePath]);
}

const sdkProject = (body = '') =>
  `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework><ImplicitUsings>disable</ImplicitUsings></PropertyGroup>${body}</Project>`;
const testPainter =
  'namespace Game { public class Painter { public object Paint() => new Color(); } }';
const testVendor =
  'namespace Vendor.Proto { public class Color { public Color() {} } public class Outer { public class Nested { public Nested() {} } } }';
const usingGroup = '<ItemGroup><Using Include="Vendor.Proto" /></ItemGroup>';
const baseProgram = {
  'App.csproj': sdkProject(),
  'Painter.cs': testPainter,
  'Vendor.cs': testVendor,
};

interface VisibilityProgram {
  name: string;
  files: Record<string, string>;
  visible: boolean;
  caller?: string;
  indexRoot?: string;
  target?: [name: string, file: string];
}

const transitiveProgram: VisibilityProgram = {
  name: 'transitive package Using',
  caller: 'App/Painter.cs',
  files: {
    'App/App.csproj': sdkProject(
      '<ItemGroup><ProjectReference Include="../Bridge/Bridge.csproj" /></ItemGroup>',
    ),
    'Bridge/Bridge.csproj': sdkProject(
      '<ItemGroup><PackageReference Include="Local.TransitiveUsing" Version="1.0.0" /></ItemGroup>',
    ),
    'Bridge/Marker.cs': 'namespace Vendor.Proto { public class Marker {} }',
    'NuGet.Config':
      '<configuration><packageSources><clear/><add key="local" value="./feed"/></packageSources></configuration>',
    'Package/Local.TransitiveUsing.nuspec':
      '<package><metadata><id>Local.TransitiveUsing</id><version>1.0.0</version><authors>Fixture</authors><description>Compiler fixture</description></metadata><files><file src="buildTransitive/*.props" target="buildTransitive"/></files></package>',
    'Package/buildTransitive/Local.TransitiveUsing.props': `<Project>${usingGroup}</Project>`,
  },
  visible: true,
};

const visibilityPrograms: VisibilityProgram[] = [
  {
    name: 'global type alias',
    files: { 'Globals.cs': 'global using Color = Vendor.Proto.Color;' },
    visible: true,
  },
  {
    name: 'property-valued Using',
    files: {
      'App.csproj': sdkProject(
        '<PropertyGroup><ImportedNs>Vendor.Proto</ImportedNs></PropertyGroup><ItemGroup><Using Include="$(ImportedNs)" /></ItemGroup>',
      ),
    },
    visible: true,
  },
  {
    name: 'imported Using item',
    files: {
      'App.csproj': sdkProject('<Import Project="Namespaces.props" />'),
      'Namespaces.props': `<Project>${usingGroup}</Project>`,
    },
    visible: true,
  },
  {
    name: 'automatic NuGet props',
    files: { 'Directory.Packages.props': `<Project>${usingGroup}</Project>` },
    visible: true,
  },
  {
    name: 'MSBuild response file import',
    files: {
      'Directory.Build.rsp':
        '-property:CustomAfterMicrosoftCommonTargets=%MSBuildThisFileDirectory%Namespace.targets',
      'Namespace.targets': `<Project>${usingGroup}</Project>`,
    },
    visible: true,
  },
  {
    name: 'linked global using',
    files: {
      'App/App.csproj': sdkProject(
        '<ItemGroup><Compile Include="../Shared/Globals.cs" Link="Globals.cs" /></ItemGroup>',
      ),
      'Shared/Globals.cs': 'global using Vendor.Proto;',
    },
    caller: 'App/Painter.cs',
    visible: true,
  },
  {
    name: 'using in sibling block',
    files: {
      'Painter.cs': 'namespace First { using Vendor.Proto; public class One {} }\n' + testPainter,
    },
    visible: false,
  },
  {
    name: 'static import of sibling type',
    files: { 'Globals.cs': 'global using static Vendor.Proto.Outer;' },
    visible: false,
  },
  {
    name: 'false Using item',
    files: {
      'App.csproj': sdkProject(
        '<ItemGroup><Using Include="Vendor.Proto" Condition="false" /></ItemGroup>',
      ),
    },
    visible: false,
  },
  {
    name: 'nearer empty props',
    caller: 'src/App/Painter.cs',
    files: {
      'Directory.Build.props': `<Project>${usingGroup}</Project>`,
      'src/Directory.Build.props': '<Project/>',
    },
    visible: false,
  },
  {
    name: 'child namespace import',
    files: {
      'Other.cs': 'namespace Vendor.Proto.Child { public class Other {} }',
      'Painter.cs': 'using Vendor.Proto.Child;\n' + testPainter,
    },
    visible: false,
  },
  {
    name: 'shadowing relative namespace in same file',
    files: {
      'Vendor.cs': '',
      'Painter.cs':
        testVendor +
        '\nnamespace Game.Vendor.Proto { public class Decoy {} }\n' +
        testPainter.replace('namespace Game {', 'namespace Game { using Vendor.Proto;'),
    },
    visible: false,
  },
  {
    name: 'shadowing relative namespace across files',
    files: {
      'Other.cs': 'namespace Game.Vendor.Proto { public class Decoy {} }',
      'Painter.cs': testPainter.replace('namespace Game {', 'namespace Game { using Vendor.Proto;'),
    },
    visible: false,
  },
  {
    name: 'rooted using despite shadow',
    files: {
      'Other.cs': 'namespace Game.Vendor.Proto { public class Decoy {} }',
      'Painter.cs': testPainter.replace(
        'namespace Game {',
        'namespace Game { using global::Vendor.Proto;',
      ),
    },
    visible: true,
  },
  {
    name: 'using in enclosing block',
    files: {
      'Painter.cs': testPainter.replace('namespace Game {', 'namespace Game { using Vendor.Proto;'),
    },
    visible: true,
  },
  {
    name: 'qualified base constructor initializer',
    files: {
      'Painter.cs':
        'namespace Game { public class Paint : Vendor.Proto.Color { public Paint() : base() {} } }',
    },
    visible: true,
  },
  {
    name: 'removed global source',
    files: {
      'App.csproj': sdkProject('<ItemGroup><Compile Remove="Excluded/Globals.cs" /></ItemGroup>'),
      'Excluded/Globals.cs': 'global using Vendor.Proto;',
    },
    visible: false,
  },
  {
    name: 'false Using group',
    files: {
      'App.csproj': sdkProject(
        '<ItemGroup Condition="false"><Using Include="Vendor.Proto"/></ItemGroup>',
      ),
    },
    visible: false,
  },
  {
    name: 'conditional property true',
    files: {
      'App.csproj': sdkProject(
        '<ItemGroup><Using Include="Vendor.Proto" Condition="\'$(TargetFramework)\' == \'net11.0\'" /></ItemGroup>',
      ),
    },
    visible: true,
  },
  {
    name: 'explicit parent props import',
    caller: 'src/App/Painter.cs',
    files: {
      'Directory.Build.props': `<Project>${usingGroup}</Project>`,
      'src/Directory.Build.props':
        '<Project><Import Project="../Directory.Build.props" /></Project>',
    },
    visible: true,
  },
  {
    name: 'nearest props independent of targets',
    caller: 'src/App/Painter.cs',
    files: {
      'Directory.Build.props': '<Project/>',
      'Directory.Build.targets': `<Project>${usingGroup}</Project>`,
      'src/Directory.Build.props': '<Project/>',
    },
    visible: true,
  },
  {
    name: 'MSBuild type alias',
    files: {
      'App.csproj': sdkProject(
        '<ItemGroup><Using Include="Vendor.Proto.Color" Alias="Color" /></ItemGroup>',
      ),
    },
    visible: true,
  },
  {
    name: 'generated global using',
    files: {
      'App.csproj': sdkProject(
        '<Target Name="WriteGlobals" BeforeTargets="CoreCompile"><WriteLinesToFile File="$(IntermediateOutputPath)Custom.g.cs" Lines="global using Vendor.Proto%3B" Overwrite="true" /><ItemGroup><Compile Include="$(IntermediateOutputPath)Custom.g.cs" /></ItemGroup></Target>',
      ),
    },
    visible: true,
  },
  {
    name: 'global alias with trivia',
    files: {
      'Globals.cs': '/* header */ global /* trivia */ using Color = global::Vendor.Proto.Color;',
    },
    visible: true,
  },
  {
    name: 'linked source outside index',
    caller: 'App/Painter.cs',
    indexRoot: 'App',
    files: {
      'App/App.csproj': sdkProject(
        '<ItemGroup><Compile Include="../Shared/Alias.cs" /></ItemGroup>',
      ),
      'Shared/Alias.cs': 'global using Color = Vendor.Proto.Color;',
    },
    visible: true,
  },
  {
    name: 'props outside index',
    caller: 'App/Painter.cs',
    indexRoot: 'App',
    files: { 'Directory.Build.props': `<Project>${usingGroup}</Project>` },
    visible: true,
  },
  {
    name: 'enclosing compilation outside index',
    caller: 'src/Painter.cs',
    indexRoot: 'src',
    files: {
      'App.csproj': sdkProject(),
      'Globals.cs': 'global using Color = Vendor.Proto.Color;',
    },
    visible: true,
  },
  {
    name: 'conditional shadow',
    files: {
      'Other.cs': '#if SHADOW\nnamespace Game.Vendor.Proto { public class Decoy {} }\n#endif\n',
      'Painter.cs': testPainter.replace('namespace Game {', 'namespace Game { using Vendor.Proto;'),
    },
    visible: true,
  },
  {
    name: 'global source in nested project directory',
    files: {
      'Inner/Inner.csproj': sdkProject(),
      'Inner/Globals.cs': 'global using Color = Vendor.Proto.Color;',
    },
    visible: true,
  },
  {
    name: 'local alias with a different spelling',
    files: {
      'Painter.cs':
        'using Hue = Vendor.Proto.Color;\n' + testPainter.replace('new Color()', 'new Hue()'),
    },
    visible: true,
  },
  {
    name: 'nested type from global static import',
    files: {
      'Vendor.cs': '',
      'Painter.cs': [
        'global using static Vendor.Proto.Outer;',
        testVendor,
        testPainter.replace('new Color()', 'new Nested()'),
      ].join('\n'),
    },
    visible: true,
    target: ['Nested', 'Painter.cs'],
  },
  {
    name: 'compiled global alias omitted by index',
    files: {
      '.gitignore': 'Ignored.cs\n',
      'Ignored.cs': 'global using Color = Vendor.Proto.Color;',
    },
    visible: true,
  },
  // Roslyn rejects the next two with CS0246: project A neither contains nor references project B.
  {
    name: 'same namespace in an unreferenced project',
    caller: 'A/Painter.cs',
    files: {
      'A/Painter.cs':
        'namespace Vendor.Proto { public class Painter { public object Paint() => new Color(); } }',
      'A/Vendor.cs': 'namespace Vendor.Proto { public class Anchor {} }',
      'B/B.csproj': sdkProject(),
      'B/Vendor.cs': testVendor,
    },
    visible: false,
  },
  {
    name: 'imported namespace in an unreferenced project',
    caller: 'A/Painter.cs',
    files: {
      'A/Painter.cs': testPainter.replace(
        'namespace Game {',
        'namespace Game { using Vendor.Proto;',
      ),
      'A/Vendor.cs': 'namespace Vendor.Proto { public class Anchor {} }',
      'B/B.csproj': sdkProject(),
      'B/Vendor.cs': testVendor,
    },
    visible: false,
  },
  {
    name: 'same namespace in a referenced project',
    caller: 'A/Painter.cs',
    files: {
      'A/App.csproj': sdkProject(
        '<ItemGroup><ProjectReference Include="../B/B.csproj" /></ItemGroup>',
      ),
      'A/Painter.cs':
        'namespace Vendor.Proto { public class Painter { public object Paint() => new Color(); } }',
      'A/Vendor.cs': '',
      'B/B.csproj': sdkProject(),
      'B/Vendor.cs': testVendor,
    },
    visible: true,
    target: ['Color', 'B/Vendor.cs'],
  },
  // Roslyn compiles B/Vendor.cs into project A in the next two: the response file imports a targets
  // file, and Directory.Packages.props itself, each adding a Compile item.
  {
    name: 'response file adding a Compile item',
    caller: 'A/Painter.cs',
    files: {
      'A/Painter.cs':
        'namespace Vendor.Proto { public class Painter { public object Paint() => new Color(); } }',
      'A/Vendor.cs': '',
      'A/Directory.Build.rsp':
        '-property:CustomAfterMicrosoftCommonTargets=%MSBuildThisFileDirectory%Extra.targets',
      'A/Extra.targets':
        '<Project><ItemGroup><Compile Include="../B/Vendor.cs" /></ItemGroup></Project>',
      'B/B.csproj': sdkProject(),
      'B/Vendor.cs': testVendor,
    },
    visible: true,
    target: ['Color', 'B/Vendor.cs'],
  },
  {
    name: 'Directory.Packages.props adding a Compile item',
    caller: 'A/Painter.cs',
    files: {
      'A/Painter.cs':
        'namespace Vendor.Proto { public class Painter { public object Paint() => new Color(); } }',
      'A/Vendor.cs': '',
      'A/Directory.Packages.props':
        '<Project><ItemGroup><Compile Include="../B/Vendor.cs" /></ItemGroup></Project>',
      'B/B.csproj': sdkProject(),
      'B/Vendor.cs': testVendor,
    },
    visible: true,
    target: ['Color', 'B/Vendor.cs'],
  },
  {
    name: 'nearer empty targets',
    caller: 'src/App/Painter.cs',
    files: {
      'Directory.Build.targets': `<Project>${usingGroup}</Project>`,
      'src/Directory.Build.targets': '<Project/>',
    },
    visible: false,
  },
];

function visibilityFixture(program: VisibilityProgram): Record<string, string> {
  const dir = path.posix.dirname(program.caller ?? 'Painter.cs');
  const files = Object.fromEntries(
    Object.entries(baseProgram).map(([name, text]) => [path.posix.join(dir, name), text]),
  );
  return { ...files, ...program.files };
}

describe('C# global-name fallback respects namespace visibility', () => {
  const dirs: string[] = [];
  const analyze = async (
    files: Record<string, string>,
    indexRoot = '.',
    prepare?: (dir: string) => void,
  ): Promise<PipelineResult> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-csharp-fallback-'));
    dirs.push(dir);
    writeFixtureRepo(dir, files);
    prepare?.(dir);
    return runPipelineFromRepo(path.join(dir, indexRoot), () => {});
  };

  let plain: PipelineResult;
  beforeAll(async () => {
    plain = await analyze({
      'Lib/Color.cs': VENDOR_COLOR,
      'App/Unrelated.cs': `using UnityEngine;

namespace MyGame
{
    public class Unrelated
    {
        public void Paint() { var c = new Color(1f, 0.5f, 0f); }
    }
}
`,
      'App/GlobalNs.cs': `using UnityEngine;

public class GlobalNs
{
    public void Paint() { var c = new Color(1f, 0.5f, 0f); }
}
`,
      'App/Imported.cs': `using Vendor.Proto;

namespace MyGame
{
    public class Imported
    {
        public void Paint() { var c = new Color(); }
    }
}
`,
      'App/Nested.cs': `namespace Vendor.Proto.Tools
{
    public class Nested
    {
        public void Paint() { var c = new Color(); }
    }
}
`,
      'App/Qualified.cs': `namespace MyGame
{
    public class Qualified
    {
        public void Paint() { var c = new Vendor.Proto.Color(); }
    }
}
`,
    });
  }, 60_000);

  afterAll(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(visibilityPrograms)(
    'checks the effective compilation for $name',
    async (program) => {
      const caller = path.posix.relative(program.indexRoot ?? '.', program.caller ?? 'Painter.cs');
      const result = await analyze(visibilityFixture(program), program.indexRoot);
      const expectedFile = path.posix.join(path.posix.dirname(caller), 'Vendor.cs');
      expect(callTargetsFrom(result, 'Paint', caller)).toEqual(
        program.visible ? [program.target ?? ['Color', expectedFile]] : [],
      );
    },
    60_000,
  );

  it('resolves a Using supplied by a restored transitive package', async () => {
    const dotnet = compilerPath('dotnet');
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-nuget-'));
    dirs.push(cache);
    const options = {
      cwd: cache,
      encoding: 'utf8' as const,
      timeout: 90_000,
      env: {
        ...process.env,
        NUGET_PACKAGES: path.join(cache, 'packages'),
        DOTNET_CLI_HOME: cache,
        DOTNET_CLI_TELEMETRY_OPTOUT: '1',
        DOTNET_NOLOGO: '1',
      },
    };
    const major = Number(execFileSync(dotnet, ['--version'], options).split('.')[0]);
    assert.ok(Number.isInteger(major) && major >= 8);
    const files = visibilityFixture(transitiveProgram);
    // Packing a standalone .nuspec requires a newer SDK than our C# 12 floor.
    files['Package/Package.csproj'] = sdkProject(
      '<PropertyGroup><NuspecFile>Local.TransitiveUsing.nuspec</NuspecFile></PropertyGroup>',
    );
    for (const name of Object.keys(files)) {
      if (name.endsWith('.csproj'))
        files[name] = files[name].replace('net11.0', 'net' + major + '.0');
    }
    const result = await analyze(files, '.', (dir) => {
      const run = (...args: string[]) => execFileSync(dotnet, args, { ...options, cwd: dir });
      fs.mkdirSync(path.join(dir, 'feed'));
      const buildArgs = ['--disable-build-servers', '-p:UseSharedCompilation=false'];
      run('pack', 'Package/Package.csproj', '-o', 'feed', ...buildArgs);
      run('build', 'App/App.csproj', '-m:1', ...buildArgs);
      const items = JSON.parse(run('msbuild', '-nologo', '-getItem:Using', 'App/App.csproj'));
      expect(items.Items.Using).toContainEqual(
        expect.objectContaining({
          Identity: 'Vendor.Proto',
          DefiningProjectFullPath: expect.stringMatching(
            /[/\\]buildTransitive[/\\]Local\.TransitiveUsing\.props$/,
          ),
        }),
      );
    });
    expect(callTargetsFrom(result, 'Paint', 'App/Painter.cs')).toEqual([
      ['Color', 'App/Vendor.cs'],
    ]);
  }, 120_000);

  it('refuses a bare type from a namespace the caller never imports', () => {
    expect(callTargetsFrom(plain, 'Paint', 'App/Unrelated.cs')).toEqual([]);
    expect(getResolutionOutcomes(plain)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'fallback-refused',
          filePath: 'App/Unrelated.cs',
          name: 'Color',
        }),
      ]),
    );
  });

  it('refuses the guess from a caller in the global namespace', () => {
    expect(callTargetsFrom(plain, 'Paint', 'App/GlobalNs.cs')).toEqual([]);
  });

  it('keeps the edge when the namespace is imported with `using`', () => {
    expect(callTargetsFrom(plain, 'Paint', 'App/Imported.cs')).toEqual([['Color', 'Lib/Color.cs']]);
  });

  it('keeps the edge from a namespace nested inside the type namespace', () => {
    expect(callTargetsFrom(plain, 'Paint', 'App/Nested.cs')).toEqual([['Color', 'Lib/Color.cs']]);
  });

  it('keeps the edge for a namespace-qualified construction', () => {
    expect(callTargetsFrom(plain, 'Paint', 'App/Qualified.cs')).toEqual([
      ['Color', 'Lib/Color.cs'],
    ]);
  });

  it('keeps the edge when another file declares `global using`', async () => {
    const result = await analyze({
      'Lib/Color.cs': VENDOR_COLOR,
      'GlobalUsings.cs': 'global using Vendor.Proto;\n',
      'App/Painter.cs': `namespace MyGame
{
    public class Painter
    {
        public void Paint() { var c = new Color(); }
    }
}
`,
    });
    expect(callTargetsFrom(result, 'Paint', 'App/Painter.cs')).toEqual([['Color', 'Lib/Color.cs']]);
  }, 60_000);

  it('keeps the edge when an MSBuild `<Using Include>` item imports the namespace', async () => {
    const result = await analyze({
      'Lib/Color.cs': VENDOR_COLOR,
      'App/App.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <ItemGroup>
    <Using Include="Vendor.Proto" />
  </ItemGroup>
</Project>
`,
      'App/Painter.cs': `namespace MyGame
{
    public class Painter
    {
        public void Paint() { var c = new Color(); }
    }
}
`,
    });
    expect(callTargetsFrom(result, 'Paint', 'App/Painter.cs')).toEqual([['Color', 'Lib/Color.cs']]);
  }, 60_000);

  it('ignores an MSBuild `<Using Include>` inside an XML comment', async () => {
    const result = await analyze({
      'Lib/Color.cs': VENDOR_COLOR,
      'App/App.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <ItemGroup>
    <!-- <Using Include="Vendor.Proto" /> -->
  </ItemGroup>
</Project>
`,
      'App/Painter.cs': PAINTER_IN_MYGAME,
    });
    expect(callTargetsFrom(result, 'Paint', 'App/Painter.cs')).toEqual([]);
  }, 60_000);

  it('does not treat an aliased MSBuild `<Using Alias>` as a namespace import', async () => {
    const result = await analyze({
      'Lib/Color.cs': VENDOR_COLOR,
      'App/App.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <ItemGroup>
    <Using Include="Vendor.Proto" Alias="VP" />
  </ItemGroup>
</Project>
`,
      'App/GlobalUsings.cs': 'global using Proto = Vendor.Proto;\n',
      'App/Painter.cs': PAINTER_IN_MYGAME,
    });
    expect(callTargetsFrom(result, 'Paint', 'App/Painter.cs')).toEqual([]);
  }, 60_000);

  it('scopes a `global using` to the project that declares it', async () => {
    const result = await analyze({
      'Lib/Color.cs': VENDOR_COLOR,
      'A/A.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n',
      'A/GlobalUsings.cs': 'global using Vendor.Proto;\n',
      'A/Painter.cs': PAINTER_IN_MYGAME,
      'B/B.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n',
      'B/Painter.cs': PAINTER_IN_MYGAME,
    });
    expect(callTargetsFrom(result, 'Paint', 'A/Painter.cs')).toEqual([['Color', 'Lib/Color.cs']]);
    expect(callTargetsFrom(result, 'Paint', 'B/Painter.cs')).toEqual([]);
  }, 60_000);

  it('applies a `Directory.Build.props` `<Using>` to every project below it', async () => {
    const result = await analyze({
      'Lib/Color.cs': VENDOR_COLOR,
      'src/Directory.Build.props': `<Project>
  <ItemGroup><Using Include="Vendor.Proto" /></ItemGroup>
</Project>
`,
      'src/B/B.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n',
      'src/B/Painter.cs': PAINTER_IN_MYGAME,
      'other/C.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n',
      'other/Painter.cs': PAINTER_IN_MYGAME,
    });
    expect(callTargetsFrom(result, 'Paint', 'src/B/Painter.cs')).toEqual([
      ['Color', 'Lib/Color.cs'],
    ]);
    expect(callTargetsFrom(result, 'Paint', 'other/Painter.cs')).toEqual([]);
  }, 60_000);
});

const PAINTER_IN_MYGAME = `namespace MyGame
{
    public class Painter
    {
        public void Paint() { var c = new Color(); }
    }
}
`;

describe('C# global-name fallback: using and namespace scoping', () => {
  let repoDir: string;
  let result: PipelineResult;
  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-csharp-fallback-scope-'));
    writeFixtureRepo(repoDir, {
      // `Vendor.Tools` is a declared namespace holding `Gadget`.
      'Lib/Gadget.cs': 'namespace Vendor.Tools { public class Gadget { public Gadget() { } } }\n',
      'App/RelativeElsewhere.cs': `namespace Game
{
    using Tools;

    public class RelativeElsewhere
    {
        public void Build() { var g = new Gadget(); }
    }
}
`,
      'App/RelativeInside.cs': `namespace Vendor.App
{
    using Tools;

    public class RelativeInside
    {
        public void Build() { var g = new Gadget(); }
    }
}
`,
      'App/TwoNamespaces.cs': `namespace Vendor.Tools.Extra
{
    public class Helper { }
}

namespace Game
{
    public class Caller
    {
        public void Build() { var g = new Gadget(); }
    }
}
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {});
  }, 60_000);
  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('resolves a relative using against the site namespace, not any suffix', () => {
    expect(callTargetsFrom(result, 'Build', 'App/RelativeElsewhere.cs')).toEqual([]);
    expect(callTargetsFrom(result, 'Build', 'App/RelativeInside.cs')).toEqual([
      ['Gadget', 'Lib/Gadget.cs'],
    ]);
  });

  it('uses the namespace enclosing the call site, not every namespace in the file', () => {
    expect(callTargetsFrom(result, 'Build', 'App/TwoNamespaces.cs')).toEqual([]);
  });
});
