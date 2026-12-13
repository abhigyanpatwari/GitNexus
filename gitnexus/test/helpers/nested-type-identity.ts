import type { parseFilesWithWorkers } from './worker-parse.js';
import type { ResolutionTests } from './resolution-matrix.js';
type Graph = Awaited<ReturnType<typeof parseFilesWithWorkers>>['graph'];

const CLASS_LIKE = new Set(['Class', 'Struct', 'Interface', 'Enum', 'Record']);

export function nodesNamed(graph: Graph, filePath: string, name: string, classLike: boolean) {
  const ids: string[] = [];
  graph.forEachNode((node) => {
    if (node.properties.filePath !== filePath || node.properties.name !== name) return;
    if (CLASS_LIKE.has(node.label) !== classLike) return;
    ids.push(node.id);
  });
  return ids.sort();
}

export function memberOwners(graph: Graph, memberIds: readonly string[]) {
  const targets = new Set(memberIds);
  return graph.relationships
    .filter((edge) => edge.type === 'HAS_METHOD' && targets.has(edge.targetId))
    .map((edge) => edge.sourceId)
    .sort();
}

interface NestedTypeCase {
  language: string;
  path: string;
  member: string;
  inner: string;
  content: string;
  skip?: boolean;
}

export function registerNestedTypes(
  { register, expect }: Pick<ResolutionTests, 'register' | 'expect'>,
  parseFilesWithWorkers: typeof import('./worker-parse.js').parseFilesWithWorkers,
  CASES: readonly NestedTypeCase[],
) {
  for (const testCase of CASES) {
    register({
      skip: testCase.skip,
      title: `${testCase.language}: two nested ${testCase.inner} types and their ${testCase.member} members stay distinct`,
      async run() {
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
      },
    });
  }
}
