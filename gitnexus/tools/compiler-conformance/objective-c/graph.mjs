import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { makeScopeId } from 'gitnexus-shared';
import { createKnowledgeGraph } from '../../../dist/core/graph/graph.js';
import { finalizeScopeModel } from '../../../dist/core/ingestion/finalize-orchestrator.js';
import {
  objectiveCRenameEvidence,
  objectiveCRenameProvider,
} from '../../../dist/core/ingestion/languages/objective-c/rename.js';
import { objectiveCScopeResolver as resolver } from '../../../dist/core/ingestion/languages/objective-c/scope-resolver.js';
import { runPipelineFromRepo } from '../../../dist/core/ingestion/pipeline.js';

// Message sends have provider-owned source evidence. The ordinary pipeline
// publishes the merged graph, where repeated sends may be one CALLS edge.
// Use the same source-binding hook as semantic rename to observe every send.
async function messageBindings(root, files) {
  const fileContents = new Map(
    files.map((file) => [file, readFileSync(path.join(root, file), 'utf8')]),
  );
  const parsed = await Array.fromAsync(fileContents, async ([filePath, content]) => {
    const result = await objectiveCRenameProvider.parseSource({
      filePath,
      content,
      languageProvider: resolver.languageProvider,
      scopeResolver: resolver,
    });
    return result.parsed;
  });
  const bindings = new Map();
  const indexes = finalizeScopeModel(parsed);
  // This pass records source bindings before any graph nodes are published.
  const nodeLookup = new Map();
  resolver.emitPostResolutionEdges(createKnowledgeGraph(), parsed, nodeLookup, indexes, {
    fileContents,
    recordSourceBinding: (site, binding) => bindings.set(site, binding),
  });
  return { parsed, bindings };
}

function location(def) {
  const { startLine, startCol } = def.declarationRange;
  return def.filePath + '#' + startLine + ':' + startCol;
}

// Objective-C declarations and implementations can share a file and a
// line. Only the implementation owns a body in the parsed scope tree.
function primarySource(node, group, bodies) {
  const { filePath, startLine, declarationRole } = node.properties;
  const matching = group.filter(
    (def) => def.filePath === filePath && def.declarationRange.startLine === startLine + 1,
  );
  if (matching.length < 2 || node.label !== 'Method') return matching;
  return matching.filter((def) => {
    const id = makeScopeId({ filePath, range: def.declarationRange, kind: 'Function' });
    return declarationRole === (bodies.has(id) ? 'implementation' : 'declaration');
  });
}

function methodLocations(graph, parsed, names) {
  const bodies = new Set(
    parsed.flatMap((file) => file.scopes.filter((s) => s.kind === 'Block').map((s) => s.parent)),
  );
  const methods = parsed.flatMap((file) =>
    file.localDefs.filter((def) => def.type === 'Method' || def.type === 'Function'),
  );
  const family = new Map(methods.map((def) => [def.nodeId, def.qualifiedName]));
  const canonical = new Map();
  const declarations = [];
  for (const node of graph.nodes) {
    if (node.label !== 'Method' && node.label !== 'Function') continue;
    const { qualifiedName, name } = node.properties;
    const group = methods.filter((def) => def.qualifiedName === qualifiedName);
    const primary = primarySource(node, group, bodies);
    assert.equal(primary.length, 1, 'Missing or ambiguous source for ' + node.id);
    assert.ok(!canonical.has(qualifiedName), 'Duplicate callable ' + qualifiedName);
    canonical.set(qualifiedName, location(primary[0]));
    if (node.label === 'Method' && names.has(name)) {
      for (const def of group) declarations.push({ name, at: location(def) });
    }
  }
  return { canonical, declarations, family };
}

function messageSites(parsed, names, bindings, family, canonical) {
  const sites = [];
  for (const file of parsed) {
    for (const [site] of objectiveCRenameEvidence(file).messages) {
      // File-scope initializers have no callable in the published graph.
      if (site.inScope === file.moduleScope || !names.has(site.name)) continue;
      const { startLine, startCol, endLine, endCol } = site.atRange;
      const row = {
        file: file.filePath,
        start: startLine + ':' + startCol,
        end: endLine + ':' + endCol,
        name: site.name,
      };
      const binding = bindings.get(site);
      assert.ok(binding, 'Missing message binding ' + JSON.stringify(row));
      if (binding.status === 'unresolved') {
        assert.deepEqual(binding.targetDefIds, []);
        sites.push({ ...row, status: 'rejected' });
      } else if (
        binding.status === 'ambiguous' ||
        binding.basis === 'objective-c-message:category-collision'
      ) {
        // One rename family can contain several runtime dispatch candidates.
        sites.push({ ...row, status: 'ambiguous' });
      } else {
        assert.equal(binding.status, 'resolved', JSON.stringify(row));
        const groups = new Set(binding.targetDefIds.map((id) => family.get(id)));
        assert.equal(groups.size, 1, 'Multiple message targets ' + JSON.stringify(row));
        const target = canonical.get(groups.values().next().value);
        assert.ok(target, 'Missing published method for ' + JSON.stringify(row));
        sites.push({ ...row, status: 'resolved', target });
      }
    }
  }
  return sites;
}

export async function objectiveCGraphReport(root, names, files) {
  const { graph } = await runPipelineFromRepo(root, () => {}, { workerPoolSize: 1 });
  const { parsed, bindings } = await messageBindings(root, files);
  const { canonical, declarations, family } = methodLocations(graph, parsed, names);
  const sites = messageSites(parsed, names, bindings, family, canonical);
  const edges = [];
  for (const edge of graph.iterRelationshipsByType('CALLS')) {
    const caller = graph.getNode(edge.sourceId);
    const callee = graph.getNode(edge.targetId);
    if (callee.label !== 'Method' || !names.has(callee.properties.name)) continue;
    edges.push({
      from: canonical.get(caller.properties.qualifiedName),
      to: canonical.get(callee.properties.qualifiedName),
    });
  }
  return { producer: 'GitNexus', declarations, sites, edges };
}
