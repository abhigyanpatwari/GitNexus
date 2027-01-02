import {
  callbackTypeFacts,
  observeCallbackTypes,
  checkSignature,
  checkChoiceSignature,
  suppliedCallbacks,
} from './declared-callbacks.mjs';
import { availableParallelism } from 'node:os';
import { callbackObserver, callbackReports } from './callback-publication.mjs';
import { runResolutionChecks } from '../check-resolution.mjs';
import { runTestFiles } from '../test-runner.mjs';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runPipelineFromRepo } from '../../../dist/core/ingestion/pipeline.js';
import { tsAppliedName } from '../../../dist/core/ingestion/languages/typescript/interpret.js';
import { lookupNameClaim } from '../../../dist/core/ingestion/scope-resolution/scope/walkers.js';
import { resolveDefGraphId } from '../../../dist/core/ingestion/scope-resolution/graph-bridge/ids.js';
import { buildGraphNodeLookup } from '../../../dist/core/ingestion/scope-resolution/graph-bridge/node-lookup.js';
import { compareCodeUnits, compareReports, relationshipSite } from '../compare.mjs';
import { graphDeclaration } from '../gitnexus-report.mjs';
import { publishedFreeCalls } from '../native/graph.mjs';
import { compilerReport, emptyReport, graphRelations, relations } from './compiler-report.mjs';

export function publishedMethodOwners(graph) {
  const owners = new Map();
  for (const edge of graph.iterRelationshipsByType('HAS_METHOD')) {
    const owner = graph.getNode(edge.sourceId);
    assert.ok(owner, 'Unpublished method owner: ' + edge.sourceId);
    assert.ok(!owners.has(edge.targetId), 'Multiple HAS_METHOD edges for ' + edge.targetId);
    owners.set(edge.targetId, owner);
  }
  return owners;
}

export function publishedPropertyAccess(edge) {
  const prefix = 'rel:ACCESSES:' + edge.sourceId + '->' + edge.targetId + ':';
  const span =
    edge.id.startsWith(prefix) &&
    /^(read|write):(\d+):(\d+):(\d+):(\d+)$/.exec(edge.id.slice(prefix.length));
  assert.ok(span, 'Invalid property access identity: ' + edge.id);
  const [, kind, ...coordinates] = span;
  const positions = coordinates.map(Number);
  const [line, col, endLine, endCol] = positions;
  assert.ok(
    positions.every((n, i) => Number.isSafeInteger(n) && String(n) === coordinates[i]) &&
      line >= 1 &&
      (endLine > line || (endLine === line && endCol > col)),
    'Invalid property access range: ' + edge.id,
  );
  // Some producers state the direction explicitly. Others record the receiver
  // resolution tier (e.g. "global") while the ID carries the access direction.
  const statedKind = edge.reason?.split(': ').at(-1);
  if (statedKind === 'read' || statedKind === 'write')
    assert.equal(kind, statedKind, 'Conflicting property access direction: ' + edge.id);
  if (edge.reason === 'interface-dispatch' || edge.reason === 'interface-dispatch-self')
    return undefined;
  return { kind, start: line + ':' + col, end: endLine + ':' + endCol };
}

const positionTypeLabels = new Set(['Class', 'Interface', 'TypeAlias', 'Enum']);

function registerTypePosition(positions, id, def, parent, position) {
  const previous = positions.get(id);
  if (previous && previous.position !== position) {
    // Merged interfaces and enums use the first declaration. A reopened
    // namespace shares its exports, but its private declarations stay local.
    const prior = previous.def;
    const sharedExport = def.namedExports?.some((name) => prior.namedExports?.includes(name));
    assert.ok(
      (def.type === 'Interface' || def.type === 'Enum') &&
        def.qualifiedName &&
        def.qualifiedName === prior.qualifiedName &&
        (parent === previous.parent || sharedExport),
      id + ' merges ' + previous.position + ' and ' + position,
    );
    const a = prior.declarationRange;
    const b = def.declarationRange;
    if (a.startLine < b.startLine || (a.startLine === b.startLine && a.startCol < b.startCol))
      return;
  }
  positions.set(id, { def, parent, position });
}

