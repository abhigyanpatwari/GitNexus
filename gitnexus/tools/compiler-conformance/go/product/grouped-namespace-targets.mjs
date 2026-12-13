import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createKnowledgeGraph } from '../../../../dist/core/graph/graph.js';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';
import { finalizeScopeModel } from '../../../../dist/core/ingestion/finalize-orchestrator.js';
import {
  mirrorGoNamespaceTypeBindings,
  namespaceTargets,
} from '../../../../dist/core/ingestion/languages/go/namespace-mirror.js';
import { findGoPackageDeclaration } from '../../../../dist/core/ingestion/languages/go/type-conversions.js';
import { buildWorkspaceResolutionIndex } from '../../../../dist/core/ingestion/scope-resolution/workspace-index.js';
import { goScopeResolver } from '../../../../dist/core/ingestion/languages/go/scope-resolver.js';
import { createSemanticModel } from '../../../../dist/core/ingestion/model/semantic-model.js';
import { processParsing } from '../../../../dist/core/ingestion/parsing-processor.js';
import { extractParsedFile } from '../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { runScopeResolution } from '../../../../dist/core/ingestion/scope-resolution/pipeline/run.js';
import { createWorkerPool } from '../../../../dist/core/ingestion/workers/worker-pool.js';
import { bundledParseWorker } from '../../bundled-worker.mjs';
import { compareStringTuples } from '../../compare.mjs';
import { runGoOracle } from '../go-report.mjs';

const project = fileURLToPath(
  new URL(
    '../../../../test/fixtures/compiler-conformance/go-typed-package-constants/',
    import.meta.url,
  ),
);

test('distinguishes generic factories, indexed package variables and local receivers', async () => {
  const root = path.resolve(project, '../go-package-factory-chain');
  const calls = [];
  await runPipelineFromRepo(root, () => {}, {
    onScopeResolved({ parsedFiles }) {
      const main = parsedFiles.find((file) => file.filePath === 'main.go');
      for (const site of main.referenceSites) {
        if (site.kind === 'call' && site.explicitReceiver?.name === 'pkg') calls.push(site.name);
      }
    },
  });
  assert.equal(calls.filter((name) => name === 'Make').length, 3);
  assert.ok(calls.includes('Local'));
  assert.ok(!calls.includes('Handlers'));
});

test('direct constant calls have no receiver chain to project onto an imported value', () => {
  const parsed = extractParsedFile(
    goScopeResolver.languageProvider,
    'package caller\nimport pkg "example.org/constants/model"\nfunc Check() { pkg.C(); pkg.C.M() }\n',
    'caller.go',
  );
  const [direct, method] = parsed.referenceSites.filter((site) => site.kind === 'call');
  assert.equal(direct.name, 'C');
  assert.equal(direct.explicitReceiver.name, 'pkg');
  assert.equal(direct.receiverChain, undefined);
  assert.equal(method.explicitReceiver.name, 'pkg.C');
  assert.ok(method.receiverChain);
});

