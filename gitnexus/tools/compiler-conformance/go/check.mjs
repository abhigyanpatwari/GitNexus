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
  return String(filePath).replace(/\\/g, '/').replace(/^\.\//, '');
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
  const missing = [...expected].filter((item) => !actual.has(item)).sort();
  const unexpected = [...actual].filter((item) => !expected.has(item)).sort();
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

export function extractGitNexusGoSnapshot(result, observation) {
  const nodeLookup = buildGraphNodeLookup(result.graph);
  const defCanonicalById = new Map();
  const graphIdToCanonical = new Map();
  const propertyKeyByGraphId = new Map();
  const declarations = new Map();

  for (const parsed of observation.parsedFiles) {
    const relFile = normalizePath(parsed.filePath);
    for (const def of parsed.localDefs) {
      const graphId = resolveDefGraphId(parsed.filePath, def, nodeLookup);
      if (def.type === 'Property') {
        if (graphId) {
          const propKey = def.qualifiedName
            ? `${relFile}#${def.qualifiedName}`
            : `${relFile}#${def.name}`;
          propertyKeyByGraphId.set(graphId, propKey);
        }
        continue;
      }
      if (!DECLARATION_KINDS.has(def.type) || !def.declarationRange) continue;
      const canonical = `${relFile}#${def.declarationRange.startLine}:${def.declarationRange.startCol}`;
      defCanonicalById.set(def.nodeId, canonical);
      if (graphId) {
        graphIdToCanonical.set(graphId, canonical);
      }
      const graphNode = graphId ? result.graph.getNode(graphId) : undefined;
      const simpleName =
        graphNode?.properties?.name ??
        (typeof def.qualifiedName === 'string' ? def.qualifiedName.split('.').pop() : undefined);
      declarations.set(canonical, {
        id: canonical,
        kind: def.type,
        name: simpleName,
        file: relFile,
        isExported: graphNode?.properties?.isExported ?? undefined,
      });
    }
  }

  // Fallback for any graph node not already registered
  for (const node of result.graph.iterNodes()) {
    if (!DECLARATION_KINDS.has(node.label)) continue;
    if (graphIdToCanonical.has(node.id)) continue;
    const relFile = normalizePath(node.properties.filePath);
    const col = Number.isInteger(node.properties.startColumn) ? node.properties.startColumn : 0;
    const canonical = `${relFile}#${(node.properties.startLine ?? 0) + 1}:${col}`;
    graphIdToCanonical.set(node.id, canonical);
    if (!declarations.has(canonical)) {
      declarations.set(canonical, {
        id: canonical,
        kind: node.label,
        name: node.properties.name,
        file: relFile,
        isExported: node.properties.isExported ?? undefined,
      });
    }
  }

  const callsSites = [];
  const callEdges = [];
  const imports = [];
  const heritage = [];
  const methodImpls = [];
  const accesses = [];
  const methodOwners = new Map();

  for (const [site, binding] of observation.referenceBindings) {
    if (site.kind !== 'call') continue;
    const start = formatRangePoint(site.atRange.startLine, site.atRange.startCol);
    const end = formatRangePoint(site.atRange.endLine, site.atRange.endCol);
    const file = normalizePath(site.filePath ?? '');
    // ReferenceSite carries inScope whose prefix is `scope:<file>#...` when filePath is omitted
    let siteFile = file;
    if (!siteFile && typeof site.inScope === 'string' && site.inScope.startsWith('scope:')) {
      const rest = site.inScope.slice('scope:'.length);
      const hash = rest.indexOf('#');
      if (hash >= 0) siteFile = normalizePath(rest.slice(0, hash));
    }

    if (binding.status === 'ambiguous') {
      callsSites.push({ file: siteFile, start, end, status: 'ambiguous' });
      continue;
    }
    if (binding.status !== 'resolved') continue;

    for (const targetDefId of binding.targetDefIds ?? []) {
      const target = defCanonicalById.get(targetDefId);
      if (!target) continue;
      callsSites.push({
        file: siteFile,
        start,
        end,
        status: 'resolved',
        target,
      });
    }
  }

  const fileIdToRel = new Map();
  for (const node of result.graph.iterNodes()) {
    if (node.label === 'File') {
      fileIdToRel.set(node.id, normalizePath(node.properties.filePath));
    }
  }

  for (const rel of result.graph.iterRelationships()) {
    if (rel.type === 'CALLS') {
      if (rel.reason === 'interface-dispatch') continue;
      const from = graphIdToCanonical.get(rel.sourceId);
      const to = graphIdToCanonical.get(rel.targetId);
      if (from && to) {
        callEdges.push({ from, to });
      }
      continue;
    }
    if (rel.type === 'IMPORTS') {
      const from = fileIdToRel.get(rel.sourceId);
      const to = fileIdToRel.get(rel.targetId);
      if (from && to) {
        imports.push(`${from} -> ${to}`);
      }
      continue;
    }
    if (rel.type === 'EXTENDS' || rel.type === 'IMPLEMENTS') {
      const from = graphIdToCanonical.get(rel.sourceId);
      const to = graphIdToCanonical.get(rel.targetId);
      if (from && to) {
        heritage.push({
          key: `${rel.type}: ${from} -> ${to}`,
          from,
          to,
          kind: rel.type,
          reason: rel.reason ?? '',
        });
      }
      continue;
    }
    if (rel.type === 'HAS_METHOD') {
      const owner = graphIdToCanonical.get(rel.sourceId);
      const method = graphIdToCanonical.get(rel.targetId);
      if (owner && method) {
        methodOwners.set(method, owner);
      }
      continue;
    }
    if (rel.type === 'METHOD_IMPLEMENTS') {
      const from = graphIdToCanonical.get(rel.sourceId);
      const to = graphIdToCanonical.get(rel.targetId);
      if (from && to) {
        methodImpls.push(`${from} -> ${to}`);
      }
      continue;
    }
    if (rel.type === 'ACCESSES') {
      const from = graphIdToCanonical.get(rel.sourceId);
      const propKey = propertyKeyByGraphId.get(rel.targetId);
      if (from && propKey) {
        accesses.push({
          from,
          propKey,
          reason: rel.reason ?? '',
        });
      }
    }
  }

  return {
    declarations,
    methodOwners,
    callReport: {
      producer: 'GitNexus Go analysis',
      sites: callsSites,
      edges: callEdges,
    },
    imports,
    heritage,
    methodImpls,
    accesses,
  };
}

function applyCallOverrides(oracle, overrides, projectName) {
  const report = goCallReport(oracle);
  if (!overrides || overrides.length === 0) return report;

  const siteKeys = oracle.sites.map((s) => ({ ...s }));
  const sites = report.sites.map((s) => ({ ...s }));
  const edges = report.edges.map((e) => ({ ...e }));

  for (const ov of overrides) {
    const matchSite = (s) =>
      s.file === ov.file &&
      s.start === ov.start &&
      s.end === ov.end &&
      (ov.compilerTarget === null ? true : s.target === ov.compilerTarget);

    if (ov.compilerTarget === null) {
      assert.equal(
        sites.some((s) => s.file === ov.file && s.start === ov.start && s.end === ov.end),
        false,
        `Stale null-target callOverride in ${projectName}: ${ov.file}:${ov.start}..${ov.end} now exists in compiler output`,
      );
      if (ov.actualTarget) {
        sites.push({
          file: ov.file,
          start: ov.start,
          end: ov.end,
          status: 'resolved',
          target: ov.actualTarget,
        });
      }
      const edgeTarget = ov.actualEdgeTarget ?? ov.actualTarget;
      if (ov.caller && edgeTarget) {
        edges.push({ from: ov.caller, to: edgeTarget });
      }
      continue;
    }

    const siteIdx = sites.findIndex(matchSite);
    assert.ok(
      siteIdx >= 0,
      `Stale callOverride in ${projectName}: compiler no longer emits ${ov.file}:${ov.start}..${ov.end} -> ${ov.compilerTarget}`,
    );
    if (ov.actualTarget === null) {
      sites.splice(siteIdx, 1);
    } else {
      sites[siteIdx] = {
        ...sites[siteIdx],
        target: ov.actualTarget,
      };
    }

    if (ov.caller) {
      const remainingSameCallerEdge = siteKeys.some(
        (s, idx) =>
          idx !== siteIdx &&
          s.caller === ov.caller &&
          s.target === ov.compilerTarget &&
          !(s.file === ov.file && s.start === ov.start && s.end === ov.end),
      );
      if (!remainingSameCallerEdge) {
        const edgeIdx = edges.findIndex((e) => e.from === ov.caller && e.to === ov.compilerTarget);
        assert.ok(
          edgeIdx >= 0,
          `Stale edge callOverride in ${projectName}: missing ${ov.caller} -> ${ov.compilerTarget}`,
        );
        const replacementTarget =
          ov.actualEdgeTarget !== undefined ? ov.actualEdgeTarget : ov.actualTarget;
        if (replacementTarget === null) {
          edges.splice(edgeIdx, 1);
        } else {
          edges[edgeIdx] = { from: ov.caller, to: replacementTarget };
        }
      }
    }
  }

  return {
    producer: report.producer,
    sites,
    edges,
  };
}

export async function compareGoProject(projectDir, options = {}) {
  const {
    expectedDiagnostics = [],
    diagnosticsOnly = false,
    callOverrides = [],
    expectedMissingImports = [],
  } = options;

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
  const expectedCalls = applyCallOverrides(oracle, callOverrides, projectName);
  checkStep(() => {
    if (expectedCalls.sites.length > 0 || expectedCalls.edges.length > 0) {
      compareReports(expectedCalls, actual.callReport);
    } else {
      assert.deepEqual(actual.callReport.sites, [], 'Expected 0 call sites');
      assert.deepEqual(actual.callReport.edges, [], 'Expected 0 direct call edges');
    }
  });

  // 3. File Imports (blank `_ "pkg"` imports are excluded per go-imports.test.ts V1 behavior)
  const expectedImportSet = new Set(
    oracle.imports.filter((e) => !e.blank).map((e) => `${e.from} -> ${e.to}`),
  );
  const actualImportSet = new Set(actual.imports);
  for (const edge of expectedMissingImports) {
    assert.ok(
      expectedImportSet.has(edge),
      `Stale missingImports entry in ${projectName}: ${edge} no longer expected by compiler`,
    );
    assert.equal(
      actualImportSet.has(edge),
      false,
      `Stale missingImports entry in ${projectName}: GitNexus now emits ${edge}`,
    );
    expectedImportSet.delete(edge);
  }
  const expectedImports = [...expectedImportSet];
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

async function main() {
  const cliArgs = process.argv.slice(2);
  const manifest = readJson(path.join(GO_DIR, 'projects.json'));
  const diagnosticsMap = readJson(path.join(GO_DIR, 'diagnostics.json'));
  const diagnosticsOnlySet = new Set(manifest.diagnosticsOnly ?? []);

  const auditMode = cliArgs.includes('--audit');
  const positional = cliArgs.filter((a) => !a.startsWith('--'));

  if (!auditMode) {
    runControls();
  }

  const projectDirs =
    positional.length > 0
      ? positional.map((p) => path.resolve(process.cwd(), p))
      : discoverGoProjects();

  const failures = [];
  let passed = 0;
  let skipped = 0;

  for (const projectDir of projectDirs) {
    const name = path.basename(projectDir);
    const expectedDiagnostics = diagnosticsMap[name] ?? [];
    const diagnosticsOnly = positional.length === 0 && diagnosticsOnlySet.has(name);
    const callOverrides = manifest.callOverrides?.[name] ?? [];
    const expectedMissingImports = manifest.missingImports?.[name]?.edges ?? [];
    try {
      const stats = await compareGoProject(projectDir, {
        expectedDiagnostics,
        diagnosticsOnly,
        callOverrides,
        expectedMissingImports,
      });
      if (stats.skipped) {
        skipped++;
        console.log(`SKIP (diagnosticsOnly): ${name}`);
      } else {
        passed++;
        if (!auditMode) {
          console.log(
            `PASS: ${name} (${stats.declarations} decls, ${stats.sites} sites, ${stats.heritage} heritage, ${stats.methodImpls} methodImpls, ${stats.imports} imports)`,
          );
        }
      }
    } catch (error) {
      failures.push({ name, error });
      console.error(`FAIL: ${name}\n${error.message}\n`);
    }
  }

  console.log(`\nSummary: ${passed} passed, ${skipped} diagnosticsOnly, ${failures.length} failed`);
  if (failures.length > 0) {
    process.exitCode = 1;
  }
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  await main();
}
