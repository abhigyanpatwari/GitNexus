import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from 'gitnexus-shared';
import { optionalGrammarGate } from '../helpers/optional-grammar.js';
import { parseFilesWithWorkers } from '../helpers/worker-parse.js';

const skipSwift = optionalGrammarGate(SupportedLanguages.Swift).skip;
const skipKotlin = optionalGrammarGate(SupportedLanguages.Kotlin).skip;

const describeSwift = describe.skipIf(skipSwift);

type Graph = Awaited<ReturnType<typeof parseFilesWithWorkers>>['graph'];

const CLASS_LIKE = new Set(['Class', 'Struct', 'Interface', 'Enum', 'Record']);

function nodesNamed(graph: Graph, filePath: string, name: string, classLike: boolean) {
  const ids: string[] = [];
  graph.forEachNode((node) => {
    if (node.properties.filePath !== filePath || node.properties.name !== name) return;
    if (CLASS_LIKE.has(node.label) !== classLike) return;
    ids.push(node.id);
  });
  return ids.sort();
}

function memberOwners(graph: Graph, memberIds: readonly string[]) {
  const targets = new Set(memberIds);
  return graph.relationships
    .filter((edge) => edge.type === 'HAS_METHOD' && targets.has(edge.targetId))
    .map((edge) => edge.sourceId)
    .sort();
}

const CASES = [
  {
    language: 'TypeScript (control)',
    path: 'forms.ts',
    inner: 'Meta',
    member: 'clean',
    content:
      'class UserForm { make() { class Meta { clean() { return 1; } } return Meta; } }\n' +
      'class PostForm { make() { class Meta { clean() { return 2; } } return Meta; } }\n',
  },
  {
    language: 'Python',
    path: 'forms.py',
    inner: 'Meta',
    member: 'clean',
    content:
      'class UserForm:\n' +
      '    class Meta:\n' +
      '        def clean(self):\n' +
      '            return 1\n' +
      '\n' +
      'class PostForm:\n' +
      '    class Meta:\n' +
      '        def clean(self):\n' +
      '            return 2\n',
  },
  {
    language: 'Swift',
    skip: skipSwift,
    path: 'S.swift',
    inner: 'Inner',
    member: 'foo',
    content:
      'struct A {\n  struct Inner {\n    func foo() -> Int { return 1 }\n  }\n}\n' +
      'struct B {\n  struct Inner {\n    func foo() -> Int { return 2 }\n  }\n}\n',
  },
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
  {
    language: 'Kotlin',
    skip: skipKotlin,
    path: 'K.kt',
    inner: 'Inner',
    member: 'foo',
    content:
      'package app\n' +
      'class A { class Inner { fun foo(): Int = 1 } }\n' +
      'class B { class Inner { fun foo(): Int = 2 } }\n',
  },
] as const;

