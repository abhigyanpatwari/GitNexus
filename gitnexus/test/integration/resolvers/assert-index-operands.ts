import { expect } from 'vitest';
import { compareCodeUnits } from '../../../src/lib/utils.js';
import { getRelationships, getResolutionOutcomes, type PipelineResult } from './helpers.js';

/** Each fixture puts one expression in a named function on its own line. */
export function assertIndexOperands(
  graph: PipelineResult,
  file: string,
  source: string,
  accepted: readonly string[],
): void {
  const calls = getRelationships(graph, 'CALLS').filter((edge) => edge.target === 'save');
  expect(calls.map((edge) => edge.source).sort(compareCodeUnits)).toEqual(accepted);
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
    if (caller && !accepted.includes(caller)) expect(refused.has(i + 1), caller).toBe(true);
  }
}
