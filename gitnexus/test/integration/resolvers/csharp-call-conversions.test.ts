import { describe, expect, it } from 'vitest';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { getNodesByLabel, getRelationships, useFixture } from './helpers.js';

import type { PipelineResult } from '../../../src/types/pipeline.js';

const describeCsharp = describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp));

function callTargets(result: PipelineResult, caller: string, method: string): string[] {
  const declarations = getNodesByLabel(result, 'Method');
  expect(declarations).toContain(caller);
  expect(declarations).toContain(method);
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.target === method)
    .map((edge) => edge.rel.targetId);
}

const project = (output: string, references = '') =>
  `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework><OutputType>${output}</OutputType></PropertyGroup>${references}</Project>`;
const reference = '<ItemGroup><ProjectReference Include="../Models/Models.csproj"/></ItemGroup>';
const projects = {
  'Models/Models.csproj': project('Library'),
  'App/App.csproj': project('Exe', reference),
  'Other/Other.csproj': project('Library', reference),
  'App/Imports.cs': `global using Enabled;
global using static StaticOnly.Ext;
`,
  'App/Program.cs': `using Model;
namespace App;
public class Program {
    public static string GlobalCall(S s) => s.Reach();
    public static string GlobalStatic(S s) => s.Ping();
    public static void Main() => System.Console.WriteLine(GlobalCall(new S()) + " " + GlobalStatic(new S()));
}
`,
  'Models/Types.cs': `namespace Model { public class S { } }
namespace Enabled { public static class Ext { public static string Reach(this Model.S s) => "global"; } }
namespace StaticOnly { public static class Ext { public static string Ping(this Model.S s) => "static"; } }
`,
  'Other/Isolated.cs': `using Model;
namespace Other;
public class Isolated {
    public static string Leaked(S s) => s.Reach();
    public static string LeakedStatic(S s) => s.Ping();
}
`,
};

describeCsharp('global extension imports in one compilation', () => {
  const result = useFixture('csharp-global-extension-imports', projects);
  it.each([
    ['GlobalCall', 'Reach', 'Enabled.Ext.Reach#1'],
    ['GlobalStatic', 'Ping', 'StaticOnly.Ext.Ping#1'],
    ['Leaked', 'Reach', undefined],
    ['LeakedStatic', 'Ping', undefined],
  ] as const)('%s follows its project imports', (caller, method, expected) => {
    expect(callTargets(result(), caller, method)).toEqual(
      expected ? ['Method:Models/Types.cs:' + expected] : [],
    );
  });
});
