import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ParsedFile } from 'gitnexus-shared';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { csharpProvider } from '../../../../src/core/ingestion/languages/csharp.js';
import { populateClassOwnedMembers } from '../../../../src/core/ingestion/scope-resolution/scope/walkers.js';
import {
  populateCsharpNamespacePrefixes,
  resolveCsharpQualifiedConstructor,
} from '../../../../src/core/ingestion/languages/csharp/qualified-type-names.js';
import { loadCsharpResolutionConfig } from '../../../../src/core/ingestion/languages/csharp/resolution-config.js';

const CAP = 4 * 1024 * 1024;
const oversized = (kind: 'Exe' | 'Library') =>
  `<Project Sdk="Microsoft.NET.Sdk">\n<!--${'x'.repeat(CAP + 64)}-->\n  <PropertyGroup>\n    <OutputType>${kind}</OutputType>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n`;
const readable = (kind: 'Exe' | 'Library', extra = '') =>
  `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <OutputType>${kind}</OutputType>\n    <TargetFramework>net11.0</TargetFramework>\n  </PropertyGroup>\n${extra}\n</Project>\n`;
const widget = (file: string) =>
  `namespace Lib { public class Widget { public string Origin = "${file}"; public Widget(int id) {} } }`;
const probe = `public static class Probe { public static string Bound() => new Lib.Widget(1).Origin; }`;

function parse(src: string, filePath: string): ParsedFile {
  const parsed = extractParsedFile(csharpProvider, src, filePath);
  if (parsed === undefined) throw new Error(`extractParsedFile returned undefined for ${filePath}`);
  populateClassOwnedMembers(parsed);
  populateCsharpNamespacePrefixes(parsed);
  return parsed;
}

function classScope(parsed: ParsedFile, name: string) {
  const scope = parsed.scopes.find(
    (candidate) =>
      candidate.kind === 'Class' &&
      candidate.ownedDefs.some((def) => def.type === 'Class' && def.qualifiedName === name),
  );
  if (scope === undefined) throw new Error(`class scope ${name} not found`);
  return scope.id;
}

const id = (project: string) => (process.platform === 'win32' ? project.toLowerCase() : project);
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function lookup(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-csharp-unreadable-'));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) {
    const full = path.join(root, name);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, text);
  }
  const config = await loadCsharpResolutionConfig(root);
  const parsedFiles = Object.entries(files)
    .filter(([name]) => name.endsWith('.cs'))
    .map(([name, text]) => parse(text, name));
  const caller = parsedFiles.find((file) => file.filePath === 'P1/Probe.cs');
  if (!caller) throw new Error('missing P1/Probe.cs');
  return {
    config,
    result: resolveCsharpQualifiedConstructor({
      callerParsed: caller,
      callerScope: classScope(caller, 'Probe'),
      workspaceParsedFiles: parsedFiles,
      rawQualifiedName: 'Lib.Widget',
      resolutionConfig: config,
    }),
  };
}

function boundFile(result: ReturnType<typeof resolveCsharpQualifiedConstructor>) {
  if (!result || !Array.isArray(result)) return result;
  return result.flat().map((def) => def.filePath);
}

