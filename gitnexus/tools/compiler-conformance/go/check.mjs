import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compareReports } from '../compare.mjs';
import { goCallReport, runGoOracle } from './go-report.mjs';
import { runPipelineFromRepo } from '../../../dist/core/ingestion/pipeline.js';
import { resolveDefGraphId } from '../../../dist/core/ingestion/scope-resolution/graph-bridge/ids.js';
import { buildGraphNodeLookup } from '../../../dist/core/ingestion/scope-resolution/graph-bridge/node-lookup.js';

const GO_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_PACKAGE_DIR = path.resolve(GO_DIR, '../../..');
const CONFORMANCE_FIXTURES_DIR = path.join(REPO_PACKAGE_DIR, 'test/fixtures/compiler-conformance');
const LANG_RESOLUTION_DIR = path.join(REPO_PACKAGE_DIR, 'test/fixtures/lang-resolution');
const NATIVE_REPORTER = path.join(GO_DIR, '../java/native-reporter.mjs');

const DECLARATION_KINDS = new Set(['Struct', 'Interface', 'Function', 'Method']);

function normalizePath(filePath) {
  return String(filePath).replaceAll('\\', '/').replace(/^\.\//, '');
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function formatRangePoint(line, col) {
  return `${line}:${col}`;
}

function compareSets(label, expectedItems, actualItems, format = (item) => item) {
  const expected = new Set(expectedItems);
  const actual = new Set(actualItems);
  const missing = [...expected]
    .filter((item) => !actual.has(item))
    .sort((a, b) => a.localeCompare(b));
  const unexpected = [...actual]
    .filter((item) => !expected.has(item))
    .sort((a, b) => a.localeCompare(b));
  if (missing.length === 0 && unexpected.length === 0) return;

  const lines = [`${label} mismatch:`];
  if (missing.length > 0) {
    lines.push(`  missing (${missing.length}):`);
    for (const item of missing) lines.push(`    - ${format(item)}`);
  }
  if (unexpected.length > 0) {
    lines.push(`  unexpected (${unexpected.length}):`);
    for (const item of unexpected) lines.push(`    + ${format(item)}`);
  }
  throw new Error(lines.join('\n'));
}

function recordLocalDecl(parsedFilePath, relFile, def, graph, nodeLookup, state) {
  const graphId = resolveDefGraphId(parsedFilePath, def, nodeLookup);
  if (def.type === 'Property') {
    if (graphId) {
      const propName = def.qualifiedName ?? def.name;
      state.propertyKeyByGraphId.set(graphId, `${relFile}#${propName}`);
    }
    return;
  }
  if (!DECLARATION_KINDS.has(def.type) || !def.declarationRange) return;
  const canonical = `${relFile}#${def.declarationRange.startLine}:${def.declarationRange.startCol}`;
  state.defCanonicalById.set(def.nodeId, canonical);
  if (graphId) {
    state.graphIdToCanonical.set(graphId, canonical);
  }
  const graphNode = graphId ? graph.getNode(graphId) : undefined;
  const fallbackName =
    typeof def.qualifiedName === 'string' ? def.qualifiedName.split('.').pop() : undefined;
  state.declarations.set(canonical, {
    id: canonical,
    kind: def.type,
    name: graphNode?.properties?.name ?? fallbackName,
    file: relFile,
    isExported: graphNode?.properties?.isExported ?? undefined,
  });
}

function registerFallbackDeclarations(graph, state) {
  for (const node of graph.iterNodes()) {
    if (!DECLARATION_KINDS.has(node.label) || state.graphIdToCanonical.has(node.id)) continue;
    const relFile = normalizePath(node.properties.filePath);
    const col = Number.isInteger(node.properties.startColumn) ? node.properties.startColumn : 0;
    const canonical = `${relFile}#${(node.properties.startLine ?? 0) + 1}:${col}`;
    state.graphIdToCanonical.set(node.id, canonical);
    if (!state.declarations.has(canonical)) {
      state.declarations.set(canonical, {
        id: canonical,
        kind: node.label,
        name: node.properties.name,
        file: relFile,
        isExported: node.properties.isExported ?? undefined,
      });
    }
  }
}

function resolveSiteFile(site) {
  const directFile = normalizePath(site.filePath ?? '');
  if (directFile) return directFile;
  // ReferenceSite carries inScope whose prefix is `scope:<file>#...` when filePath is omitted
  if (typeof site.inScope !== 'string' || !site.inScope.startsWith('scope:')) return '';
  const rest = site.inScope.slice('scope:'.length);
  const hash = rest.indexOf('#');
  return hash >= 0 ? normalizePath(rest.slice(0, hash)) : '';
}

function collectCallSites(observation, defCanonicalById) {
  const sites = [];
  for (const [site, binding] of observation.referenceBindings) {
    if (site.kind !== 'call') continue;
    const start = formatRangePoint(site.atRange.startLine, site.atRange.startCol);
    const end = formatRangePoint(site.atRange.endLine, site.atRange.endCol);
    const file = resolveSiteFile(site);

    if (binding.status === 'ambiguous') {
      sites.push({ file, start, end, status: 'ambiguous' });
      continue;
    }
    if (binding.status !== 'resolved') continue;

    for (const targetDefId of binding.targetDefIds ?? []) {
      const target = defCanonicalById.get(targetDefId);
      if (target) {
        sites.push({ file, start, end, status: 'resolved', target });
      }
    }
  }
  return sites;
}

function collectFileIds(graph) {
  const fileIdToRel = new Map();
  for (const node of graph.iterNodes()) {
    if (node.label === 'File') {
      fileIdToRel.set(node.id, normalizePath(node.properties.filePath));
    }
  }
  return fileIdToRel;
}

function resolvePair(idMap, sourceId, targetId) {
  const from = idMap.get(sourceId);
  const to = idMap.get(targetId);
  return from && to ? [from, to] : null;
}

function recordHeritageRelationship(rel, graphIdToCanonical, out) {
  const pair = resolvePair(graphIdToCanonical, rel.sourceId, rel.targetId);
  if (!pair) return;
  const [from, to] = pair;
  out.heritage.push({
    key: `${rel.type}: ${from} -> ${to}`,
    from,
    to,
    kind: rel.type,
    reason: rel.reason ?? '',
  });
}

const RELATIONSHIP_RECORDERS = {
  CALLS(rel, graphIdToCanonical, _fileIdToRel, _propertyKeyByGraphId, out) {
    if (rel.reason === 'interface-dispatch' || rel.reason === 'interface-dispatch-self') return;
    const pair = resolvePair(graphIdToCanonical, rel.sourceId, rel.targetId);
    if (pair) out.callEdges.push({ from: pair[0], to: pair[1] });
  },
  IMPORTS(rel, _graphIdToCanonical, fileIdToRel, _propertyKeyByGraphId, out) {
    const pair = resolvePair(fileIdToRel, rel.sourceId, rel.targetId);
    if (pair) out.imports.push(`${pair[0]} -> ${pair[1]}`);
  },
  EXTENDS(rel, graphIdToCanonical, _fileIdToRel, _propertyKeyByGraphId, out) {
    recordHeritageRelationship(rel, graphIdToCanonical, out);
  },
  IMPLEMENTS(rel, graphIdToCanonical, _fileIdToRel, _propertyKeyByGraphId, out) {
    recordHeritageRelationship(rel, graphIdToCanonical, out);
  },
  HAS_METHOD(rel, graphIdToCanonical, _fileIdToRel, _propertyKeyByGraphId, out) {
    const pair = resolvePair(graphIdToCanonical, rel.sourceId, rel.targetId);
    if (pair) out.methodOwners.set(pair[1], pair[0]);
  },
  METHOD_IMPLEMENTS(rel, graphIdToCanonical, _fileIdToRel, _propertyKeyByGraphId, out) {
    const pair = resolvePair(graphIdToCanonical, rel.sourceId, rel.targetId);
    if (pair) out.methodImpls.push(`${pair[0]} -> ${pair[1]}`);
  },
  ACCESSES(rel, graphIdToCanonical, _fileIdToRel, propertyKeyByGraphId, out) {
    const from = graphIdToCanonical.get(rel.sourceId);
    const propKey = propertyKeyByGraphId.get(rel.targetId);
    if (from && propKey) out.accesses.push({ from, propKey, reason: rel.reason ?? '' });
  },
};

function recordRelationship(rel, graphIdToCanonical, fileIdToRel, propertyKeyByGraphId, out) {
  const recorder = RELATIONSHIP_RECORDERS[rel.type];
  if (recorder) {
    recorder(rel, graphIdToCanonical, fileIdToRel, propertyKeyByGraphId, out);
  }
}

export function extractGitNexusGoSnapshot(result, observation) {
  const nodeLookup = buildGraphNodeLookup(result.graph);
  const state = {
    defCanonicalById: new Map(),
    graphIdToCanonical: new Map(),
    propertyKeyByGraphId: new Map(),
    declarations: new Map(),
  };

  for (const parsed of observation.parsedFiles) {
    const relFile = normalizePath(parsed.filePath);
    for (const def of parsed.localDefs) {
      recordLocalDecl(parsed.filePath, relFile, def, result.graph, nodeLookup, state);
    }
  }
  registerFallbackDeclarations(result.graph, state);

  const callsSites = collectCallSites(observation, state.defCanonicalById);
  const fileIdToRel = collectFileIds(result.graph);
  const relOut = {
    callEdges: [],
    imports: [],
    heritage: [],
    methodImpls: [],
    accesses: [],
    methodOwners: new Map(),
  };

  for (const rel of result.graph.iterRelationships()) {
    recordRelationship(
      rel,
      state.graphIdToCanonical,
      fileIdToRel,
      state.propertyKeyByGraphId,
      relOut,
    );
  }

  return {
    declarations: state.declarations,
    methodOwners: relOut.methodOwners,
    callReport: {
      producer: 'GitNexus Go analysis',
      sites: callsSites,
      edges: relOut.callEdges,
    },
    imports: relOut.imports,
    heritage: relOut.heritage,
    methodImpls: relOut.methodImpls,
    accesses: relOut.accesses,
  };
}

function assertKnownFixtures(names, knownNames, source) {
  for (const name of names) {
    assert.ok(knownNames.has(name), `Unknown Go fixture in ${source}: ${name}`);
  }
}

function buildExclusionMap(manifest, knownNames) {
  assert.equal(manifest.callOverrides, undefined, 'callOverrides is not allowed in projects.json');
  assert.equal(
    manifest.missingImports,
    undefined,
    'missingImports is not allowed in projects.json',
  );

  const entries = Object.entries(manifest.compilerExclusions ?? {});
  assertKnownFixtures(
    entries.map(([name]) => name),
    knownNames,
    'compilerExclusions',
  );
  const exclusions = new Map();
  for (const [name, reason] of entries) {
    assert.ok(
      typeof reason === 'string' && reason.trim().length > 0,
      `compilerExclusions[${name}] must be a non-empty reason string`,
    );
    exclusions.set(name, reason.trim());
  }
  return exclusions;
}

function buildDiagnosticsOnlySet(manifest, exclusions, knownNames) {
  const names = manifest.diagnosticsOnly ?? [];
  assertKnownFixtures(names, knownNames, 'diagnosticsOnly');
  for (const name of names) {
    assert.ok(
      !exclusions.has(name),
      `Go fixture ${name} cannot appear in both diagnosticsOnly and compilerExclusions`,
    );
  }
  return new Set(names);
}

export async function compareGoProject(projectDir, options = {}) {
  const { expectedDiagnostics = [], diagnosticsOnly = false } = options;

  const projectName = path.basename(projectDir);
  const oracle = runGoOracle(projectDir, { includeTests: true });
  assert.deepEqual(
    oracle.diagnostics,
    expectedDiagnostics,
    `Unexpected Go compiler diagnostics in ${projectName}`,
  );

  if (diagnosticsOnly) {
    return { skipped: true, diagnostics: oracle.diagnostics.length };
  }

  let observation;
  const result = await runPipelineFromRepo(projectDir, () => {}, {
    onScopeResolved: (obs) => {
      observation = obs;
    },
  });
  assert.ok(observation, `No scope resolution observation emitted for ${projectDir}`);

  const actual = extractGitNexusGoSnapshot(result, observation);
  const errors = [];
  const checkStep = (fn) => {
    try {
      fn();
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  };

  // 1. Declarations (Struct, Interface, Function, Method) + isExported + HAS_METHOD owner
  const expectedDecls = oracle.declarations.filter((d) => DECLARATION_KINDS.has(d.kind));
  const expectedDeclKeys = expectedDecls.map(
    (d) => `${d.id}|${d.kind}|${d.name}|exported=${d.isExported}|owner=${d.ownerId ?? ''}`,
  );
  const actualDeclKeys = [...actual.declarations.values()].map((d) => {
    const owner = d.kind === 'Method' ? (actual.methodOwners.get(d.id) ?? '') : '';
    return `${d.id}|${d.kind}|${d.name}|exported=${d.isExported}|owner=${owner}`;
  });
  checkStep(() => compareSets('Declarations', expectedDeclKeys, actualDeclKeys));

  // 2. Direct CALLS & Struct Constructor Literals
  const expectedCalls = goCallReport(oracle);
  checkStep(() => {
    if (expectedCalls.sites.length > 0 || expectedCalls.edges.length > 0) {
      compareReports(expectedCalls, actual.callReport);
    } else {
      assert.deepEqual(actual.callReport.sites, [], 'Expected 0 call sites');
      assert.deepEqual(actual.callReport.edges, [], 'Expected 0 direct call edges');
    }
  });

  // 3. File Imports (blank `_ "pkg"` imports are excluded per go-imports.test.ts V1 behavior)
  const expectedImports = oracle.imports.filter((e) => !e.blank).map((e) => `${e.from} -> ${e.to}`);
  checkStep(() => compareSets('Imports', expectedImports, actual.imports));

  // 4. Heritage (EXTENDS & IMPLEMENTS)
  const expectedHeritage = oracle.heritage.map((h) => `${h.kind}: ${h.from} -> ${h.to}`);
  const actualHeritage = actual.heritage.map((h) => h.key);
  checkStep(() => compareSets('Heritage', expectedHeritage, actualHeritage));

  // 5. Method Implementations (METHOD_IMPLEMENTS)
  const expectedMethodImpls = oracle.methodImpls.map((m) => `${m.from} -> ${m.to}`);
  checkStep(() => compareSets('METHOD_IMPLEMENTS', expectedMethodImpls, actual.methodImpls));

  if (errors.length > 0) {
    throw new Error(errors.join('\n'));
  }

  return {
    skipped: false,
    declarations: expectedDecls.length,
    sites: expectedCalls.sites.length,
    edges: expectedCalls.edges.length,
    heritage: expectedHeritage.length,
    methodImpls: expectedMethodImpls.length,
    imports: expectedImports.length,
  };
}

function discoverGoProjects() {
  const dirs = [];
  for (const base of [CONFORMANCE_FIXTURES_DIR, LANG_RESOLUTION_DIR]) {
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('go-')) {
        dirs.push(path.join(base, entry.name));
      }
    }
  }
  return dirs.sort((a, b) => a.localeCompare(b));
}

function runControls() {
  const controlFile = path.join(GO_DIR, 'controls.test.mjs');
  execFileSync(
    process.execPath,
    ['--test', `--test-reporter=${pathToFileURL(NATIVE_REPORTER).href}`, controlFile],
    {
      cwd: GO_DIR,
      env: { ...process.env, GITNEXUS_CONFORMANCE_TEST_FILES: JSON.stringify([controlFile]) },
      stdio: 'inherit',
    },
  );
}

async function evaluateGoProject(projectDir, opts, summary) {
  const name = path.basename(projectDir);
  if (opts.useManifestSkips && opts.compilerExclusions.has(name)) {
    summary.excluded++;
    console.log(`EXCLUDE (${name}): ${opts.compilerExclusions.get(name)}`);
    return;
  }

  const expectedDiagnostics = opts.diagnosticsMap[name] ?? [];
  const diagnosticsOnly = opts.useManifestSkips && opts.diagnosticsOnlySet.has(name);
  try {
    const stats = await compareGoProject(projectDir, {
      expectedDiagnostics,
      diagnosticsOnly,
    });
    if (stats.skipped) {
      summary.skipped++;
      console.log(`SKIP (diagnosticsOnly): ${name}`);
      return;
    }
    summary.passed++;
    if (!opts.auditMode) {
      console.log(
        `PASS: ${name} (${stats.declarations} decls, ${stats.sites} sites, ${stats.heritage} heritage, ${stats.methodImpls} methodImpls, ${stats.imports} imports)`,
      );
    }
  } catch (error) {
    summary.failures.push({ name, error });
    console.error(`FAIL: ${name}\n${error.message}\n`);
  }
}

async function runProjectsInOrder(projectDirs, index, opts, summary) {
  if (index >= projectDirs.length) return;
  await evaluateGoProject(projectDirs[index], opts, summary);
  return runProjectsInOrder(projectDirs, index + 1, opts, summary);
}

async function main() {
  const cliArgs = process.argv.slice(2);
  const manifest = readJson(path.join(GO_DIR, 'projects.json'));
  const diagnosticsMap = readJson(path.join(GO_DIR, 'diagnostics.json'));
  const discoveredDirs = discoverGoProjects();
  const knownNames = new Set(discoveredDirs.map((dir) => path.basename(dir)));
  const compilerExclusions = buildExclusionMap(manifest, knownNames);
  const diagnosticsOnlySet = buildDiagnosticsOnlySet(manifest, compilerExclusions, knownNames);
  assertKnownFixtures(Object.keys(diagnosticsMap), knownNames, 'diagnostics.json');

  const auditMode = cliArgs.includes('--audit');
  const positional = cliArgs.filter((a) => !a.startsWith('--'));

  if (!auditMode) {
    runControls();
  }

  const projectDirs =
    positional.length > 0 ? positional.map((p) => path.resolve(process.cwd(), p)) : discoveredDirs;

  const summary = { failures: [], passed: 0, skipped: 0, excluded: 0 };
  await runProjectsInOrder(
    projectDirs,
    0,
    {
      diagnosticsMap,
      compilerExclusions,
      diagnosticsOnlySet,
      auditMode,
      useManifestSkips: positional.length === 0,
    },
    summary,
  );

  console.log(
    `\nSummary: ${summary.passed} passed, ${summary.skipped} diagnosticsOnly, ${summary.excluded} excluded, ${summary.failures.length} failed`,
  );
  if (summary.failures.length > 0) {
    process.exitCode = 1;
  }
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  await main();
}
