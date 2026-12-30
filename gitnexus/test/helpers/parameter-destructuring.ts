import assert from 'node:assert/strict';
import type { PipelineResult } from '../../src/types/pipeline.js';
import { getRelationships, getResolutionOutcomes } from './resolution-graph.js';

export function methodTargets(result: PipelineResult, caller: string): string[] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.rel.targetId.startsWith('Method:'))
    .map((edge) => edge.rel.targetId);
}

export function expectRefusal(
  result: PipelineResult,
  filePath: string,
  startLine: number,
  name: string,
  reason: string,
): void {
  const outcomes = getResolutionOutcomes(result);
  assert.ok(
    outcomes.some(
      (outcome) =>
        outcome.kind === 'suppressed' &&
        outcome.siteKind === 'call' &&
        outcome.filePath === filePath &&
        outcome.range.startLine === startLine &&
        outcome.name === name &&
        outcome.reason === reason,
    ),
    'Missing ' + reason + ' for ' + filePath + ':' + startLine + ' ' + name,
  );
}
