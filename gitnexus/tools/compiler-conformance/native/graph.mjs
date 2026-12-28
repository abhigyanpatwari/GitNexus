import assert from 'node:assert/strict';
import { runPipelineFromRepo } from '../../../dist/core/ingestion/pipeline.js';
import { compareCodeUnits, relationshipSite } from '../compare.mjs';
import { graphDeclaration } from '../gitnexus-report.mjs';

function span(file, range) {
  const { startLine, startCol, endLine, endCol } = range;
  return { file, start: startLine + ':' + startCol, end: endLine + ':' + endCol };
}

function declaration(def) {
  assert.ok(def?.declarationRange, 'Binding has no source declaration');
  const { startLine, startCol } = def.declarationRange;
  return def.filePath + '#' + startLine + ':' + startCol;
}

// A construction binds a type in the scope model. Use the selected constructor
// declaration from the publication callback, before identical edges collapse.
function callSites(file, site, binding, definitions, publications, graph) {
  const location = span(file, site.atRange);
  const name = site.name;
  const row = { ...location, name };
  assert.ok(binding, 'Missing binding ' + JSON.stringify(row));
  const published = publications.get(JSON.stringify(location));
  // External linkage is recorded as a fallback in the scope model. Require
  // independent confirmation of the selected definition at publication.
  if (binding.basis === 'global-name-fallback' && published) {
    const targets = binding.targetDefIds.map((id) => declaration(definitions.get(id)));
    const emitted = [...published].map((id) => graphDeclaration(graph.getNode(id)));
    assert.deepEqual(
      emitted.toSorted(compareCodeUnits),
      targets.toSorted(compareCodeUnits),
      'Fallback target at ' + JSON.stringify(row),
    );
    return targets.map((target) => ({ ...row, status: 'resolved', target }));
  }
  // A receiver fallback records the selected declaration but leaves the
  // binding ungrounded for semantic rename. The emitted edge is checked
  // independently against the compiler's caller and callee below.
  if (binding.status !== 'resolved' && binding.basis !== 'receiver-name-fallback') {
    const status = binding.status === 'ambiguous' ? 'ambiguous' : 'rejected';
    return [{ ...row, status }];
  }
  if (binding.basis === 'construction' && published) {
    return [...published].map((id) => ({
      ...row,
      status: 'resolved',
      target: graphDeclaration(graph.getNode(id)),
    }));
  }
  assert.ok(binding.targetDefIds.length, 'Empty binding ' + JSON.stringify(row));
  return binding.targetDefIds.map((id) => ({
    ...row,
    status: 'resolved',
    target: declaration(definitions.get(id)),
  }));
}

// An explicit base initializer spells a keyword. Select its family by
// the bound type, including when the class base comes from another file.
function initializerName(site, binding, definitions) {
  if (site.constructorInitializer !== 'base' || binding?.basis !== 'construction') return site.name;
  const names = new Set(
    binding.targetDefIds.map((id) => definitions.get(id)?.qualifiedName?.split('.').at(-1)),
  );
  if (names.size !== 1) return site.name;
  return names.values().next().value ?? site.name;
}

function lexicalCallName(file, site, binding, definitions, indirect) {
  const key = indirect?.size && JSON.stringify(span(file, site.atRange));
  const located = key && indirect.get(key);
  if (!located) return initializerName(site, binding, definitions);
  // A lexical name can block direct dispatch while a separate flow
  // proves its value. Never replace a competing declaration or ambiguity.
  if (binding?.status === 'blocked' && binding.basis === 'lexical-name-claim') return;
  indirect.delete(key);
  return located.name;
}

function sourceBindings(observation, names, publications, graph, indirect) {
  const { parsedFiles, referenceBindings } = observation;
  const definitions = new Map(
    parsedFiles.flatMap((file) => file.localDefs.map((def) => [def.nodeId, def])),
  );
  const sites = [];
  for (const file of parsedFiles) {
    for (const site of file.referenceSites) {
      if (site.kind !== 'call') continue;
      const binding = referenceBindings.get(site);
      const name = lexicalCallName(file.filePath, site, binding, definitions, indirect);
      if (!names.has(name)) continue;
      sites.push(
        ...callSites(file.filePath, { ...site, name }, binding, definitions, publications, graph),
      );
    }
  }
  return sites;
}

