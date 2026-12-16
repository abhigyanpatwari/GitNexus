import { describe, expect, it } from '../../../support/fixtures.js';
import { parseFilesWithWorkers } from '../../../support/worker.js';

const parseNodes = async (path: string, content: string) => {
  const { graph } = await parseFilesWithWorkers([{ path, content }]);
  return graph.nodes;
};

describe('C/C++ legacy parse typedef captures', () => {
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