function publishedClassPositions(graph, classes, typeParameters) {
  // Type nodes carry a line. Use the actual graph bridge to recover their
  // declaration columns, even for local types sharing both line and name.
  const classPositions = new Map();
  const lookup = buildGraphNodeLookup(graph);
  for (const { def, parent } of classes) {
    const id = resolveDefGraphId(def.filePath, def, lookup);
    if (!id || !def.declarationRange) continue;
    const { startLine, startCol } = def.declarationRange;
    const position = def.filePath + '#' + startLine + ':' + startCol;
    registerTypePosition(classPositions, id, def, parent, position);
    if (def.type === 'Class' && def.typeParameters?.length) {
      typeParameters.edges.push({
        from: position,
        to: JSON.stringify(
          def.typeParameters.map(({ name, bound, defaultType }) => [
            name,
            bound ?? null,
            defaultType ?? null,
          ]),
        ),
      });
    }
  }
  return classPositions;
}

function graphIdentities(classPositions, owners) {
  function graphIdentity(node) {
    if (positionTypeLabels.has(node.label)) {
      const position = classPositions.get(node.id)?.position;
      assert.ok(position, 'No scope declaration for published type ' + node.id);
      return position;
    }
    return graphDeclaration(node);
  }
  function callableIdentity(node, callSource = false) {
    const owner = owners.get(node.id);
    if (node.label === 'Method' && ['Interface', 'Const', 'Variable'].includes(owner?.label))
      return graphDeclaration(node);
    return node.label === 'Method' && owner
      ? JSON.stringify([
          graphIdentity(owner),
          node.properties.isStatic === true,
          node.properties.name,
          ...(callSource ? [graphDeclaration(node)] : []),
        ])
      : graphIdentity(node);
  }
  return { graphIdentity, callableIdentity };
}

function recordPropertyAccess(result, graph, { graphIdentity, callableIdentity }) {
  for (const edge of graph.iterRelationshipsByType('ACCESSES')) {
    const caller = graph.getNode(edge.sourceId);
    const field = graph.getNode(edge.targetId);
    assert.ok(caller && field, 'Unpublished property access: ' + edge.id);
    const access = publishedPropertyAccess(edge);
    if (!access) continue; // The compiler selects the interface member, not runtime implementations.
    const { kind, start, end } = access;
    const report = result[kind === 'read' ? 'PROPERTY_READS' : 'PROPERTY_WRITES'];
    const target = graphIdentity(field);
    const owner = callableIdentity(caller);
    report.edges.push({ from: owner, to: target });
    report.sites.push({
      file: caller.properties.filePath,
      start,
      end,
      status: 'resolved',
      owner,
      ...(caller.label === 'Method' && { ownerDeclaration: graphDeclaration(caller) }),
      target,
    });
  }
}

function recordMethodFacts(result, graph, callableIdentity, methodReturns) {
  for (const node of graph.nodes) {
    if (node.label !== 'Method') continue;
    const { isAbstract, isStatic, parameterTypes } = node.properties;
    result.METHOD_FACTS.edges.push({
      from: callableIdentity(node),
      to: JSON.stringify([
        isAbstract,
        isStatic,
        parameterTypes ?? [],
        ...(isAbstract ? [methodReturns.get(graphDeclaration(node)) ?? null] : []),
      ]),
    });
  }
}

function recordInventory(result, graph, owners, { graphIdentity, callableIdentity }) {
  for (const node of graph.nodes) {
    if (!['Class', 'Interface', 'Method', 'Function'].includes(node.label)) continue;
    result.DECLARATIONS.edges.push({
      from: node.properties.filePath,
      to: node.label + ':' + node.properties.name + '@' + callableIdentity(node),
    });
  }
  for (const [id, owner] of owners) {
    const method = graph.getNode(id);
    if (method?.label === 'Method')
      result.HAS_METHOD.edges.push({ from: graphIdentity(owner), to: callableIdentity(method) });
  }
}

function reportedRelation(relation, edge, to) {
  if (relation === 'CALLS' && to.label === 'Property') return 'CALLABLE_PROPERTIES';
  if (relation === 'USES' && edge.reason === 'scope-resolution: value-ref')
    return to.label === 'Function' ? 'FUNCTION_VALUES' : undefined;
  return relation;
}

