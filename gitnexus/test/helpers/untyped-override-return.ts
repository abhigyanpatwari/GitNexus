/**
 * Regression matrix for #4488: an untyped method override must not fall through
 * to a base method's return type (including `Self` / receiver-relative types)
 * unless the override can be shown to return `self`/`this`, construct the
 * enclosing class, or delegate to `super`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getRelationships, writeFixtureRepo, type RelEdge } from './resolution-graph.js';
import type { ResolutionTests } from './resolution-matrix.js';
import type { ResolutionSuppressionReason } from '../../src/core/ingestion/scope-resolution/resolution-outcome.js';
import type { PipelineResult } from '../../src/types/pipeline.js';
export function createOverrideRunner(
  runPipelineFromRepo: ResolutionTests['runPipelineFromRepo'],
  afterEach: (fn: () => void) => unknown,
) {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  return async function runCase(files: Record<string, string>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-untyped-override-'));
    tempDirs.push(dir);
    writeFixtureRepo(dir, files);
    const result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
    return { result, calls: getRelationships(result, 'CALLS') };
  };
}
export function expectCallsClassMethod(
  result: PipelineResult,
  calls: RelEdge[],
  callerName: string,
  className: string,
  methodName: string,
): void {
  const targetIds = new Set(
    calls
      .filter((edge) => edge.source === callerName && edge.target === methodName)
      .map((edge) => edge.rel.targetId),
  );
  const methods = result.graph.relationships.filter(
    (rel) =>
      rel.type === 'HAS_METHOD' &&
      result.graph.getNode(rel.sourceId)?.properties.name === className &&
      result.graph.getNode(rel.targetId)?.properties.name === methodName,
  );
  assert.equal(targetIds.size, 1, callerName);
  assert.deepEqual(targetIds, new Set(methods.map((relation) => relation.targetId)), callerName);
}

export function expectDeclined(
  result: PipelineResult,
  calls: RelEdge[],
  callerName: string,
  methodName = 'run',
  reason: ResolutionSuppressionReason = 'receiver-unresolved',
): void {
  assert.deepEqual(
    calls.filter((e) => e.source === callerName && e.target === methodName),
    [],
    callerName,
  );
  const caller = result.graph.nodes.find((node) => node.properties.name === callerName);
  if (!caller) throw new Error(`Missing caller ${callerName}`);
  const { filePath, startLine } = caller.properties;
  const lines = fs.readFileSync(path.join(result.repoPath, filePath), 'utf8').split('\n');
  // Some grammars anchor a callable on its signature alone. Locate its call in
  // the source so an adjacent caller's outcome cannot satisfy the assertion.
  const line =
    lines.findIndex(
      (source, i) =>
        i >= (startLine ?? 0) &&
        [...source.matchAll(/(?:\.|->|::)(\w+)/gu)].some((m) => m[1] === methodName),
    ) + 1;
  const nextFunction = result.graph.nodes.some(
    ({ label, properties }) =>
      label === 'Function' &&
      properties.filePath === filePath &&
      (properties.startLine ?? -1) > (startLine ?? 0) &&
      (properties.startLine ?? -1) < line,
  );
  assert.ok(line > 0, callerName);
  assert.equal(nextFunction, false, callerName);
  const reasons = (result.resolutionOutcomes ?? [])
    .filter((o) => o.kind === 'suppressed')
    .filter(
      (o) =>
        o.filePath === filePath &&
        o.name === methodName &&
        (o.siteKind === undefined || o.siteKind === 'call') &&
        o.range.startLine <= line &&
        o.range.endLine >= line,
    )
    .map((o) => o.reason);
  assert.ok(
    reasons.includes(reason),
    callerName + ' expected ' + reason + ', received ' + JSON.stringify(reasons),
  );
}
