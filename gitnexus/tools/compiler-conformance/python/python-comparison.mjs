import assert from 'node:assert/strict';
import { compareReports } from '../compare.mjs';

const siteKey = ({ file, start, end }) => JSON.stringify([file, start, end]);
const negativeKey = (site) => JSON.stringify([siteKey(site), site.status, site.exception]);
const factKey = (site) =>
  JSON.stringify([site.file, site.start, site.end, site.owner, site.target]);
const pairKey = (from, to) => JSON.stringify([from, to]);
const display = ({ file, start, end }) => `${file}:${start}..${end}`;
const callableLabels = new Set(['Class', 'Method', 'Function', 'Constructor', 'Interface']);
const negativeStatuses = new Set(['external', 'raises']);

function graphLocation(node, declarations) {
  assert.ok(node, 'CALLS edge has a missing endpoint');
  const { filePath, name, startLine, startColumn } = node.properties;
  if (node.label === 'File') return filePath;
  assert.ok(filePath && Number.isInteger(startLine), `Missing declaration position for ${node.id}`);
  if (!callableLabels.has(node.label)) return node.id;
  if (Number.isInteger(startColumn)) return `${filePath}#${startLine + 1}:${startColumn}`;
  // Some type nodes publish only their declaration line. Resolve its column
  // from the uniquely named AST declaration on that same line, even in dead code.
  const matches = declarations.filter(
    (d) => d.file === filePath && d.line === startLine + 1 && d.name === name,
  );
  assert.equal(matches.length, 1, `No unique declaration for ${node.id} on line ${startLine + 1}`);
  return matches[0].target;
}

function definitionLocation(id) {
  if (!id.startsWith('def:')) return id;
  const end = id.lastIndexOf(':');
  const start = id.lastIndexOf(':', end - 1);
  const location = id.slice(4, start);
  return callableLabels.has(id.slice(start + 1, end)) && /#\d+:\d+$/u.test(location)
    ? location
    : id;
}

/** Graph endpoints observed before edge collapse and explicit provider call outcomes. */
export function* callTargetBindings(pipeline) {
  yield* pipeline.freeCallBindings ?? [];
  for (const outcome of pipeline.resolutionOutcomes) {
    if (!outcome.targetId || (outcome.siteKind && outcome.siteKind !== 'call')) continue;
    if (outcome.kind === 'resolved' || outcome.kind === 'fallback-guessed') yield outcome;
  }
}

function resolutionClaims(pipeline, source, declarations) {
  const claims = [];
  for (const outcome of callTargetBindings(pipeline)) {
    if (!outcome.filePath.endsWith('.py')) continue;
    const { startLine, startCol, endLine, endCol } = outcome.range;
    const range = {
      file: outcome.filePath,
      start: `${startLine}:${startCol}`,
      end: `${endLine}:${endCol}`,
    };
    const site = source.get(siteKey(range));
    assert.ok(site, `Resolution at a range outside the explicit call inventory: ${display(range)}`);
    const node = pipeline.graph.getNode(outcome.targetId);
    const target = node ? graphLocation(node, declarations) : definitionLocation(outcome.targetId);
    assert.ok(target, `Missing resolution declaration ${outcome.targetId} at ${display(site)}`);
    const owner = outcome.callerId
      ? graphLocation(pipeline.graph.getNode(outcome.callerId), declarations)
      : site.owner;
    claims.push({ ...site, owner, target, status: 'resolved' });
  }
  return claims;
}

function edgeRange(edge, caller, target) {
  const prefix = `rel:CALLS:${caller.id}->${target.id}`;
  assert.ok(
    edge.id === prefix || edge.id.startsWith(prefix + ':'),
    `Unknown CALLS identity ${edge.id}`,
  );
  if (edge.id === prefix) return undefined;
  const match = /^:(\d+:\d+)(?::(\d+:\d+))?$/u.exec(edge.id.slice(prefix.length));
  assert.ok(match, `Invalid CALLS range ${edge.id}`);
  return { file: caller.properties.filePath, start: match[1], end: match[2] };
}