function recordRelationship(result, graph, relation, edge, context) {
  if (edge.reason === 'interface-dispatch' || edge.reason === 'interface-dispatch-self') return;
  if (
    relation === 'USES' &&
    !['scope-resolution: value-ref', 'scope-resolution: type-reference'].includes(edge.reason)
  )
    return;
  const from = graph.getNode(edge.sourceId);
  const to = graph.getNode(edge.targetId);
  assert.ok(from && to, 'Unpublished endpoint: ' + edge.id);
  const kind = reportedRelation(relation, edge, to);
  if (!kind) return;
  const { graphIdentity, callableIdentity, boundRanges } = context;
  const site = relationshipSite(relation, edge, from.properties.filePath);
  const key = site && siteKey(site);
  const endpoints = { from: callableIdentity(from, kind === 'CALLS'), to: callableIdentity(to) };
  if (kind === 'CALLS' && site) {
    endpoints.site = site;
    endpoints.declaration = graphIdentity(to);
  }
  result[kind].edges.push(endpoints);
  if (!site || site.start === site.end || (kind === 'CALLS' && boundRanges.has(key))) return;
  const binding = { ...site, status: 'resolved', target: graphIdentity(to) };
  if (kind !== 'CALLS') {
    binding.owner = endpoints.from;
    if (from.label === 'Method') binding.ownerDeclaration = graphDeclaration(from);
  }
  result[kind].sites.push(binding);
}

function graphReport(graph, bindings, options) {
  const { boundCalls, parameterCalls, classes, methodReturns, freeCalls } = bindings;
  const result = emptyReport();
  const positions = publishedClassPositions(graph, classes, result.CLASS_TYPE_PARAMETERS);
  const owners = publishedMethodOwners(graph);
  const identities = graphIdentities(positions, owners);
  result.PARAMETER_CALLS.sites = publishedParameterCalls(
    graph,
    parameterCalls,
    bindings.declared?.owners,
  );
  if (options.propertyAccess) recordPropertyAccess(result, graph, identities);
  if (options.methodFacts)
    recordMethodFacts(result, graph, identities.callableIdentity, methodReturns);
  if (options.inventory) recordInventory(result, graph, owners, identities);
  result.CALLS.sites = [...boundCalls];
  const context = {
    ...identities,
    boundRanges: new Set(boundCalls.map(siteKey)),
  };
  for (const relation of graphRelations) {
    for (const edge of graph.iterRelationshipsByType(relation)) {
      recordRelationship(result, graph, relation, edge, context);
    }
  }
  const freeCallSites = publishedFreeCalls(graph, freeCalls, identities.callableIdentity);
  return { observed: result, freeCallSites };
}

function siteKey(site) {
  return JSON.stringify([site.file, site.start, site.end]);
}

function checkMethodDeclarations(reference, edges) {
  const key = (site, target) => JSON.stringify([site.file, site.start, site.end, target]);
  const pending = new Map(
    reference.methodDeclarations?.map(({ site, target, declaration }) => [
      key(site, target),
      declaration,
    ]),
  );
  for (const { site, to, declaration } of edges) {
    if (!site) continue;
    const at = key(site, to);
    // Without a normalized receiver the published target is already the
    // declaration, including each overload of a merged interface.
    assert.equal(declaration, pending.get(at) ?? to, 'Published CALLS declaration at ' + at);
    pending.delete(at);
  }
  assert.equal(pending.size, 0, 'Missing published method declaration');
}

// Only an exact match at an unchecked construction site is outside the compiler's call contract.
function compareCallObservations(reference, calls, freeCallSites, failures) {
  const constructedTargets = new Map(
    reference.uncheckedMemberSites
      .filter((site) => site.constructedTarget)
      .map((site) => [siteKey(site), site.constructedTarget]),
  );
  const constructed = (site, target) =>
    site && target !== undefined && constructedTargets.get(siteKey(site)) === target;
  const edges = calls.edges.filter(({ site, declaration }) => !constructed(site, declaration));
  // Publication and lexical binding are independent observations. A missing
  // graph edge must not hide unrelated discrepancies in the same project.
  try {
    comparePublishedCalls(
      reference.publishedCalls,
      edges.map(({ from, to, site }) => ({
        ...(site && site.start !== site.end ? site : {}),
        caller: from,
        target: to,
      })),
      freeCallSites,
    );
    checkMethodDeclarations(reference, edges);
  } catch (error) {
    failures.push(error);
  }
  return {
    edges: edges.map(({ from, to }) => ({ from, to })),
    sites: calls.sites.filter((site) => !constructed(site, site.target)),
  };
}

