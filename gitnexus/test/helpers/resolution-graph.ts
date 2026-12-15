import fs from 'node:fs';
import path from 'node:path';
import { compareCodeUnits } from '../../tools/compiler-conformance/compare.mjs';
import type { GraphRelationship, ReferenceKind } from 'gitnexus-shared';
import type { PipelineResult } from '../../src/types/pipeline.js';

/**
 * Materialize an in-memory fixture repo under `root`, creating parent
 * directories as needed.
 *
 * Writes in `Object.entries` order, i.e. the literal's own key order — some
 * callers depend on that (a fixture whose second file must be written after
 * the first for the property under test to mean anything), so this must stay
 * insertion-ordered rather than sorting or parallelizing the writes.
 */
export function writeFixtureRepo(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
}

export type RelEdge = {
  source: string;
  target: string;
  sourceLabel: string;
  targetLabel: string;
  sourceFilePath: string;
  targetFilePath: string;
  rel: GraphRelationship;
};

export function getRelationships(result: PipelineResult, type: string): RelEdge[] {
  const edges: RelEdge[] = [];
  for (const rel of result.graph.iterRelationships()) {
    if (rel.type === type) {
      const sourceNode = result.graph.getNode(rel.sourceId);
      const targetNode = result.graph.getNode(rel.targetId);
      edges.push({
        source: sourceNode?.properties.name ?? rel.sourceId,
        target: targetNode?.properties.name ?? rel.targetId,
        sourceLabel: sourceNode?.label ?? 'unknown',
        targetLabel: targetNode?.label ?? 'unknown',
        sourceFilePath: sourceNode?.properties.filePath ?? '',
        targetFilePath: targetNode?.properties.filePath ?? '',
        rel,
      });
    }
  }
  return edges;
}

interface DanglingEdge {
  type: string;
  sourceId: string;
  targetId: string;
  missing: 'source' | 'target' | 'both';
}

/**
 * Relationships whose source or target id does not resolve to a live graph node.
 * A non-empty result means the graph has dangling edges (an endpoint that was
 * never materialized) — e.g. a HAS_METHOD edge owned by a class node that the
 * structure phase failed to create. Pass `types` to scope the check to specific
 * relationship types (e.g. `['HAS_METHOD']`).
 */
export function findDanglingEdges(result: PipelineResult, types?: string[]): DanglingEdge[] {
  const out: DanglingEdge[] = [];
  for (const rel of result.graph.iterRelationships()) {
    if (types && !types.includes(rel.type)) continue;
    const src = result.graph.getNode(rel.sourceId);
    const tgt = result.graph.getNode(rel.targetId);
    if (src && tgt) continue;
    let missing: DanglingEdge['missing'] = 'both';
    if (src) missing = 'target';
    else if (tgt) missing = 'source';
    out.push({
      type: rel.type,
      sourceId: rel.sourceId,
      targetId: rel.targetId,
      missing,
    });
  }
  return out;
}

export function getNodesByLabel(result: PipelineResult, label: string): string[] {
  const names: string[] = [];
  result.graph.forEachNode((n) => {
    if (n.label === label) names.push(n.properties.name);
  });
  return names.sort(compareCodeUnits);
}

/** Get graph nodes by label with full properties (for parameterTypes assertions). */
export function getNodesByLabelFull(
  result: PipelineResult,
  label: string,
): Array<{ name: string; properties: Record<string, any> }> {
  const nodes: Array<{ name: string; properties: Record<string, any> }> = [];
  result.graph.forEachNode((n) => {
    if (n.label === label) nodes.push({ name: n.properties.name, properties: n.properties });
  });
  return nodes.sort((a, b) => a.name.localeCompare(b.name));
}

export function getResolutionOutcomes(result: PipelineResult) {
  return result.resolutionOutcomes ?? [];
}

/** File, 1-based start line, column, member name, and reference kind. */
export type OutcomeSite = readonly [
  filePath: string,
  line: number,
  col: number,
  name: string,
  kind: ReferenceKind,
];

/**
 * Reasons recorded for the requested kind and member at this start position.
 *
 * A call and a read can share both their member name and start position.
 */
export function suppressionReasonsAt(
  result: PipelineResult,
  [filePath, line, col, name, siteKind]: OutcomeSite,
): string[] {
  return getResolutionOutcomes(result)
    .flatMap((outcome) =>
      outcome.kind === 'suppressed' &&
      outcome.filePath === filePath &&
      outcome.range.startLine === line &&
      outcome.range.startCol === col &&
      outcome.name === name &&
      outcome.siteKind === siteKind
        ? [outcome.reason]
        : [],
    )
    .sort();
}