function publishedSites(edge, claims, source, range, owner, target) {
  if (range?.end && range.start !== range.end) {
    return [{ ...range, owner, target, status: 'resolved' }];
  }
  const matching = claims.filter(
    (site) =>
      site.owner === owner &&
      site.target === target &&
      (!range || (site.file === range.file && site.start === range.start)),
  );
  if (matching.length) {
    if (range)
      assert.equal(
        new Set(matching.map(siteKey)).size,
        1,
        `Ambiguous point-only CALLS edge ${edge.id}`,
      );
    return matching;
  }
  if (range) {
    const candidates = [...source.values()].filter(
      (site) => site.owner === owner && site.file === range.file && site.start === range.start,
    );
    if (candidates.length === 1) return [{ ...candidates[0], owner, target, status: 'resolved' }];
  }
  assert.fail(`CALLS edge has no attributable call range: ${edge.id} (${owner} -> ${target})`);
}

/** Join the product's ranged bindings and its independently published graph. */
function sourceInventory(reference, config) {
  const source = new Map(reference.calls.map((site) => [siteKey(site), site]));
  for (const product of config.productCalls ?? []) {
    const key = siteKey(product);
    const operand = reference.operands.find((item) => siteKey(item) === key);
    // A configured keyword names the parameter; without one the position decides.
    assert.ok(
      typeof product.source === 'string' &&
        operand?.source === product.source &&
        (product.keyword === undefined || operand.keyword === product.keyword) &&
        !source.has(key),
      `Expected a passed callable at ${display(product)}`,
    );
    assert.ok(
      product.reason?.trim() && product.product?.trim(),
      `Framework dependency needs a reason and a product check: ${display(product)}`,
    );
    assert.ok(
      reference.declarations.some((decl) => decl.target === product.owner),
      `Unknown framework caller ${product.owner}`,
    );
    assert.ok(
      reference.declarations.some((decl) => decl.target === product.target),
      `Unknown framework target ${product.target}`,
    );
    source.set(key, product);
  }
  return source;
}

function recordPublishedSites(sites, matches, edge) {
  for (const [key, site] of new Map(matches.map((s) => [factKey(s), s]))) {
    assert.ok(!sites.has(key), `Duplicate CALLS publication at ${display(site)}: ${edge.id}`);
    sites.set(key, site);
  }
}

export function pythonProductReport(reference, pipeline, config = {}) {
  const source = sourceInventory(reference, config);
  const claims = resolutionClaims(pipeline, source, reference.declarations);
  const sites = new Map();
  const edges = new Map();
  for (const edge of pipeline.graph.iterRelationshipsByType('CALLS')) {
    const caller = pipeline.graph.getNode(edge.sourceId);
    assert.ok(caller, `Missing CALLS source ${edge.sourceId}`);
    if (!caller.properties.filePath.endsWith('.py')) continue;
    const callee = pipeline.graph.getNode(edge.targetId);
    const owner = graphLocation(caller, reference.declarations);
    const target = graphLocation(callee, reference.declarations);
    const range = edgeRange(edge, caller, callee);
    recordPublishedSites(sites, publishedSites(edge, claims, source, range, owner, target), edge);
    edges.set(pairKey(owner, target), { from: owner, to: target });
  }
  return { producer: 'GitNexus', sites: [...sites.values()], edges: [...edges.values()], claims };
}

function removeDeclinedTargets(sites, call, decline) {
  const targets = decline.targets ?? [decline.target];
  assert.ok(
    call && decline.reason?.trim() && decline.product?.trim(),
    `Invalid decline at ${display(decline)}`,
  );
  assert.ok(
    Array.isArray(targets) && targets.length && !(decline.targets && decline.target),
    `Expected target or targets at ${display(decline)}`,
  );
  for (const target of targets) {
    assert.ok(
      sites.delete(factKey({ ...call, target })),
      `Declined target was not observed by CPython: ${display(decline)} -> ${target}`,
    );
  }
}