// Free calls publish one edge per caller/target pair. Verify each contributing
// range before aggregation independently of the lexical binding at that site.
export function comparePublishedCalls(expected, published, freeCallSites) {
  // A member, alias or returned function can share a target with a direct call.
  // Only separate their compiler-proven spans if every site contributing
  // to the direct aggregate can be verified independently.
  // A wrapper and its inline callback can execute at the same source span.
  // The alias selects the wrapper, while its callback has a separate receipt.
  const row = (call) => JSON.stringify([siteKey(call), call.caller, call.target]);
  const locatedTargets = new Set(
    freeCallSites &&
      expected.filter((call) => call.member || call.alias || call.calledResult).map(row),
  );
  const pair = (call) =>
    JSON.stringify([call.caller, call.target, !!call.start && locatedTargets.has(row(call))]);
  const remaining = new Map();
  for (const call of expected) {
    const endpoints = pair(call);
    let sites = remaining.get(endpoints);
    if (!sites) {
      sites = new Set();
      remaining.set(endpoints, sites);
    }
    sites.add(row(call));
  }
  const located = new Set();
  const locatedPairs = new Set();
  const collapsed = new Set();
  for (const call of published) {
    const endpoints = pair(call);
    if (!call.start) {
      assert.ok(remaining.has(endpoints), 'Unexpected published CALLS ' + endpoints);
      assert.ok(!collapsed.has(endpoints), 'Duplicate published CALLS ' + endpoints);
      collapsed.add(endpoints);
      continue;
    }
    const site = row(call);
    assert.ok(!located.has(site), 'Duplicate published CALLS ' + site);
    assert.ok(remaining.get(endpoints)?.delete(site), 'Unexpected published CALLS ' + site);
    located.add(site);
    locatedPairs.add(endpoints);
  }
  for (const [endpoints, sites] of remaining) {
    assert.ok(
      !(collapsed.has(endpoints) && locatedPairs.has(endpoints)),
      'Mixed located and positionless CALLS ' + endpoints,
    );
    if (sites.size) assert.ok(collapsed.has(endpoints), 'Missing published CALLS ' + [...sites][0]);
    else assert.ok(!collapsed.has(endpoints), 'Duplicate published CALLS ' + endpoints);
  }
  if (!freeCallSites) return;
  for (const call of freeCallSites) {
    const site = row(call);
    assert.ok(remaining.get(pair(call))?.delete(site), 'Unexpected aggregated CALLS ' + site);
  }
  for (const sites of remaining.values()) {
    assert.equal(sites.size, 0, 'Missing aggregated CALLS ' + sites.values().next().value);
  }
}

function publishedParameterCalls(graph, calls, owners = null) {
  if (!calls.length && !owners) return [];
  const signatures = owners ?? new Map();
  for (const node of graph.iterNodes()) {
    if (
      (node.label === 'Method' || node.label === 'Function') &&
      Array.isArray(node.properties.parameterTypes) &&
      Number.isInteger(node.properties.startColumn)
    ) {
      signatures.set(graphDeclaration(node), node.properties.parameterTypes);
    }
  }
  return calls.map(({ formal, ...site }) => {
    const annotation = signatures.get(formal.owner)?.[formal.index];
    assert.ok(annotation, 'Missing published parameter type at ' + formal.declaration);
    // The graph stores the nominal name for typed parameters. A complete
    // application also needs the original arguments from that same formal.
    const spelling =
      formal.spelling && tsAppliedName(formal.spelling) === annotation
        ? formal.spelling
        : annotation;
    return { ...site, target: JSON.stringify([formal.declaration, spelling]) };
  });
}

// A local function and a copied import can enter the flow differently.
// The source identifier and its destination must both match at the call.
function choiceObserver(file, reports) {
  const inputs = new Map();
  return {
    input(site) {
      if (site.kind !== 'copy' && site.kind !== 'seed') return;
      const key = JSON.stringify([site.destination.inScope, site.destination.name]);
      const list = inputs.get(key) ?? [];
      const copied = site.kind === 'copy';
      list.push({
        alias: bindingRange(file, site.destination.atRange),
        source: bindingRange(file, copied ? site.source.atRange : site.targetRange),
        name: copied ? site.source.name : site.targetName,
        kind: site.targetQualifiedName ? 'property' : 'binding',
      });
      inputs.set(key, list);
    },
    invoke(site, scope) {
      if (!scope) return;
      const at = bindingRange(file, site.callSite);
      if (!reports.choices.has(siteKey(at))) return;
      const key = JSON.stringify([scope.id, site.callee.name]);
      for (const input of inputs.get(key) ?? []) reports.origins.push({ site: at, ...input });
    },
  };
}

