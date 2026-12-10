import assert from 'node:assert/strict';
import type { PipelineResult } from '../../../../dist/types/pipeline.js';

/** Pin a method's graph identity at its CPython declaration (one-based line, zero-based column). */
export function assertMethodDeclaration(
  result: PipelineResult,
  expected: { file: string; line: number; column: number; name: string; id: string | RegExp },
): void {
  const { file, line, column, name, id } = expected;
  const location = `${file}:${line}:${column}`;
  // The conformance reporter locates a column-less node by name on its declaration line.
  const declarations = result.graph.nodes.filter(
    ({ properties }) =>
      properties.filePath === file &&
      properties.startLine === line - 1 &&
      (properties.startColumn === column ||
        (properties.startColumn == null && properties.name === name)),
  );
  assert.equal(declarations.length, 1, `Expected one declaration at ${location}`);
  const [method] = declarations;
  assert.equal(method.label, 'Method', location);
  assert.equal(method.properties.name, name, location);
  if (typeof id === 'string') assert.equal(method.id, id, location);
  else assert.match(method.id, id, location);
}