function expectedSites(reference, config) {
  const sites = new Map(reference.sites.map((site) => [factKey(site), site]));
  const inventory = new Map(reference.calls.map((site) => [siteKey(site), site]));
  const observed = new Set([...reference.sites, ...reference.observations].map(siteKey));
  for (const decline of config.declines ?? []) {
    removeDeclinedTargets(sites, inventory.get(siteKey(decline)), decline);
  }
  for (const gap of config.unexecuted ?? []) {
    const key = siteKey(gap);
    const call = inventory.get(key);
    assert.ok(
      call && gap.reason?.trim() && gap.product?.trim(),
      `Invalid unexecuted call exception: ${display(gap)}`,
    );
    assert.ok(!observed.has(key), `Unexecuted exception is now covered: ${display(gap)}`);
    for (const target of gap.targets ?? []) {
      assert.ok(
        reference.declarations.some((decl) => decl.target === target),
        `Unknown unexecuted target ${target}`,
      );
      const site = { ...call, target, status: 'resolved' };
      sites.set(factKey(site), site);
    }
  }
  return [
    ...sites.values(),
    ...(config.productCalls ?? []).map((s) => ({ ...s, status: 'resolved' })),
  ];
}

function verifyNegativeSites(reference, config) {
  for (const negative of config.negativeSites ?? []) {
    assert.ok(negativeStatuses.has(negative.status), `Invalid negative status ${negative.status}`);
    // The exception class is part of a pin, so coverage and observation agree on one key.
    assert.ok(
      negative.status === 'raises' ? negative.exception : negative.exception === undefined,
      negative.status === 'raises'
        ? `A raising site needs an exception class at ${display(negative)}`
        : `An external site names no exception at ${display(negative)}`,
    );
    const found = reference.observations.some(
      (observed) => negativeKey(observed) === negativeKey(negative),
    );
    assert.ok(
      found,
      `CPython did not observe ${negative.status} ${negative.exception ?? ''} at ${display(negative)}`,
    );
  }
}

/** Production fixtures account for every source call, including calls with no published edge. */
export function verifyDriverCoverage(reference, config) {
  const accounted = new Set(
    [...reference.sites, ...reference.observations, ...(config.unexecuted ?? [])].map(siteKey),
  );
  for (const site of reference.calls) {
    assert.ok(accounted.has(siteKey(site)), `Driver did not exercise ${display(site)}`);
  }
  const pinned = new Set((config.negativeSites ?? []).map(negativeKey));
  for (const observation of reference.observations) {
    assert.ok(
      pinned.has(negativeKey(observation)),
      `Unpinned CPython ${observation.status} at ${display(observation)}`,
    );
  }
}

function identitySite(site) {
  // compareReports compares the site and target as a single fact. Include
  // the owning declaration so exchanging two callers cannot cancel out.
  return { ...site, target: pairKey(site.owner, site.target) };
}

export function comparePythonReports(reference, product, config = {}) {
  verifyNegativeSites(reference, config);
  const sites = expectedSites(reference, config);
  const expected = new Set(sites.map(factKey));
  for (const claim of product.claims ?? []) {
    assert.ok(
      expected.has(factKey(claim)),
      `Unexpected GitNexus binding at ${display(claim)}: ${claim.owner} -> ${claim.target}`,
    );
  }
  const edges = sites.map((site) => ({ from: site.owner, to: site.target }));
  if (sites.length) {
    compareReports(
      { producer: 'CPython', sites: sites.map(identitySite), edges },
      { producer: 'GitNexus', sites: product.sites.map(identitySite), edges: product.edges },
    );
    return;
  }
  for (const site of product.sites)
    assert.fail(`Unexpected in GitNexus: ${display(site)} ${site.owner} -> ${site.target}`);
  assert.deepEqual(
    product.edges,
    [],
    'Unexpected in GitNexus: CALLS edges in a negative-only fixture',
  );
}