function verifyOrigins(choices, observed, origins) {
  const bySite = new Map(choices.map((choice) => [siteKey(choice.site), choice]));
  assert.equal(bySite.size, choices.length);
  const key = (site, status, target) => JSON.stringify([siteKey(site), status, target]);
  const seen = new Set();
  const calls = [];
  for (const site of observed.CALLS.sites) {
    const binding = key(site, site.status, site.target);
    assert.ok(!seen.has(binding), 'Duplicate callable binding ' + binding);
    seen.add(binding);
    if (bySite.has(siteKey(site))) calls.push(binding);
  }
  if (!choices.length) return bySite;
  const rows = (values) =>
    values
      .map(({ site, alias, source, name, kind }) =>
        JSON.stringify([siteKey(site), siteKey(alias), siteKey(source), name, kind]),
      )
      .sort(compareCodeUnits);
  assert.deepEqual(
    rows(origins),
    rows(choices.flatMap((choice) => choice.origins)),
    'Callable origins',
  );
  calls.sort(compareCodeUnits);
  assert.deepEqual(
    calls,
    choices
      .flatMap(({ site, targets }) => targets.map((target) => key(site, 'resolved', target)))
      .sort(compareCodeUnits),
    'Callable bindings',
  );
  return bySite;
}

// Keep the selected signatures in the original compiler report. Only the
// comparison of executable calls needs one record per possible declaration.
export function executableCallReport(reference, observed, origins, evidence = null) {
  const signaturesOrInputs =
    reference.callableChoices || reference.declaredCallbacks || reference.callbackInputs;
  if (!signaturesOrInputs && !reference.callbacks) return reference;
  const bySite = verifyOrigins(reference.callableChoices ?? [], observed, origins);
  if (!signaturesOrInputs) return reference;
  const signatures = reference.declaredCallbacks ?? [];
  const pending = new Map(signatures.map((proof) => [siteKey(proof.site), proof]));
  assert.equal(pending.size, signatures.length, 'Duplicate declaration-only invocation');
  const publishedCalls = [];
  const CALLS = { sites: [], edges: [] };
  assert.equal(reference.CALLS.sites.length, reference.publishedCalls.length);
  assert.equal(reference.CALLS.edges.length, reference.publishedCalls.length);
  for (const [i, call] of reference.publishedCalls.entries()) {
    const site = reference.CALLS.sites[i];
    const edge = reference.CALLS.edges[i];
    const key = siteKey(call);
    const choice = bySite.get(key);
    const proof = pending.get(key);
    if (proof) {
      assert.ok(!choice, 'Conflicting signature evidence');
      const { caller, target } = checkSignature(proof, observed, evidence);
      assert.equal(key, siteKey(site));
      assert.equal(site.status, 'resolved');
      assert.equal(site.target, target);
      assert.equal(call.target, target);
      assert.equal(call.caller, caller);
      assert.deepEqual(edge, { from: caller, to: target });
      pending.delete(key);
      continue;
    }
    if (!choice) {
      publishedCalls.push(call);
      CALLS.sites.push(site);
      CALLS.edges.push(edge);
      continue;
    }
    assert.equal(siteKey(call), siteKey(site));
    assert.equal(site.status, 'resolved');
    checkChoiceSignature(choice, observed, evidence);
    assert.equal(call.target, choice.signature);
    assert.equal(site.target, choice.signature);
    assert.deepEqual(edge, { from: call.caller, to: choice.signature });
    bySite.delete(siteKey(call));
    for (const target of choice.targets) {
      publishedCalls.push({ ...call, alias: choice.alias, target });
      CALLS.sites.push({ ...site, target });
      CALLS.edges.push({ from: call.caller, to: target });
    }
  }
  assert.equal(pending.size, 0, 'Missing declaration-only invocation');
  assert.equal(bySite.size, 0, 'Missing selected signature');
  for (const { site, caller, form } of suppliedCallbacks(reference, observed, evidence)) {
    publishedCalls.push({ ...site, caller, ...form });
    CALLS.sites.push(site);
    CALLS.edges.push({ from: caller, to: site.target });
  }
  return { ...reference, publishedCalls, CALLS };
}

