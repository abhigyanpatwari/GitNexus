import assert from 'node:assert/strict';
import { compareCodeUnits } from '../../tools/compiler-conformance/compare.mjs';
import { getRelationships, getResolutionOutcomes } from './resolution-graph.js';
import type { PipelineResult } from '../../src/types/pipeline.js';

/** Each fixture puts one expression in a named function on its own line. */
export function assertIndexOperands(
  graph: PipelineResult,
  file: string,
  source: string,
  accepted: readonly string[],
): void {
  const calls = getRelationships(graph, 'CALLS').filter((edge) => edge.target === 'save');
  assert.deepEqual(calls.map((edge) => edge.source).sort(compareCodeUnits), accepted);
  const refused = new Set(
    getResolutionOutcomes(graph).flatMap((outcome) =>
      outcome.kind === 'suppressed' &&
      outcome.filePath === file &&
      outcome.name === 'save' &&
      outcome.siteKind === 'call' &&
      outcome.reason === 'receiver-unresolved'
        ? [outcome.range.startLine]
        : [],
    ),
  );
  for (const [i, line] of source.split('\n').entries()) {
    if (!/(?:\.|->)save\(\)/.test(line)) continue;
    const caller = /\b(\w+)\s*\(/.exec(line)?.[1];
    if (caller && !accepted.includes(caller)) assert.ok(refused.has(i + 1), caller);
  }
}
