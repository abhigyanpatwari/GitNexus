import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

const project =
  '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup><ItemGroup><Compile Include="../Shared/Calls.cs" /></ItemGroup></Project>';
const types = (side: string) => `namespace Library;
public static class Shelf {
    public class Pick {
        public string Value;
        public Pick(string text) { Value = "${side}:string"; }
        public Pick(int number) { Value = "${side}:int"; }
    }
    public class Empty {}
}`;

describe('source names and executable targets of imported constructors', () => {
  const bindings = new Map<string, { status: string; basis: string; targets: string[] }>();
  const result = useFixture(
    'constructor-bindings',
    {
      'Left/Left.csproj': project,
      'Right/Right.csproj': project,
      'Left/Types.cs': types('Left'),
      'Right/Types.cs': types('Right'),
      'Left/Single.cs': `using static Library.Shelf;
public class Single {
    public static object Imported() => new Pick("s");
    public static object Qualified() => new Library.Shelf.Pick(1);
    public static object Implicit() => new Empty();
}`,
      'Left/Ordinary.cs': `public class Ordinary {
    public static object Exact() => new Library.Shelf.Pick(1);
    public static object Wrong() => new Library.Shelf.Pick(true);
}`,
      'Shared/Calls.cs': `namespace Imported {
    using static Library.Shelf;
    public class Calls { public static string Both() => new Pick("shared").Value; }
}
public class Legacy { public static string Both() => new Library.Shelf.Pick(1).Value; }`,
    },
    {
      workerPoolSize: 1,
      skipGraphPhases: true,
      onScopeResolved({ parsedFiles, indexes, referenceBindings }) {
        for (const file of parsedFiles) {
          for (const site of file.referenceSites) {
            if (site.callForm !== 'constructor') continue;
            const binding = referenceBindings.get(site);
            if (!binding) continue;
            const targets = binding.targetDefIds
              .map((id) => {
                const def = indexes.defs.get(id);
                return `${def?.filePath}:${def?.type}:${def?.qualifiedName}`;
              })
              .sort((left, right) => left.localeCompare(right));
            bindings.set(`${file.filePath}:${site.atRange.startLine}`, {
              status: binding.status,
              basis: binding.basis,
              targets,
            });
          }
        }
      },
    },
  );

  it.each([
    ['Left/Single.cs:3', 'resolved', ['Left/Types.cs:Class:Shelf.Pick']],
    ['Left/Single.cs:4', 'resolved', ['Left/Types.cs:Class:Shelf.Pick']],
    ['Left/Single.cs:5', 'resolved', ['Left/Types.cs:Class:Shelf.Empty']],
    [
      'Shared/Calls.cs:3',
      'ambiguous',
      ['Left/Types.cs:Class:Shelf.Pick', 'Right/Types.cs:Class:Shelf.Pick'],
    ],
    [
      'Shared/Calls.cs:5',
      'ambiguous',
      ['Left/Types.cs:Class:Shelf.Pick', 'Right/Types.cs:Class:Shelf.Pick'],
    ],
  ] as const)('records the written type at %s across its compilations', (site, status, targets) => {
    expect(bindings.get(site)).toEqual({ status, basis: 'construction', targets });
  });

  it.each([
    ['Method:Shared/Calls.cs:Calls.Both#0', 'string', ['Left', 'Right']],
    ['Method:Shared/Calls.cs:Legacy.Both#0', 'int', ['Left', 'Right']],
    ['Method:Left/Ordinary.cs:Ordinary.Exact#0', 'int', ['Left']],
  ] as const)(
    'links the overload selected by each compilation of %s',
    (caller, parameter, projects) => {
      const targets = getRelationships(result(), 'CALLS')
        .filter(({ rel }) => rel.sourceId === caller)
        .map(({ rel }) => rel.targetId)
        .sort((left, right) => left.localeCompare(right));
      expect(targets).toEqual(
        projects.map((project) => `Constructor:${project}/Types.cs:Pick.Pick#1~${parameter}`),
      );
    },
  );

  it('refuses a qualified nested construction with no conversion from bool', () => {
    const callerId = 'Method:Left/Ordinary.cs:Ordinary.Wrong#0';
    expect(
      getRelationships(result(), 'CALLS').filter(({ rel }) => rel.sourceId === callerId),
    ).toEqual([]);
    expect(result().resolutionOutcomes).toContainEqual(
      expect.objectContaining({
        kind: 'suppressed',
        callerId,
        name: 'Pick',
        detail: 'constructor argument types',
      }),
    );
  });
});