function parameterInvocations(file, indexes, reports, declared) {
  const choices = reports.choices && choiceObserver(file.filePath, reports);
  const formals = new Map();
  for (const site of file.callableFlowSites ?? []) {
    choices?.input(site);
    declared?.flow(site);
    if (site.kind !== 'formal') continue;
    const scope = indexes.scopeTree.getScope(site.binding.inScope);
    const owner = scope?.ownedDefs.find(
      (def) =>
        def.declarationRange?.startLine === site.ownerRange.startLine &&
        def.declarationRange?.startCol === site.ownerRange.startCol,
    );
    if (!owner?.parameterTypes?.[site.parameterIndex]) continue;
    const name = site.binding.atRange;
    const binding = scope.typeBindings.get(site.binding.name);
    formals.set(JSON.stringify([scope.id, site.binding.name]), {
      spelling:
        binding?.source === 'parameter-annotation'
          ? (binding.declaredSpelling ?? binding.rawName)
          : undefined,
      declaration: file.filePath + '#' + name.startLine + ':' + name.startCol,
      owner: file.filePath + '#' + site.ownerRange.startLine + ':' + site.ownerRange.startCol,
      index: site.parameterIndex,
    });
  }
  const calls = [];
  for (const site of file.callableFlowSites ?? []) {
    if (site.kind !== 'invoke' || site.invocationKind !== 'indirect') continue;
    const { scope } = lookupNameClaim(site.callee.inScope, site.callee.name, indexes, {
      purpose: 'value',
      position: site.callee.atRange,
    });
    choices?.invoke(site, scope);
    const formal = scope && formals.get(JSON.stringify([scope.id, site.callee.name]));
    if (!formal) continue;
    const range = site.callSite;
    calls.push({
      file: file.filePath,
      start: range.startLine + ':' + range.startCol,
      end: range.endLine + ':' + range.endCol,
      status: 'resolved',
      formal,
    });
  }
  return calls;
}

function bindingRange(file, { startLine, startCol, endLine, endCol }) {
  return { file, start: startLine + ':' + startCol, end: endLine + ':' + endCol };
}

function boundTypeParameter(site, scopeTree) {
  for (let scope = scopeTree.getScope(site.inScope); scope; scope = scopeTree.getParent(scope.id)) {
    const owner = scope.ownedDefs.find(
      (def) =>
        def.declarationRange?.startLine === scope.range.startLine &&
        def.declarationRange?.startCol === scope.range.startCol &&
        def.typeParameters?.some((parameter) => parameter.name === site.name),
    );
    const name =
      owner?.nameRange ??
      (scope.typeParameters?.some((parameter) => parameter.name === site.name) && scope.range);
    if (name) return scope.filePath + '#' + name.startLine + ':' + name.startCol + '/' + site.name;
  }
}

function recordReferenceBinding(file, site, binding, scopeTree, definitions, reports) {
  if (binding?.basis === 'type-parameter') {
    const target = boundTypeParameter(site, scopeTree);
    if (target) {
      reports.typeParameters.push({
        ...bindingRange(file, site.atRange),
        status: 'type-parameter',
        target,
      });
    }
  }
  if (!['call', 'read'].includes(site.kind)) return;
  const isCall = site.kind === 'call';
  if (binding?.status !== 'resolved') {
    if (isCall && ['blocked', 'unresolved'].includes(binding?.status)) {
      reports.unbound.push({ ...bindingRange(file, site.atRange), status: 'unresolved' });
    }
    return;
  }
  const sites = isCall ? reports.boundCalls : reports.reads;
  for (const id of binding.targetDefIds) {
    const def = definitions.get(id);
    const range = isCall ? def?.declarationRange : def?.nameRange;
    if (!range || (isCall && !['Function', 'Method', 'Class'].includes(def.type))) continue;
    sites.push({
      ...bindingRange(file, site.atRange),
      status: 'resolved',
      target: def.filePath + '#' + range.startLine + ':' + range.startCol,
    });
  }
}

function recordBindings(observation, reports, classes, methodReturns) {
  const definitions = new Map(
    observation.parsedFiles.flatMap((file) => file.localDefs.map((def) => [def.nodeId, def])),
  );
  for (const file of observation.parsedFiles) {
    // Keep context definitions for cross-file targets. Observe each file in its own pass.
    if (observation.indexes.nameFallbackFiles?.has(file.filePath) === false) continue;
    recordDeclarationPositions(file, classes, methodReturns);
    reports.callbacks?.observe(file, observation.indexes.scopeTree);
    const declared = observeCallbackTypes(
      file,
      observation.indexes,
      bindingRange,
      reports.declared,
    );
    reports.parameterCalls.push(
      ...parameterInvocations(file, observation.indexes, reports, declared),
    );
    if (declared) for (const site of file.referenceSites) declared.call(site);
  }
  // A provider can select a declaration for a call on a returned value after
  // lexical binding. Its full invocation is absent from the original captures.
  const { scopeTree, nameFallbackFiles } = observation.indexes;
  for (const [site, binding] of observation.referenceBindings) {
    const file = scopeTree.getScope(site.inScope)?.filePath;
    if (!file || nameFallbackFiles?.has(file) === false) continue;
    recordReferenceBinding(file, site, binding, scopeTree, definitions, reports);
  }
}

