/**
 * Java on-demand import workload for #3695; run in a fresh process with --expose-gc.
 *
 *   node --expose-gc --import tsx bench/scope-resolution/wildcard-java.mts 700 700 --check
 *
 * `importers` files each write `import big.*;` over a package of `packageFiles`
 * files and use one of its types. The relation has importers x packageFiles
 * pairs; the pass must not hold anything per pair.
 *
 * `--closure` adds a synthetic re-export through the grouped imports.
 * Retained heap cannot show what the closure build holds while it runs, so
 * its check is the heap the process is given:
 *
 *   node --expose-gc --max-old-space-size=180 --import tsx bench/scope-resolution/wildcard-java.mts 700 700 --closure --check
 *
 * With one draft written out per pair the build did not complete in 200 MB.
 */
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { SupportedLanguages, type ImportVisibility, type ParsedFile } from 'gitnexus-shared';
import { parseFilesWithWorkers } from '../../test/helpers/worker-parse.js';
import { SCOPE_RESOLVERS } from '../../src/core/ingestion/scope-resolution/pipeline/registry.js';
import { runScopeResolution } from '../../src/core/ingestion/scope-resolution/pipeline/run.js';

const { values, positionals } = parseArgs({
  options: {
    check: { type: 'boolean', default: false },
    closure: { type: 'boolean', default: false },
  },
  allowPositionals: true,
});
assert.ok(positionals.length <= 2, 'Expected importer and package file counts');
const importers = Number(positionals[0] ?? 700);
const packageFiles = Number(positionals[1] ?? 700);
assert.ok([importers, packageFiles].every((value) => Number.isSafeInteger(value) && value > 0));
if (values.check) {
  assert.deepEqual([importers, packageFiles], [700, 700], '--check requires the baseline workload');
}
assert.ok(typeof global.gc === 'function', 'Run with --expose-gc');
const RETAINED_BUDGET_BYTES = 16 * 1024 * 1024;
const liveHeap = (): number => {
  global.gc!();
  global.gc!();
  return process.memoryUsage().heapUsed;
};

const files = [
  ...Array.from({ length: packageFiles }, (_, i) => ({
    path: `src/big/T${i}.java`,
    content: `package big;\npublic class T${i} { public void run() {} }\n`,
  })),
  ...Array.from({ length: importers }, (_, j) => ({
    path: `src/app/U${j}.java`,
    content: `package app;\nimport big.*;\npublic class U${j} { void go(T${j % packageFiles} t) { t.run(); } }\n`,
  })),
];
if (values.closure) {
  files.push(
    {
      path: 'src/lim/Color.java',
      content: 'package lim;\nimport big.*;\npublic enum Color { RED, GREEN; T0 t; }\n',
    },
    {
      path: 'src/lim/Trig.java',
      content:
        'package lim;\nimport static lim.Color.RED;\npublic class Trig { Color m() { return RED; } }\n',
    },
  );
}

// Java imports are file-local. For the closure stress test only, make each
// wildcard republish its targets and ask Trig for T0 through Color. The real
// static import of RED resolves directly and cannot exercise this path.
function withReexports(file: ParsedFile): ParsedFile {
  const parsedImports = file.parsedImports.map((entry) =>
    entry.kind === 'wildcard' ? { ...entry, reexportsName: true } : entry,
  );
  if (file.filePath === 'src/lim/Trig.java') {
    parsedImports.push({
      kind: 'named',
      localName: 'T0',
      importedName: 'T0',
      targetRaw: 'lim.Color',
    });
  }
  return { ...file, parsedImports };
}

const parsed = await parseFilesWithWorkers(files, { poolSize: 1 });
assert.equal(parsed.data.parsedFiles.length, files.length, 'Scope extraction omitted files');