describe('same-tail nested types keep distinct node ids (#4188)', () => {
  for (const testCase of CASES) {
    const test = it.skipIf('skip' in testCase && testCase.skip);
    test(`${testCase.language}: two nested ${testCase.inner} types and their ${testCase.member} members stay distinct`, async () => {
      const { graph } = await parseFilesWithWorkers([
        { path: testCase.path, content: testCase.content },
      ]);

      const innerIds = nodesNamed(graph, testCase.path, testCase.inner, true);
      expect(innerIds, `nested ${testCase.inner} nodes`).toHaveLength(2);

      const memberIds = nodesNamed(graph, testCase.path, testCase.member, false);
      expect(memberIds, `${testCase.member} member nodes`).toHaveLength(2);

      const owners = memberOwners(graph, memberIds);
      expect(owners).toEqual(innerIds);
      for (const owner of owners) expect(graph.getNode(owner)).toBeDefined();
    });
  }

  it('top-level types keep their simple ids in Python and Swift', async () => {
    const files = [
      { path: 'solo.py', content: 'class Solo:\n    def run(self):\n        pass\n', skip: false },
      { path: 'Solo.swift', content: 'class Solo {\n  func run() {}\n}\n', skip: skipSwift },
    ].filter((file) => !file.skip);
    const { graph } = await parseFilesWithWorkers(
      files.map(({ path, content }) => ({ path, content })),
    );
    for (const { path } of files) expect(graph.getNode(`Class:${path}:Solo`)).toBeDefined();
  });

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

describeSwift('Swift extensions keep their type identity', () => {
  const extension = 'extension Outer.Inner {\n  func extra() {}\n}\n';
  for (const [kind, label] of [
    ['class', 'Class'],
    ['struct', 'Struct'],
  ] as const) {
    const declaration = `class Outer {\n  ${kind} Inner {\n    func own() {}\n  }\n}\n`;
    it.each([
      { order: 'before', content: extension + declaration, startLine: 4 },
      { order: 'after', content: declaration + extension, startLine: 1 },
    ])(
      `Swift extension $order its ${kind} preserves the declaration and both owners`,
      async ({ content, startLine }) => {
        const { graph } = await parseFilesWithWorkers([{ path: 'M.swift', content }]);
        const id = `${label}:M.swift:Outer.Inner`;
        expect(graph.getNode(id)?.properties).toMatchObject({ startLine, endLine: startLine + 2 });
        expect(
          graph.nodes
            .filter((node) => node.properties.qualifiedName === 'Outer.Inner')
            .map((node) => node.id),
        ).toEqual([id]);
        for (const name of ['extra', 'own']) {
          const memberIds = nodesNamed(graph, 'M.swift', name, false);
          expect(memberIds).toHaveLength(1);
          expect(memberOwners(graph, memberIds)).toEqual([id]);
        }
      },
    );
  }

  it('Swift keeps an extension owner when its type is declared outside the file', async () => {
    const { graph } = await parseFilesWithWorkers([{ path: 'M.swift', content: extension }]);
    const id = 'Class:M.swift:Outer.Inner';
    expect(graph.getNode(id)?.properties).toMatchObject({ startLine: 0, endLine: 2 });
    expect(memberOwners(graph, nodesNamed(graph, 'M.swift', 'extra', false))).toEqual([id]);
  });
});

describeSwift('Swift extension lookup uses nominal type components', () => {
  it.each([
    ['Outer /* qualifier */ . Inner', 'Inner', 'Outer.Inner'],
    ['`Outer`.`Inner`', 'Inner', 'Outer.Inner'],
    ['Outer.Inner', '`Inner`', 'Outer.`Inner`'],
  ])('links %s to its declaration and preserves its source span', async (target, spelling, id) => {
    const content = `extension ${target} { func extra() {} }\nstruct Outer {\n struct ${spelling} { func own() {} }\n}`;
    const { graph } = await parseFilesWithWorkers([{ path: 'M.swift', content }]);
    const type = `Struct:M.swift:${id}`;
    expect(graph.getNode(type)?.properties.startLine).toBe(2);
    for (const name of ['extra', 'own']) {
      expect(memberOwners(graph, nodesNamed(graph, 'M.swift', name, false))).toEqual([type]);
    }
  });
});

describeSwift('Swift file-level extensions resolve visible nominal declarations', () => {
  it.each([
    ['Target', 'class Target {}\nfunc shadow() { struct Target {} }\n'],
    [
      'Outer.Inner',
      'class Outer { class Inner {} }\nfunc shadow() { struct Outer { struct Inner {} } }\n',
    ],
  ])('keeps an extension of %s off a function-local type', async (name, declarations) => {
    const content = declarations + `extension ${name} { func extra() {} }\n`;
    const { graph } = await parseFilesWithWorkers([{ path: 'M.swift', content }]);
    expect(memberOwners(graph, nodesNamed(graph, 'M.swift', 'extra', false))).toEqual([
      `Class:M.swift:${name}`,
    ]);
  });
});