const fixturesDirectory = fileURLToPath(new URL('../../../test/fixtures/', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('./projects.json', import.meta.url), 'utf8'));

function recordDeclarationPositions(file, classes, methodReturns) {
  for (const { ownedDefs, parent } of file.scopes) {
    for (const def of ownedDefs) {
      if (positionTypeLabels.has(def.type)) classes.push({ def, parent });
      if (methodReturns && def.type === 'Method' && def.declarationRange) {
        const { startLine, startCol } = def.declarationRange;
        methodReturns.set(file.filePath + '#' + startLine + ':' + startCol, def.returnType);
      }
    }
  }
}

// Non-call edges with source ranges must agree on the owning declaration
// at each site. CALLS compares owners separately before aggregation.
const ownedSites = new Set([
  'USES',
  'CALLABLE_PROPERTIES',
  'FUNCTION_VALUES',
  'PROPERTY_READS',
  'PROPERTY_WRITES',
]);

function comparisonReport(producer, relation, report, exactOwners) {
  if (!ownedSites.has(relation)) return { producer, ...report };
  const sites = report.sites.map((site) => {
    const pair = [site.owner, site.target];
    if (exactOwners.has(siteKey(site))) pair.push(site.ownerDeclaration);
    assert.ok(
      pair.every((value) => typeof value === 'string' && value.trim()),
      'Incomplete ' + relation + ' reference at ' + siteKey(site),
    );
    return { ...site, target: JSON.stringify(pair) };
  });
  return { producer, sites, edges: report.edges };
}

