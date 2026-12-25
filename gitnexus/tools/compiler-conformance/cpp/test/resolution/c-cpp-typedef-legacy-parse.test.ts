import { describe, expect, it } from '../../../support/fixtures.js';
import { parseFilesWithWorkers } from '../../../support/worker.js';

const parseNodes = async (path: string, content: string) => {
  const { graph } = await parseFilesWithWorkers([{ path, content }]);
  return graph.nodes;
};

describe('C/C++ legacy parse typedef captures', () => {
  it('emits the concrete owner and each secondary typedef, including indirect names', async () => {
    const nodes = await parseNodes(
      'types.cpp',
      `typedef struct { int x; } A, B;
       typedef union { int code; } *Ptr, U, Copy, &Ref;
       typedef A **Double, *const& Stable, *List;
       typedef A (*Factory)();
       typedef struct Tagged { int x; } Tagged, Different;`,
    );
    const types = nodes
      .filter((node) => ['Struct', 'Union', 'Typedef'].includes(node.label))
      .map((node) => [node.properties.name, node.label])
      .sort();
    expect(types).toEqual([
      ['A', 'Struct'],
      ['B', 'Typedef'],
      ['Copy', 'Typedef'],
      ['Different', 'Typedef'],
      ['Double', 'Typedef'],
      ['List', 'Typedef'],
      ['Ptr', 'Typedef'],
      ['Ref', 'Typedef'],
      ['Stable', 'Typedef'],
      ['Tagged', 'Struct'],
      ['U', 'Union'],
    ]);
  });

  it('emits one concrete C++ symbol for anonymous typedef structs and enums', async () => {
    const nodes = await parseNodes(
      'include/types.cpp',
      'typedef struct { int x; int y; } Point;\ntypedef enum { Red, Green } Color;\n',
    );

    expect(
      nodes.filter((node) => node.label === 'Struct' && node.id.endsWith(':Point')),
    ).toHaveLength(1);
    expect(
      nodes.filter((node) => node.label === 'Enum' && node.id.endsWith(':Color')),
    ).toHaveLength(1);
    expect(
      nodes.filter((node) => node.label === 'Typedef' && node.id.endsWith(':Point')),
    ).toHaveLength(0);
    expect(
      nodes.filter((node) => node.label === 'Typedef' && node.id.endsWith(':Color')),
    ).toHaveLength(0);
  });
});
