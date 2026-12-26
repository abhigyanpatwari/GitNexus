import path from 'node:path';
import { compareCodeUnits } from '../../compare.mjs';
import { beforeAll } from '../../support/fixtures.js';
import type { ResolutionOutcome } from '../../../../dist/core/ingestion/scope-resolution/resolution-outcome.js';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';
import {
  closeLbug,
  executeQuery,
  initLbug,
  loadGraphToLbug,
} from '../../../../dist/core/lbug/lbug-adapter.js';
import { writeFixtureRepo } from '../../../../test/helpers/resolution-graph.js';
import { createTempDir } from '../../../../test/helpers/test-db.js';

/** Snapshot both endpoints from the database, including declarations with no calls. */
export function usePersistedMethodCalls(
  files: Record<string, string>,
  callerLabels: readonly ('Method' | 'Constructor')[] = ['Method'],
) {
  const declarations = new Set<string>();
  const outcomes: ResolutionOutcome[] = [];
  const calls: { caller: string; target: string }[] = [];
  beforeAll(async () => {
    const temp = await createTempDir();
    try {
      writeFixtureRepo(temp.dbPath, files);
      const { graph, resolutionOutcomes } = await runPipelineFromRepo(temp.dbPath, () => {}, {
        workerPoolSize: 1,
        skipGraphPhases: true,
      });
      if (resolutionOutcomes) outcomes.push(...resolutionOutcomes);
      await initLbug(path.join(temp.dbPath, 'lbug'), { skipFts: true });
      await loadGraphToLbug(graph, temp.dbPath, path.join(temp.dbPath, 'storage'));
      for (const { id } of await executeQuery('MATCH (n) RETURN n.id AS id')) declarations.add(id);
      const query = callerLabels
        .map(
          (label) =>
            `MATCH (s:${label})-[r:CodeRelation]->(t) WHERE r.type = 'CALLS' RETURN s.id AS caller, t.id AS target`,
        )
        .join(' UNION ALL ');
      if (query) {
        const rows = await executeQuery(query);
        for (const { caller, target } of rows) calls.push({ caller, target });
      }
    } finally {
      // Remove the fixture directory even when closing the database rejects.
      try {
        await closeLbug();
      } finally {
        await temp.cleanup();
      }
    }
  }, 120_000);
  return {
    declarations,
    outcomes,
    targetsOf(caller: string) {
      // A caller that was never persisted must not read as a caller with no calls.
      if (!declarations.has(caller)) throw new Error(`No persisted node ${caller}`);
      return calls
        .filter((edge) => edge.caller === caller)
        .map((edge) => edge.target)
        .sort(compareCodeUnits);
    },
    callersOf(target: string) {
      return calls
        .filter((edge) => edge.target === target)
        .map((edge) => edge.caller)
        .sort(compareCodeUnits);
    },
  };
}
