import path from 'node:path';
import { runPipelineFromRepo } from '../../../dist/core/ingestion/pipeline.js';
import { compareCodeUnits } from '../compare.mjs';

export type { PipelineResult } from '../../../dist/types/pipeline.js';

export function analyzeFixture(project: string) {
  return runPipelineFromRepo(
    path.resolve(import.meta.dirname, '../../../test/fixtures', project),
    () => {},
  );
}

export function edgeSet(edges: Array<{ source: string; target: string }>): string[] {
  return edges.map(({ source, target }) => `${source} → ${target}`).sort(compareCodeUnits);
}

export { runtimeParseIdentity as compiledParseIdentity } from '../bundled-worker.mjs';