/**
 * True when an `ACCESSES` edge `sourceId -> targetId` was emitted for the site
 * at `line:col`. The name-inference and return-shape passes key each edge id by
 * the site position, which is what ties the edge to one site rather than to any
 * access between the same two nodes.
 */
export function hasAccessesAtSite(
  result: PipelineResult,
  sourceId: string,
  targetId: string,
  line: number,
  col: number,
): boolean {
  const sitePattern = new RegExp(`^:(?:read:|write:)?${line}:${col}(?::\\d+:\\d+)?$`);
  return getRelationships(result, 'ACCESSES').some(
    (edge) =>
      edge.rel.sourceId === sourceId &&
      edge.rel.targetId === targetId &&
      sitePattern.test(edge.rel.id.slice(edge.rel.id.lastIndexOf(targetId) + targetId.length)),
  );
}

/**
 * Every node a single fixture file contributed, as sorted `Label:name` and
 * `Label:qualifiedName` strings — for exact `toEqual` assertions on the whole
 * file's output rather than spot checks.
 */
export function getNodesForFile(
  result: PipelineResult,
  filePathSuffix: string,
): { names: string[]; labelled: string[]; qualified: string[] } {
  const names: string[] = [];
  const labelled: string[] = [];
  const qualified: string[] = [];
  result.graph.forEachNode((n) => {
    if (!String(n.properties.filePath ?? '').endsWith(filePathSuffix)) return;
    const name = n.properties.name;
    names.push(name);
    labelled.push(`${n.label}:${name}`);
    qualified.push(`${n.label}:${String(n.properties.qualifiedName ?? name)}`);
  });
  return { names: names.sort(), labelled: labelled.sort(), qualified: qualified.sort() };
}

export function edgeSet(edges: Array<{ source: string; target: string }>): string[] {
  return edges.map((e) => `${e.source} → ${e.target}`).sort(compareCodeUnits);
}

/** Files a dispatch edge out of `caller` landed in, deduped and sorted. */
export function dispatchTargetFiles(
  result: PipelineResult,
  caller: string,
  member: string,
): string[] {
  const files = getRelationships(result, 'CALLS')
    .filter(
      (edge) =>
        edge.source === caller &&
        edge.target === member &&
        edge.rel.reason === 'interface-dispatch',
    )
    .map((edge) => path.basename(edge.targetFilePath));
  return [...new Set(files)].sort();
}

/** Files ANY resolved call out of `caller` landed in — primary edges included. */
export function calledFiles(result: PipelineResult, caller: string, member: string): string[] {
  const files = getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.target === member)
    .map((edge) => path.basename(edge.targetFilePath));
  return [...new Set(files)].sort();
}

/**
 * Every CALLS edge whose target is named `member`, as
 * `source -> target @line:col` — the call site comes from the relationship id
 * suffix, so two sites with the same endpoints stay distinct. `@-` marks an edge
 * whose id carries no site (a collapsed or fallback edge).
 */
export function memberCalls(result: PipelineResult, member: string): string[] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.target === member)
    .map((edge) => {
      const suffix = edge.rel.id.slice(
        edge.rel.id.lastIndexOf(edge.rel.targetId) + edge.rel.targetId.length,
      );
      const site = /^:(\d+):(\d+)/.exec(suffix);
      return `${edge.rel.sourceId} -> ${edge.rel.targetId} @${site === null ? '-' : `${site[1]}:${site[2]}`}`;
    })
    .sort();
}

/**
 * Every suppression recorded for the `siteKind` reference `name` at
 * `file:line:col`, with its decline detail and binder. A call and a read can
 * share a name and a start position, so the kind is part of the site.
 */
export function declinesAt(
  result: PipelineResult,
  file: string,
  line: number,
  col: number,
  name: string,
  siteKind: 'call' | 'read' | 'write' = 'call',
): string[] {
  return getResolutionOutcomes(result)
    .flatMap((outcome) =>
      outcome.kind === 'suppressed' &&
      outcome.filePath === file &&
      outcome.range.startLine === line &&
      outcome.range.startCol === col &&
      outcome.name === name &&
      outcome.siteKind === siteKind
        ? [
            [outcome.reason, outcome.declineDetail, outcome.binderScopeId]
              .filter((part) => part !== undefined)
              .join(' '),
          ]
        : [],
    )
    .sort();
}
