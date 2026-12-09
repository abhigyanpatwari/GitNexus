import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { PipelineResult } from '../../../../dist/types/pipeline.js';
import { compareCodeUnits } from '../../compare.mjs';
import { staticCallSites } from './static-call-sites.js';

// A resolver can identify a declaration by definition ID while the graph uses
// the published node ID. A class node can omit its source column.
function nodeId(result: PipelineResult, id: string): string {
  if (result.graph.getNode(id)) return id;
  const match = /^def:(.+)#(\d+):(\d+):([^:]+):(.+)$/.exec(id);
  assert.ok(match, `Expected a declaration ID, received ${id}`);
  const [, file, line, col, label, name] = match;
  const nodes = result.graph.nodes.filter((node) => {
    const props = node.properties;
    return (
      node.label === label &&
      props.name === name &&
      props.filePath === file &&
      props.startLine === Number(line) - 1 &&
      (props.startColumn == null || props.startColumn === Number(col))
    );
  });
  assert.equal(nodes.length, 1, id);
  return nodes[0].id;
}

function claimsAt(result: PipelineResult, file: string, span: string) {
  return result.resolutionOutcomes.filter((outcome) => {
    if (outcome.kind !== 'resolved' && outcome.kind !== 'fallback-guessed') return false;
    const siteKind = ('siteKind' in outcome ? outcome.siteKind : undefined) ?? 'call';
    if (outcome.filePath !== file || siteKind !== 'call') return false;
    const r = outcome.range;
    return `${r.startLine}:${r.startCol}..${r.endLine}:${r.endCol}` === span;
  });
}

function publishedAt(result: PipelineResult, callerId: string, span: string): string[] {
  const caller = result.graph.getNode(callerId);
  assert.ok(caller, callerId);
  const [start, end] = span.split('..');
  const calls = [...result.graph.iterRelationshipsByType('CALLS')].filter(
    (r) => r.sourceId === callerId,
  );
  const ranged = calls.filter(
    (r) => r.id === `rel:CALLS:${callerId}->${r.targetId}:${start}:${end}`,
  );
  const targets = new Set(ranged.map((r) => r.targetId));
  for (const claim of claimsAt(result, caller.properties.filePath, span)) {
    if (!('targetId' in claim) || !claim.targetId) continue;
    const id = nodeId(result, claim.targetId);
    const prefix = `rel:CALLS:${callerId}->${id}`;
    const publications = new Set([prefix, `${prefix}:${start}`, `${prefix}:${start}:${end}`]);
    assert.ok(
      calls.some((r) => publications.has(r.id)),
      `No publication for ${callerId} ${span} -> ${id}`,
    );
    targets.add(id);
  }
  return [...targets].sort(compareCodeUnits);
}

/** Assert the graph's deliberate static decisions when execution stopped earlier in the program. */
export function assertStaticPublications(fixture: string, result: PipelineResult): void {
  const checked: string[] = [];
  for (const [caller, sites] of Object.entries(staticCallSites[fixture] ?? {})) {
    for (const [span, ...expected] of sites) {
      assert.deepEqual(
        publishedAt(result, caller, span),
        expected.sort(compareCodeUnits),
        `${fixture} ${caller} ${span}`,
      );
      checked.push(`${fixture} ${result.graph.getNode(caller).properties.filePath} ${span}`);
    }
  }
  const receipts = process.env.GITNEXUS_PYTHON_STATIC_RECEIPTS;
  if (receipts && checked.length)
    writeFileSync(path.join(receipts, encodeURIComponent(fixture)), JSON.stringify(checked));
}