export async function compareProject(
  root,
  { onCompilerReport, ...options } = {},
  expectedDiagnostics = [],
  onReports = null,
) {
  const key = path.relative(fixturesDirectory, root).split(path.sep).join('/');
  const inventory = manifest.declarationInventory.includes(key);
  const methodFacts = manifest.methodFacts.includes(key);
  const propertyAccess = manifest.propertyAccess.includes(key);
  const reference = compilerReport(root, expectedDiagnostics, inventory, {
    methodFacts,
    propertyAccess,
    projects: manifest.compilerProjects[key],
  });
  // Graph extraction can fail before the full observation callback runs.
  onCompilerReport?.(reference);
  assert.ok(
    relations.some((kind) => reference[kind].edges.length || reference[kind].sites.length),
    root + ': TypeScript reported no project-local declarations at any reference',
  );
  const bindings = {
    callbacks: callbackObserver(reference, bindingRange),
    declared: callbackTypeFacts(reference),
    choices:
      reference.callableChoices &&
      new Set(reference.callableChoices.map((choice) => siteKey(choice.site))),
    origins: [],
    boundCalls: [],
    freeCalls: [],
    parameterCalls: [],
    typeParameters: [],
    reads: [],
    unbound: [],
  };
  const classes = [];
  const methodReturns = new Map();
  const pipeline = await runPipelineFromRepo(root, () => {}, {
    ...options,
    // Keep local declarations observable when a property read could bind to a same-named variable.
    ...(propertyAccess ? { keepLocalValueSymbols: true } : {}),
    onFreeCallSite(site) {
      bindings.freeCalls.push(site);
      options.onFreeCallSite?.(site);
    },
    onScopeResolved(observation) {
      recordBindings(observation, bindings, classes, methodFacts ? methodReturns : undefined);
    },
  });
  const { observed, freeCallSites } = graphReport(
    pipeline.graph,
    { ...bindings, classes, methodReturns },
    { inventory, methodFacts, propertyAccess },
  );
  observed.TYPE_PARAMETER_USES.sites = bindings.typeParameters;
  // Each compiler-selected variable read must have a binding at the same range.
  // The observer also sees property reads, argument reads and other syntax.
  const rejectedLocations = new Set(reference.REJECTED_CALLS.sites.map(siteKey));
  observed.REJECTED_CALLS.sites = bindings.unbound.filter((site) =>
    rejectedLocations.has(siteKey(site)),
  );
  const checkedReads = new Set(reference.VARIABLE_READS.sites.map(siteKey));
  observed.VARIABLE_READS.sites = bindings.reads.filter((site) => checkedReads.has(siteKey(site)));
  // Collect every independent observation before the first comparison can throw.
  onReports?.({
    reference,
    observed,
    publishedCalls: observed.CALLS.edges,
    freeCallSites,
    callableOrigins: bindings.origins,
    callbackEvidence: bindings.callbacks?.evidence,
    declaredEvidence: bindings.declared,
  });
  const failures = [];
  // The audit retains observed, including the original source ranges on published calls.
  let expected = reference;
  let actualReports = observed;
  try {
    expected = executableCallReport(reference, observed, bindings.origins, bindings.declared);
    ({ expected, actual: actualReports } = callbackReports(
      expected,
      observed,
      bindings.callbacks?.evidence,
    ));
  } catch (error) {
    failures.push(error);
  }
  const calls = compareCallObservations(expected, observed.CALLS, freeCallSites, failures);
  for (const relation of relations) {
    const actual = relation === 'CALLS' ? calls : actualReports[relation];
    try {
      if (!expected[relation].edges.length && !expected[relation].sites.length) {
        assert.deepEqual(actual, { sites: [], edges: [] }, root + ': unexpected ' + relation);
        continue;
      }
      const exactOwners = new Set(
        expected[relation].sites.filter((site) => site.ownerDeclaration).map(siteKey),
      );
      compareReports(
        comparisonReport('TypeScript', relation, expected[relation], exactOwners),
        comparisonReport('GitNexus', relation, actual, exactOwners),
      );
    } catch (cause) {
      failures.push(new Error(path.basename(root) + ' ' + relation, { cause }));
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length)
    throw new AggregateError(failures, failures.map((error) => error.message).join('\n'));
  return {
    pipeline,
    ...(expected !== reference && {
      executableCalls: { ...expected.CALLS, publishedCalls: expected.publishedCalls },
    }),
    ...(actualReports.CALLABLE_PROPERTIES !== observed.CALLABLE_PROPERTIES && {
      callbackProperties: actualReports.CALLABLE_PROPERTIES,
    }),
    counts: Object.fromEntries(
      relations.map((kind) => [kind, reference[kind].sites.length || reference[kind].edges.length]),
    ),
  };
}

export async function compareProjects(fixtures, diagnostics, diagnosticsOnly = new Set()) {
  assert.ok(fixtures.length, 'No TypeScript fixtures found');
  // Each fixture owns a compiler and a graph pipeline. Finish one before opening the next.
  const outcomes = await Array.fromAsync(fixtures, async (root) => {
    const key = path.relative(fixturesDirectory, root).split(path.sep).join('/');
    try {
      if (diagnosticsOnly.has(key)) {
        compilerReport(root, diagnostics[key]);
        console.log(path.basename(root), 'TypeScript diagnostics only');
      } else {
        const { counts } = await compareProject(root, {}, diagnostics[key]);
        console.log(path.basename(root), counts);
      }
    } catch (cause) {
      return new Error(path.basename(root), { cause });
    }
  });
  const failures = outcomes.filter((failure) => failure !== undefined);
  if (failures.length)
    throw new AggregateError(failures, `${failures.length} TypeScript conformance fixtures failed`);
}

export function registeredTypeScriptProjects() {
  const corpus = path.join(fixturesDirectory, 'compiler-conformance');
  return [
    ...readdirSync(corpus, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('typescript-'))
      .map((entry) => 'compiler-conformance/' + entry.name),
    ...manifest.projects,
    ...manifest.diagnosticsOnly,
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const controls = ['controls.test.mjs', 'capture-controls.test.mjs', 'product/mcp-tools.ts'].map(
    (file) => fileURLToPath(new URL(file, import.meta.url)),
  );
  runTestFiles(controls, { serial: false });

  const diagnostics = JSON.parse(
    readFileSync(new URL('./diagnostics.json', import.meta.url), 'utf8'),
  );
  if (process.argv.length > 2) {
    await compareProjects(
      process.argv.slice(2).map((dir) => path.resolve(dir)),
      diagnostics,
    );
  } else {
    const projects = registeredTypeScriptProjects();
    const registered = new Set(projects);
    assert.equal(registered.size, projects.length, 'Duplicate TypeScript project registration');
    for (const key of Object.keys(diagnostics))
      assert.ok(registered.has(key), 'Diagnostics for an unregistered TypeScript project: ' + key);
    await compareProjects(
      projects.map((key) => path.join(fixturesDirectory, key)),
      diagnostics,
      new Set(manifest.diagnosticsOnly),
    );
    // Each suite may launch both a native compiler and a parse worker.
    // Leave small hosts serial and cap larger hosts at two test processes.
    runResolutionChecks(import.meta.url, {
      parallel: availableParallelism() > 1 && process.availableMemory() >= 4 * 1024 ** 3,
    });
  }
}
