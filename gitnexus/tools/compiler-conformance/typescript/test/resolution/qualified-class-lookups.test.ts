import { describe, expect, it } from '../../../support/fixtures.js';
import { parseFilesWithWorkers } from '../../../support/worker.js';

describe('qualified class lookups', () => {
  it('preserves nested names with and without file-level package scopes', async () => {
    const { graph, model } = await parseFilesWithWorkers([
      {
        path: 'nested.ts',
        content:
          'class Outer { make() { class Inner { value = 1; run() { return this.value; } } return Inner; } }',
      },

      {
        path: 'nested.rb',
        content: 'module Root\n  class Outer\n    class Inner\n    end\n  end\nend\n',
      },
    ]);
    for (const name of ['Outer.Inner', 'Root.Outer.Inner']) {
      expect(model.types.lookupClassByQualifiedName(name)).toHaveLength(1);
    }
    const ownerId = 'Class:nested.ts:Outer.Inner';
    expect(graph.getNode(ownerId)).toBeDefined();
    const members = graph.relationships.filter(
      (edge) =>
        edge.sourceId === ownerId && (edge.type === 'HAS_METHOD' || edge.type === 'HAS_PROPERTY'),
    );
    expect(members.map((edge) => graph.getNode(edge.targetId)?.properties.name).sort()).toEqual([
      'run',
      'value',
    ]);
    for (const edge of members) expect(graph.getNode(edge.targetId)).toBeDefined();
  });

  it('falls back to the simple name for top-level class-like symbols', async () => {
    const { model } = await parseFilesWithWorkers([
      { path: 'src/plain-user.ts', content: 'export class User {}\n' },
    ]);

    const simpleMatches = model.types.lookupClassByName('User');
    expect(simpleMatches).toHaveLength(1);
    expect(simpleMatches[0].qualifiedName).toBe('User');

    const matches = model.types.lookupClassByQualifiedName('User');
    expect(matches).toHaveLength(1);
    expect(matches[0].qualifiedName).toBe('User');
  });
});
