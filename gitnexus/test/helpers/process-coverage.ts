import {
  processDetectionEffectiveLimits,
  resolveProcessDetectionBudget,
  toProcessDetectionStamp,
} from '../../src/core/ingestion/process-detection-budget.js';
import type { ProcessDetectionResult } from '../../src/core/ingestion/process-processor.js';

/** A successful detection pass on a fixture graph with no execution flows. */
export function emptyProcessResult(
  budget = resolveProcessDetectionBudget({}, {}),
): ProcessDetectionResult {
  return {
    processes: [],
    steps: [],
    effectiveLimits: processDetectionEffectiveLimits(budget.maxProcesses ?? 20, budget),
    stats: {
      totalProcesses: 0,
      crossCommunityCount: 0,
      avgStepCount: 0,
      entryPointsFound: 0,
      truncation: {
        truncated: false,
        entryPointCandidatesDropped: 0,
        entryPointsUnexplored: 0,
        walksCutByBudget: 0,
        tracesDepthCapped: 0,
        calleesDropped: 0,
        processesDropped: 0,
      },
    },
  };
}

/** Seed a current index when testing a separate preflight or recovery condition. */
export const processCoverageFor = (budget = resolveProcessDetectionBudget({}, {})) => {
  const generation = 'a'.repeat(32);
  const { stats, effectiveLimits } = emptyProcessResult(budget);
  return {
    processGraphGeneration: { version: 1 as const, id: generation },
    processDetection: {
      ...toProcessDetectionStamp(budget),
      coverage: {
        version: 1 as const,
        generation,
        truncation: stats.truncation,
        effectiveLimits,
      },
    },
  };
};
