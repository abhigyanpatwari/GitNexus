import assert from 'node:assert/strict';
import { runPipelineFromRepo } from '../../../dist/core/ingestion/pipeline.js';
import { bundledParseWorker } from '../bundled-worker.mjs';
import { relationshipSite } from '../compare.mjs';
import { graphDeclaration } from '../gitnexus-report.mjs';

// PHP can publish self:: calls after scope binding. Compare the actual CALLS
// ranges, and require explicit suppression evidence for rejected chains.
export async function phpGraphReport(root, names) {
  const { graph, resolutionOutcomes } = await runPipelineFromRepo(root, () => {}, {
    parseWorkerUrl: bundledParseWorker,
    workerPoolSize: 1,
  });
  const declarations = graph.nodes
    .filter((node) => node.label === 'Method')
    .map((node) => ({ name: node.properties.name, at: graphDeclaration(node) }));
  const sites = [];
  const edges = [];
  for (const edge of graph.iterRelationshipsByType('CALLS')) {
    const caller = graph.getNode(edge.sourceId);
    const callee = graph.getNode(edge.targetId);
    assert.ok(caller && callee, 'Missing endpoint for ' + edge.id);
    if (callee.label === 'Class') continue;
    const range = relationshipSite('CALLS', edge, caller.properties.filePath);
    assert.ok(range, 'Missing PHP call range for ' + edge.id);
    const target = graphDeclaration(callee);
    sites.push({ ...range, name: callee.properties.name, status: 'resolved', target });
    edges.push({ from: graphDeclaration(caller), to: target });
  }
  for (const outcome of resolutionOutcomes) {
    if (outcome.kind !== 'suppressed' || !names.has(outcome.name)) continue;
    assert.equal(outcome.siteKind, 'call');
    assert.equal(outcome.reason, 'receiver-unresolved');
    const { startLine, startCol, endLine, endCol } = outcome.range;
    sites.push({
      file: outcome.filePath,
      name: outcome.name,
      start: startLine + ':' + startCol,
      end: endLine + ':' + endCol,
      status: 'rejected',
    });
  }
  return { producer: 'GitNexus', declarations, sites, edges };
}
