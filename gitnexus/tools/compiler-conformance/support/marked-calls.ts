import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareCodeUnits } from '../compare.mjs';
import {
  cleanupTempDirSync,
  expect,
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
} from './fixtures.js';

/** Check all calls of a project, each written as "caller -> callee". Both are the
 * comment that ends the line of the declaration, or else its name. */
export async function assertMarkedCalls(
  files: Record<string, string>,
  expected: readonly string[],
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-marked-calls-'));
  try {
    writeFixtureRepo(root, files);
    const result = await runPipelineFromRepo(root, () => {});
    const markOf = (id: string) => {
      const { filePath, startLine, name } = result.graph.getNode(id)?.properties ?? {};
      const line = files[filePath ?? '']?.split('\n')[startLine ?? -1];
      return line?.split(' // ')[1] ?? name;
    };
    const calls = getRelationships(result, 'CALLS').map(
      ({ rel }) => `${markOf(rel.sourceId)} -> ${markOf(rel.targetId)}`,
    );
    expect(calls.sort(compareCodeUnits)).toEqual([...expected].sort(compareCodeUnits));
  } finally {
    cleanupTempDirSync(root);
  }
}