export function publishedFreeCalls(graph, calls, identity, names) {
  const sites = [];
  for (const { filePath, range, callerId, targetId } of calls) {
    const id = 'rel:CALLS:' + callerId + '->' + targetId;
    const edge = graph.getRelationship(id);
    assert.ok(edge?.sourceId === callerId && edge.targetId === targetId, 'Unpublished CALLS ' + id);
    const target = graph.getNode(targetId);
    if (names && !names.has(target.properties.name)) continue;
    sites.push({
      ...span(filePath, range),
      caller: identity(graph.getNode(callerId), true),
      target: identity(target),
    });
  }
  return sites;
}

function publishedCalls(graph, names, includeSites, indirect) {
  const edges = [];
  for (const edge of graph.iterRelationshipsByType('CALLS')) {
    const target = graph.getNode(edge.targetId);
    const caller = graph.getNode(edge.sourceId);
    assert.ok(caller && target, 'Missing endpoint for ' + edge.id);
    if (names && !names.has(target.properties.name)) continue;
    const pair = { from: graphDeclaration(caller), to: graphDeclaration(target) };
    const site = includeSites && relationshipSite('CALLS', edge, caller.properties.filePath);
    if (site && indirect?.reasons.has(edge.reason)) {
      const key = JSON.stringify(site);
      assert.ok(!indirect.sites.has(key), 'Conflicting indirect calls at ' + key);
      indirect.sites.set(key, {
        ...site,
        name: target.properties.name,
        status: 'resolved',
        target: pair.to,
      });
    }
    edges.push(site ? { ...pair, site } : pair);
  }
  return edges;
}

/** Tests for individual call sites must reject positionless edges. */
export function locatedCalls(graph, names) {
  return publishedCalls(graph, names, true).map(({ from, to, site }) => {
    assert.ok(site, 'Missing CALLS source range for ' + from + ' -> ' + to);
    return { ...site, caller: from, target: to };
  });
}

const callableLabels = new Set(['Method', 'Function', 'Constructor']);

export async function graphReport(root, names, _files, options) {
  return collectGraphReport(root, names, undefined, options);
}

export async function workerGraphReport(root, names, files) {
  // Only the runtime dispatch checks require the packaged worker.
  const { bundledParseWorker } = await import('../bundled-worker.mjs');
  return collectGraphReport(root, names, {
    parseWorkerUrl: bundledParseWorker,
    fileCount: files.length,
  });
}

async function collectGraphReport(root, names, worker, { includeSites, indirectReasons } = {}) {
  const freeCalls = includeSites ? [] : undefined;
  const observations = [];
  const publications = new Map();
  const result = await runPipelineFromRepo(root, () => {}, {
    ...(worker && { parseWorkerUrl: worker.parseWorkerUrl, workerPoolSize: 1 }),
    onScopeResolved(observation) {
      observations.push(observation);
    },
    onFreeCallSite(site) {
      freeCalls?.push(site);
      const { filePath, range, targetId } = site;
      const key = JSON.stringify(span(filePath, range));
      if (!publications.has(key)) publications.set(key, new Set());
      publications.get(key).add(targetId);
    },
  });
  if (worker) {
    assert.equal(result.usedWorkerPool, true);
    assert.equal(result.reparsedFileCount, worker.fileCount);
    assert.deepEqual(result.scopeExtractionFailures, []);
    assert.equal(result.unavailableScopeLanguageFiles, 0);
  }
  const { graph } = result;
  assert.ok(observations.length, 'No source bindings for ' + root);
  const declarations = [];
  for (const node of graph.nodes) {
    if (callableLabels.has(node.label) && names.has(node.properties.name))
      declarations.push({ name: node.properties.name, at: graphDeclaration(node) });
  }
  // An outer call on a returned value need not have its own lexical name.
  const indirect = indirectReasons && { reasons: indirectReasons, sites: new Map() };
  const edges = publishedCalls(graph, names, includeSites, indirect);
  const sites = observations.flatMap((observation) =>
    sourceBindings(observation, names, publications, graph, indirect?.sites),
  );
  if (indirect) sites.push(...indirect.sites.values());
  return {
    producer: 'GitNexus',
    declarations,
    sites,
    edges,
    ...(freeCalls && {
      freeCallSites: publishedFreeCalls(graph, freeCalls, graphDeclaration, names),
    }),
  };
}