describe('C# qualified constructors when project files cannot be read', () => {
  it('keeps the same-project Widget when both oversized projects declare it', async () => {
    const { result } = await lookup({
      'P1/P1.csproj': oversized('Exe'),
      'P1/Widget.cs': widget('P1/Widget.cs'),
      'P1/Probe.cs': probe,
      'P2/P2.csproj': oversized('Library'),
      'P2/Widget.cs': widget('P2/Widget.cs'),
    });
    expect(result).toEqual([]);
  });

  it('does not bind a Widget declared only by an unrelated oversized project', async () => {
    const { result } = await lookup({
      'P1/P1.csproj': oversized('Exe'),
      'P1/Probe.cs': probe,
      'P2/P2.csproj': oversized('Library'),
      'P2/Widget.cs': widget('P2/Widget.cs'),
    });
    expect(result).toEqual([]);
  });

  it('keeps a readable same-project Widget beside an omitted project file', async () => {
    const { result } = await lookup({
      'P1/P1.csproj': readable('Exe'),
      'P1/Widget.cs': widget('P1/Widget.cs'),
      'P1/Probe.cs': probe,
      'P2/P2.csproj': oversized('Library'),
      'P2/Widget.cs': widget('P2/Widget.cs'),
    });
    expect(boundFile(result)).toEqual(['P1/Widget.cs']);
  });

  it('keeps a readable same-project Widget when a referenced project file is omitted', async () => {
    const { result } = await lookup({
      'P1/P1.csproj': readable(
        'Exe',
        '<ItemGroup><ProjectReference Include="../P2/P2.csproj" /></ItemGroup>',
      ),
      'P1/Widget.cs': widget('P1/Widget.cs'),
      'P1/Probe.cs': probe,
      'P2/P2.csproj': oversized('Library'),
    });
    expect(boundFile(result)).toEqual(['P1/Widget.cs']);
  });

  it('does not bind a Widget whose only declaration is in an omitted referenced project', async () => {
    const { result } = await lookup({
      'P1/P1.csproj': readable(
        'Exe',
        '<ItemGroup><ProjectReference Include="../P2/P2.csproj" /></ItemGroup>',
      ),
      'P1/Probe.cs': probe,
      'P2/P2.csproj': oversized('Library'),
      'P2/Widget.cs': widget('P2/Widget.cs'),
    });
    expect(result).toEqual([]);
  });

  it('binds the referenced Widget when Directory.Build.props leaves the local copy out', async () => {
    const files = {
      'App/Directory.Build.props': `<Project>
  <PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>
  <ItemGroup>
    <Compile Include="$(MSBuildProjectDirectory)/Probe.cs" />
    <Compile Include="$(MSBuildProjectDirectory)/Program.cs" />
  </ItemGroup>
</Project>`,
      'App/App.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net11.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup>
</Project>`,
      'App/Skipped.cs': widget('App/Skipped.cs'),
      'App/Probe.cs': probe,
      'App/Program.cs': 'public static class Program { public static void Main() {} }',
      'Lib/Lib.csproj': readable('Library'),
      'Lib/Widget.cs': widget('Lib/Widget.cs'),
    };
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-csharp-unreadable-'));
    dirs.push(root);
    for (const [name, text] of Object.entries(files)) {
      const full = path.join(root, name);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, text);
    }
    const config = await loadCsharpResolutionConfig(root);
    expect(config.constructorProjects?.owners('App/Skipped.cs')).toEqual([]);
    expect(config.constructorProjects?.owners('App/Probe.cs')).toEqual([id('App/App.csproj')]);
    expect(config.constructorProjects?.owners('Lib/Widget.cs')).toEqual([id('Lib/Lib.csproj')]);
    const parsedFiles = Object.entries(files)
      .filter(([name]) => name.endsWith('.cs'))
      .map(([name, text]) => parse(text, name));
    const caller = parsedFiles.find((file) => file.filePath === 'App/Probe.cs')!;
    const result = resolveCsharpQualifiedConstructor({
      callerParsed: caller,
      callerScope: classScope(caller, 'Probe'),
      workspaceParsedFiles: parsedFiles,
      rawQualifiedName: 'Lib.Widget',
      resolutionConfig: config,
    });
    expect(boundFile(result)).toEqual(['Lib/Widget.cs']);
  });

  it('owns the project-local file when Directory.Build.props includes a nested relative Compile path', async () => {
    const files = {
      'App/Directory.Build.props': `<Project>
  <PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>
  <ItemGroup>
    <Compile Include="Probe.cs" />
  </ItemGroup>
</Project>`,
      'App/App.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net11.0</TargetFramework>
  </PropertyGroup>
</Project>`,
      'App/Probe.cs': probe,
      'Probe.cs': probe,
    };
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-csharp-unreadable-'));
    dirs.push(root);
    for (const [name, text] of Object.entries(files)) {
      const full = path.join(root, name);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, text);
    }
    const config = await loadCsharpResolutionConfig(root);
    expect(config.constructorProjects?.opaque).toBe(false);
    expect(config.constructorProjects?.owners('App/Probe.cs')).toEqual([id('App/App.csproj')]);
    expect(config.constructorProjects?.owners('Probe.cs')).toEqual([]);
  });

  it('keeps SDK defaults when a nearer empty props file hides a farther Compile props file', async () => {
    const files = {
      'P/P.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net11.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup>
</Project>`,
      'P/Directory.Build.props': '<Project/>',
      'P/Skipped.cs': widget('P/Skipped.cs'),
      'P/Probe.cs': probe,
      'Lib/Lib.csproj': readable('Library'),
      'Lib/Widget.cs': widget('Lib/Widget.cs'),
      'Directory.Build.props': `<Project>
  <PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>
  <ItemGroup>
    <Compile Include="RootOnly.cs" />
  </ItemGroup>
</Project>`,
      'RootOnly.cs': 'public class RootOnly {}',
    };
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-csharp-unreadable-'));
    dirs.push(root);
    for (const [name, text] of Object.entries(files)) {
      const full = path.join(root, name);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, text);
    }
    const config = await loadCsharpResolutionConfig(root);
    expect(config.constructorProjects?.opaque).toBe(false);
    expect(config.constructorProjects?.owners('P/Skipped.cs')).toEqual(
      expect.arrayContaining([id('P/P.csproj')]),
    );
    const parsedFiles = Object.entries(files)
      .filter(([name]) => name.endsWith('.cs'))
      .map(([name, text]) => parse(text, name));
    const caller = parsedFiles.find((file) => file.filePath === 'P/Probe.cs')!;
    const result = resolveCsharpQualifiedConstructor({
      callerParsed: caller,
      callerScope: classScope(caller, 'Probe'),
      workspaceParsedFiles: parsedFiles,
      rawQualifiedName: 'Lib.Widget',
      resolutionConfig: config,
    });
    expect(boundFile(result)).toEqual(['P/Skipped.cs']);
  });

  it('owns a root project file included through $(MSBuildProjectDirectory) in Directory.Build.props', async () => {
    const files = {
      'Directory.Build.props': `<Project>
  <PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup>
  <ItemGroup>
    <Compile Include="$(MSBuildProjectDirectory)/Probe.cs" />
  </ItemGroup>
</Project>`,
      'App.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net11.0</TargetFramework>
  </PropertyGroup>
</Project>`,
      'Probe.cs': probe,
    };
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-csharp-unreadable-'));
    dirs.push(root);
    for (const [name, text] of Object.entries(files)) {
      const full = path.join(root, name);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, text);
    }
    const config = await loadCsharpResolutionConfig(root);
    expect(config.constructorProjects?.opaque).toBe(false);
    expect(config.constructorProjects?.owners('Probe.cs')).toEqual([id('App.csproj')]);
  });

  it('does not bind another project Widget when the caller project is readable and unreferenced', async () => {
    const { result } = await lookup({
      'P1/P1.csproj': readable('Exe'),
      'P1/Probe.cs': probe,
      'P2/P2.csproj': oversized('Library'),
      'P2/Widget.cs': widget('P2/Widget.cs'),
    });
    expect(result).toEqual([]);
  });

  it('keeps response-file uncertainty after evaluating Directory.Build.props', async () => {
    const files = {
      'app.csproj': readable('Exe'),
      'Directory.Build.props': `<Project>
  <ItemGroup><Compile Remove="Local.cs" /></ItemGroup>
</Project>`,
      'Directory.Build.rsp': '/p:EnableDefaultCompileItems=false\n',
      'Local.cs': 'public class Local {}',
      'Other.cs': 'public class Other {}',
    };
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-csharp-unreadable-'));
    dirs.push(root);
    for (const [name, text] of Object.entries(files)) {
      await fs.writeFile(path.join(root, name), text);
    }
    const config = await loadCsharpResolutionConfig(root);
    expect(config.constructorProjects?.inputsUnknown?.(id('app.csproj'))).toBe(true);
  });
});