test('grouped namespace imports preserve Go conversion and constant method targets', async (t) => {
  const oracle = runGoOracle(project);
  const declarations = new Map(oracle.declarations.map((def) => [def.id, def]));
  const callers = new Set([
    'Conversion',
    'ConvertedCall',
    'Direct',
    'PackageVariable',
    'Shadowed',
    'MissingReceiver',
    'WrongReceiver',
  ]);
  const expected = oracle.edges
    .filter((edge) => edge.kind === 'call' && callers.has(declarations.get(edge.from).name))
    .map(({ from, to }) => {
      const method = declarations.get(to);
      return [declarations.get(from).name, method.file, method.name];
    })
    .sort(compareStringTuples);
  assert.deepEqual(expected, [
    ['ConvertedCall', 'model/status.go', 'M'],
    ['Direct', 'model/status.go', 'M'],
    ['PackageVariable', 'model/status.go', 'M'],
    ['Shadowed', 'caller.go', 'M'],
  ]);

  const files = globSync('**/*.go', { cwd: project }).map((file) => ({
    path: file.replaceAll('\\', '/'),
    content: readFileSync(path.join(project, file), 'utf8'),
  }));
  const graph = createKnowledgeGraph();
  const model = createSemanticModel();
  const pool = createWorkerPool(bundledParseWorker, 1);
  t.after(() => pool.terminate());
  const data = await processParsing(graph, files, model.symbols, pool);
  const resolutionConfig = await goScopeResolver.loadResolutionConfig(project);
  let conversions;
  runScopeResolution(
    {
      graph,
      model,
      files,
      resolutionConfig,
      preExtractedParsedFiles: new Map(data.parsedFiles.map((file) => [file.filePath, file])),
      onResolved({ parsedFiles, indexes }) {
        const caller = parsedFiles.find((file) => file.filePath === 'caller.go');
        const group = indexes.imports
          .statementsAt(caller.moduleScope)
          .find((edge) => edge.localName === 'pkg' && edge.groupsFiles);
        assert.ok(group);
        assert.ok(indexes.imports.groupTargets(group).includes('model/status.go'));
        conversions = caller.referenceSites
          .filter(
            (site) =>
              site.name === 'T' && site.explicitReceiver?.name === 'pkg' && site.arity === 1,
          )
          .map((site) => site.kind);
      },
    },
    { ...goScopeResolver, groupsImportTargetKinds: ['namespace'] },
  );
  const actual = Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => {
    const source = graph.getNode(edge.sourceId).properties;
    const target = graph.getNode(edge.targetId).properties;
    return [source.name, target.filePath, target.name];
  })
    .filter(([caller]) => callers.has(caller))
    .sort(compareStringTuples);
  assert.deepEqual(
    { conversions, calls: actual },
    { conversions: ['type-reference', 'type-reference'], calls: expected },
  );
});

test('a partial import index has no namespace targets for a file it did not finalize', () => {
  const [present, omitted] = ['model/other.go', 'model/status.go'].map((file) =>
    extractParsedFile(
      goScopeResolver.languageProvider,
      readFileSync(path.join(project, file), 'utf8'),
      file,
    ),
  );
  const oracle = runGoOracle(project);
  assert.deepEqual(
    oracle.diagnostics.filter((item) => item.file.startsWith('model/')),
    [],
  );
  const indexes = finalizeScopeModel([present]);
  assert.deepEqual(indexes.imports.statementsAt(present.moduleScope), []);
  assert.equal(indexes.imports.statementsAt(omitted.moduleScope), undefined);
  const module = omitted.scopes.find((scope) => scope.id === omitted.moduleScope);
  assert.deepEqual([...namespaceTargets(module, indexes)], []);
});

test('skips missing namespace modules while preserving declarations in complete packages', () => {
  const pkg = extractParsedFile(
    goScopeResolver.languageProvider,
    'package model\ntype Status int',
    'model/status.go',
  );
  const absent = extractParsedFile(
    goScopeResolver.languageProvider,
    'package missing',
    'missing.go',
  );
  const workspace = buildWorkspaceResolutionIndex([pkg]);
  const indexes = finalizeScopeModel([pkg]);
  const imports = {
    statementsAt: () => [{ kind: 'namespace', localName: 'missing', targetFile: absent.filePath }],
  };
  mirrorGoNamespaceTypeBindings([absent, pkg], { ...indexes, imports }, workspace);
  const known = new Set([pkg.filePath]);
  assert.equal(
    findGoPackageDeclaration('Status', known, workspace.moduleScopeByFile)?.nodeId,
    'def:model/status.go#2:5:Class:Status',
  );
  assert.equal(
    findGoPackageDeclaration(
      'Status',
      new Set([pkg.filePath, absent.filePath]),
      workspace.moduleScopeByFile,
    ),
    undefined,
  );
});
