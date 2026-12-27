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
       typedef enum Color { Red } *ColorPtr, Shade, &ColorRef;
       typedef enum { Blue } *HuePtr, Hue, Tint, &HueRef;
       typedef A **Double, *const& Stable, *List;
       typedef A (*Factory)(), (*Array)[3];
       typedef struct Tagged { int x; } Tagged, Different;`,
    );
    const types = nodes
      .filter((node) => ['Struct', 'Union', 'Enum', 'Typedef'].includes(node.label))
      .map((node) => [node.properties.name, node.label])
      .sort();
    expect(types).toEqual([
      ['A', 'Struct'],
      ['Array', 'Typedef'],
      ['B', 'Typedef'],
      ['Color', 'Enum'],
      ['ColorPtr', 'Typedef'],
      ['ColorRef', 'Typedef'],
      ['Copy', 'Typedef'],
      ['Different', 'Typedef'],
      ['Double', 'Typedef'],
      ['Factory', 'Typedef'],
      ['Hue', 'Enum'],
      ['HuePtr', 'Typedef'],
      ['HueRef', 'Typedef'],
      ['List', 'Typedef'],
      ['Ptr', 'Typedef'],
      ['Ref', 'Typedef'],
      ['Shade', 'Typedef'],
      ['Stable', 'Typedef'],
      ['Tagged', 'Struct'],
      ['Tint', 'Typedef'],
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