const heapBefore = liveHeap();
const started = performance.now();
// Held past the pass on purpose: what the pass keeps for its readers is what is measured.
let imports: ImportVisibility | undefined;
runScopeResolution(
  {
    graph: parsed.graph,
    model: parsed.model,
    files,
    preExtractedParsedFiles: new Map(
      parsed.data.parsedFiles.map((file) => [
        file.filePath,
        values.closure ? withReexports(file) : file,
      ]),
    ),
    onResolved: (result) => {
      imports = result.indexes.imports;
    },
  },
  SCOPE_RESOLVERS.get(SupportedLanguages.Java)!,
);
const resolveMs = performance.now() - started;
const retainedBytes = liveHeap() - heapBefore;
assert.ok(imports !== undefined, 'The pass reported no resolution indexes');

let wildcardEdges = 0;
let wildcardTargets = 0;
let reexportVia: readonly string[] | undefined;
for (const scope of imports.scopes()) {
  for (const edge of imports.edgesAt(scope) ?? []) {
    if (edge.kind === 'wildcard-expanded') wildcardEdges++;
    if (edge.kind === 'named' && edge.localName === 'T0') reexportVia = edge.transitiveVia;
  }
  imports.forEachTarget(scope, (_targetFile, via) => {
    if (via.kind === 'wildcard-expanded') wildcardTargets++;
  });
}
const nodes = [...parsed.graph.iterNodes()].map((n) => JSON.stringify(n));
const edges = [...parsed.graph.iterRelationships()].map((e) => JSON.stringify(e));
const result = {
  importers,
  packageFiles,
  pairs: importers * packageFiles,
  wildcardTargets,
  wildcardEdges,
  importEdges: [...parsed.graph.iterRelationshipsByType('IMPORTS')].length,
  calls: [...parsed.graph.iterRelationshipsByType('CALLS')].length,
  retainedBytes,
  resolveMs,
  peakRssBytes: process.resourceUsage().maxRSS * 1024,
  nodes: nodes.length,
  edges: edges.length,
  fingerprint: createHash('sha256')
    .update([...nodes, ...edges].sort().join('\n'))
    .digest('hex'),
};
console.log('WILDCARD_RESULT', JSON.stringify(result));

// Every importer still reaches every package file, however that is stored.
// The closure shape adds one importer of the package and its two IMPORTS edges.
const extraImporters = values.closure ? 1 : 0;
assert.equal(
  wildcardTargets,
  (importers + extraImporters) * packageFiles,
  'A wildcard lost package files',
);
assert.equal(
  result.importEdges,
  importers + 2 * extraImporters,
  'Each importer uses one package type',
);
assert.equal(result.calls, importers, 'Each importer calls one method');
if (values.closure) {
  assert.deepEqual(
    reexportVia,
    ['src/lim/Color.java', 'src/big/T0.java'],
    'Missing re-export path',
  );
}
if (values.check) {
  assert.equal(wildcardEdges, 0, 'A wildcard import was stored as one edge per package file');
  // Both enum constants and the package-private field start on the third source line.
  if (values.closure) {
    for (const [name, column] of [
      ['RED', 20],
      ['GREEN', 25],
      ['t', 32],
    ] as const) {
      const property = parsed.graph.getNode(`Property:src/lim/Color.java:Color.${name}`);
      assert.equal(property?.properties.startColumn, column, name);
    }
  }
  assert.equal(
    result.fingerprint,
    values.closure
      ? 'b1ba33e2026162654f0a765c50227acfc296d01f072db6f4cdcc97da76026327'
      : 'e8a3b2291a43a1202883455d46969972bbbdcf48011d79cdfbca1dc9fa3bbe1d',
    'Wildcard Java graph differs from the reviewed baseline',
  );
  // Measured 4.3 MiB with groups and 54.5 MiB with one edge per package file
  // (490,000 pairs). The budget sits between them with room for the runtime.
  assert.ok(
    retainedBytes <= RETAINED_BUDGET_BYTES,
    `The pass retained ${retainedBytes} bytes for ${result.pairs} import pairs (budget ${RETAINED_BUDGET_BYTES})`,
  );
}
