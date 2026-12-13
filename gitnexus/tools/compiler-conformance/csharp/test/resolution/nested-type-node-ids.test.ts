import {
  registerNestedTypes,
  nodesNamed,
  memberOwners,
} from '../../../../../test/helpers/nested-type-identity.js';
import { describe, expect, it } from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { parseFilesWithWorkers } from '../../../support/worker.js';

const skipKotlin = !isLanguageAvailable(SupportedLanguages.Kotlin);
const CASES = [
  {
    language: 'C#',
    path: 'C.cs',
    inner: 'Inner',
    member: 'Foo',
    content:
      'namespace App;\n' +
      'public class A { public class Inner { public int Foo() { return 1; } } }\n' +
      'public class B { public class Inner { public int Foo() { return 2; } } }\n',
  },
] as const;

describe('same-tail nested types keep distinct node ids (#4188)', () => {
  registerNestedTypes(
    {
      expect,
      register({ title, run, skip }) {
        if (skip) it.skipIf(true)(title, run);
        else it(title, run);
      },
    },
    parseFilesWithWorkers,
    CASES,
  );
  it('only colliding names are qualified in C# and Kotlin', async () => {
    const fixtures = [
      {
        path: 'Mixed.cs',
        skip: false,
        content:
          'namespace App;\n' +
          'public class A { public class Inner { public void Run() {} } }\n' +
          'public class B { public class Inner { public void Run() {} } public void Go() {} }\n',
        package: 'App',
        method: 'Go',
      },
      {
        path: 'Mixed.kt',
        skip: skipKotlin,
        content:
          'package app\n' +
          'class A { class Inner { fun run() {} } }\n' +
          'class B { class Inner { fun run() {} }\n  fun go() {} }\n',
        package: 'app',
        method: 'go',
      },
    ].filter((fixture) => !fixture.skip);
    const { graph } = await parseFilesWithWorkers(
      fixtures.map(({ path, content }) => ({ path, content })),
    );
    for (const fixture of fixtures) {
      const { path } = fixture;
      expect(graph.getNode(`Class:${path}:A`)).toBeDefined();
      expect(graph.getNode(`Class:${path}:B`)).toBeDefined();
      expect(graph.getNode(`Method:${path}:B.${fixture.method}#0`)).toBeDefined();
      expect(nodesNamed(graph, path, 'Inner', true)).toEqual([
        `Class:${path}:${fixture.package}.A.Inner`,
        `Class:${path}:${fixture.package}.B.Inner`,
      ]);
    }
  });
});

describe('same-owner declarations keep their type identity', () => {
  it('C# partial declarations preserve the class and existing method IDs', async () => {
    const first = 'namespace App;\npublic partial class Widget { public void Paint() {} }\n';
    for (const content of [
      first,
      first + 'public partial class Widget { public void Save() {} }',
    ]) {
      const { graph } = await parseFilesWithWorkers([{ path: 'M.cs', content }]);
      expect(nodesNamed(graph, 'M.cs', 'Widget', true)).toEqual(['Class:M.cs:Widget']);
      const paint = nodesNamed(graph, 'M.cs', 'Paint', false);
      expect(paint).toEqual(['Method:M.cs:Widget.Paint#0']);
      expect(memberOwners(graph, paint)).toEqual(['Class:M.cs:Widget']);
    }
  });
});
