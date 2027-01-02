import { compareCodeUnits } from '../compare.mjs';
import { describe, expect, getRelationships, it, useFixture } from './fixtures.js';

/** Check all calls of a project, each written as "caller -> mark". The mark is
 * the comment that ends the line of the called declaration, or else its name. */
export function checkCalls(
  title: string,
  files: Record<string, string>,
  expected: readonly string[],
) {
  describe(title, () => {
    const result = useFixture('marked-calls', files);

    it('links each call to the declaration that the compiler selects', () => {
      const pipeline = result();
      const markOf = (id: string) => {
        const { filePath, startLine, name } = pipeline.graph.getNode(id)?.properties ?? {};
        const line = files[filePath ?? '']?.split('\n')[startLine ?? -1];
        return line?.split(' // ')[1] ?? name;
      };
      const calls = getRelationships(pipeline, 'CALLS').map(
        ({ source, rel }) => `${source} -> ${markOf(rel.targetId)}`,
      );
      expect(calls.sort(compareCodeUnits)).toEqual(expected);
    });
  });
}
