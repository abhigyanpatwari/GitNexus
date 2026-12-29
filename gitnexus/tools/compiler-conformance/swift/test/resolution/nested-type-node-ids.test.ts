import {
  registerNestedTypes,
  nodesNamed,
  memberOwners,
} from '../../../../../test/helpers/nested-type-identity.js';
import { describe, expect, it } from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { parseFilesWithWorkers } from '../../../support/worker.js';

const skipSwift = !isLanguageAvailable(SupportedLanguages.Swift);
const describeSwift = describe.skipIf(skipSwift);
const CASES = [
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
