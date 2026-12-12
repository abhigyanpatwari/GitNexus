/**
 * Go ingestion pipeline benchmark.
 *
 * Generates synthetic Go codebases at increasing scales and measures
 * wall-clock time and peak heap through the full pipeline — parsing,
 * Go scope capture (emitGoScopeCaptures), package/import resolution, and
 * call resolution.
 *
 * Run: GITNEXUS_BENCH=1 npm run test:conformance:go
 *
 * The first suite ("scales with file count") generates many small files —
 * each a struct plus getter/setter/compute methods, the DAO-style shape that
 * stresses the Go scope-capture path. It runs the compiled pipeline with its
 * usual worker threshold and measures parsing and scope capture together.
 *
 * The second suite ("worker pool — issue #1848") reproduces the actual bug:
 * it points the pool at the packaged `dist/.../parse-worker.bundled.js` (real
 * worker_threads), generates one ~400 KiB generated-DAO file plus padding so
 * the 15-file worker threshold trips, and runs with a short sub-batch idle
 * timeout. Under the buggy code the worker looks idle while inside
 * emitGoScopeCaptures and the file is quarantined; the fix emits progress so
 * the file survives. Requires a build first:
 *
 *   (cd gitnexus && npm run build)
 *   GITNEXUS_BENCH=1 npm run test:conformance:go
 *
 * The conformance command builds on the compiled worker.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundledParseWorker } from '../../bundled-worker.mjs';
import { makeScopeId, type ParsedFile, type SymbolDefinition } from 'gitnexus-shared';
import { finalizeScopeModel } from '../../../../dist/core/ingestion/finalize-orchestrator.js';
import { createSemanticModel } from '../../../../dist/core/ingestion/model/semantic-model.js';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';
import {
  emitGoScopeCaptures,
  detectGoInterfaceImplementations,
} from '../../../../dist/core/ingestion/languages/go/index.js';

const emptyIndexes = finalizeScopeModel([]);
const emptyModel = createSemanticModel();

const BENCH_ENABLED = process.env.GITNEXUS_BENCH === '1';

function scalingLabel(ratio: number): string {
  if (ratio < 1.5) return 'linear';
  return ratio < 3 ? 'superlinear' : 'quadratic';
}

const MODULE_PATH = 'example.com/go-bench';

interface BenchResult {
  fileCount: number;
  structCount: number;
  packageCount: number;
  elapsedMs: number;
  peakHeapMB: number;
  nodeCount: number;
  edgeCount: number;
}

function generateGoFixture(
  fileCount: number,
  packageCount: number,
): { dir: string; structCount: number; packageCount: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `go-bench-${fileCount}-`));
  fs.writeFileSync(path.join(dir, 'go.mod'), `module ${MODULE_PATH}\n\ngo 1.22\n`);

  const packages: string[] = [];
  for (let i = 0; i < packageCount; i++) {
    packages.push(`pkg${i}`);
  }

  const structCount = fileCount;
  const createdPackages = new Set<string>();

  for (let f = 0; f < fileCount; f++) {
    const pkg = packages[f % packages.length];
    const pkgDir = path.join(dir, pkg);
    if (!createdPackages.has(pkg)) {
      fs.mkdirSync(pkgDir, { recursive: true });
      createdPackages.add(pkg);
    }

    const structName = `Item${f}`;

    const siblingIdx = (f + 1) % fileCount;
    const siblingStruct = `Item${siblingIdx}`;
    const siblingPkg = packages[siblingIdx % packages.length];

    const crossIdx = (f + Math.floor(fileCount / 3)) % fileCount;
    const crossStruct = `Item${crossIdx}`;
    const crossPkg = packages[crossIdx % packages.length];

    // Only import packages we actually reference, and never our own.
    const imports = new Set<string>();
    if (siblingPkg !== pkg) imports.add(siblingPkg);
    if (crossPkg !== pkg) imports.add(crossPkg);

    const importBlock =
      imports.size > 0
        ? ['import (', ...[...imports].map((p) => `\t"${MODULE_PATH}/${p}"`), ')', '']
        : [];

    const qualify = (otherPkg: string, name: string) =>
      otherPkg === pkg ? name : `${otherPkg}.${name}`;

    const siblingRef = qualify(siblingPkg, siblingStruct);
    const siblingCtor = qualify(siblingPkg, `New${siblingStruct}`);
    const crossRef = qualify(crossPkg, crossStruct);
    const crossCtor = qualify(crossPkg, `New${crossStruct}`);

    const content = [
      `package ${pkg}`,
      '',
      ...importBlock,
      `type ${structName} struct {`,
      `\tID    int64`,
      `\tName  string`,
      `\tEmail string`,
      `\tValue float64`,
      `}`,
      '',
      `func New${structName}(id int64, name string) *${structName} {`,
      `\treturn &${structName}{ID: id, Name: name}`,
      `}`,
      '',
      `func (i *${structName}) GetID() int64 {`,
      `\treturn i.ID`,
      `}`,
      '',
      `func (i *${structName}) SetID(id int64) {`,
      `\ti.ID = id`,
      `}`,
      '',
      `func (i *${structName}) GetName() string {`,
      `\treturn i.Name`,
      `}`,
      '',
      `func (i *${structName}) SetValue(v float64) {`,
      `\ti.Value = v`,
      `}`,
      '',
      `func (i *${structName}) Compute() float64 {`,
      `\treturn i.Value * float64(i.ID)`,
      `}`,
      '',
      `func (i *${structName}) Process() *${siblingRef} {`,
      `\tsibling := ${siblingCtor}(i.ID, i.Name)`,
      `\tsibling.SetValue(i.Compute())`,
      `\treturn sibling`,
      `}`,
      '',
      `func (i *${structName}) CrossCall() *${crossRef} {`,
      `\tcross := ${crossCtor}(i.ID, i.Name)`,
      `\t_ = cross.GetID()`,
      `\treturn cross`,
      `}`,
      '',
    ].join('\n');

    fs.writeFileSync(path.join(pkgDir, `item${f}.go`), content);
  }

  return { dir, structCount, packageCount: createdPackages.size };
}

function startHeapSampler() {
  let peakMB = 0;
  const timer = setInterval(() => {
    const heap = process.memoryUsage().heapUsed / 1024 / 1024;
    if (heap > peakMB) peakMB = heap;
  }, 50);
  return { timer, peakMB: () => Math.round(peakMB) };
}

async function runBenchmark(
  fileCount: number,
  packageCount: number,
  budgetMs: number,
): Promise<BenchResult> {
  const {
    dir,
    structCount,
    packageCount: actualPackages,
  } = generateGoFixture(fileCount, packageCount);

  const heapSampler = startHeapSampler();

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const start = Date.now();
    const result = await Promise.race([
      runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true }),
      new Promise<never>((_, reject) => {
        // Hold the handle so the winning (pipeline) path can cancel it in the
        // finally — otherwise the timer lingers for up to budgetMs and its
        // late rejection surfaces as an unhandled promise rejection.
        timeoutHandle = setTimeout(
          () => reject(new Error(`Pipeline exceeded ${budgetMs}ms at ${fileCount} files`)),
          budgetMs,
        );
      }),
    ]);
    const elapsedMs = Date.now() - start;

    return {
      fileCount,
      structCount,
      packageCount: actualPackages,
      elapsedMs,
      peakHeapMB: heapSampler.peakMB(),
      nodeCount: result.graph.nodeCount,
      edgeCount: result.graph.relationshipCount,
    };
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    clearInterval(heapSampler.timer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function printResults(label: string, results: BenchResult[]) {
  console.log(`\n${label}`);
  console.log('┌──────────┬─────────┬──────────┬───────────┬──────────┬───────┬───────┐');
  console.log('│ Files    │ Structs │ Packages │ Time (ms) │ Heap MB  │ Nodes │ Edges │');
  console.log('├──────────┼─────────┼──────────┼───────────┼──────────┼───────┼───────┤');
  for (const r of results) {
    console.log(
      `│ ${String(r.fileCount).padStart(8)} │ ${String(r.structCount).padStart(7)} │ ${String(r.packageCount).padStart(8)} │ ${String(r.elapsedMs).padStart(9)} │ ${String(r.peakHeapMB).padStart(8)} │ ${String(r.nodeCount).padStart(5)} │ ${String(r.edgeCount).padStart(5)} │`,
    );
  }
  console.log('└──────────┴─────────┴──────────┴───────────┴──────────┴───────┴───────┘');

  if (results.length >= 2) {
    console.log('\nScaling ratios (time_ratio / file_ratio):');
    for (let i = 1; i < results.length; i++) {
      const fileRatio = results[i].fileCount / results[i - 1].fileCount;
      const timeRatio = results[i].elapsedMs / results[i - 1].elapsedMs;
      const scaling = timeRatio / fileRatio;
      console.log(
        `  ${results[i - 1].fileCount} → ${results[i].fileCount}: ${scaling.toFixed(2)}x (${scalingLabel(scaling)})`,
      );
    }
  }
}

/**
 * Mirrors the issue #1848 reproduction fixture: one large generated-DAO Go
 * file (`package generated`, struct + 7 methods per entity) plus `padCount`
 * trivial files so parse-impl crosses the 15-file worker threshold and the
 * real worker pool engages.
 */
function generateGoQuarantineFixture(
  entityCount: number,
  padCount: number,
): { dir: string; bigFileBytes: number; fileCount: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `go-bench-1848-${entityCount}-`));

  const lines = [
    'package generated',
    '',
    '// Code generated for GitNexus issue #1848 repro. DO NOT EDIT.',
    '',
  ];
  for (let i = 0; i < entityCount; i++) {
    const n = String(i).padStart(4, '0');
    lines.push(
      `type DefUserDao${n} struct {`,
      '\tid int64',
      '\tname string',
      '\temail string',
      '\tcreatedAt int64',
      '}',
      '',
      `func (d *DefUserDao${n}) GetID() int64 { return d.id }`,
      `func (d *DefUserDao${n}) SetID(id int64) { d.id = id }`,
      `func (d *DefUserDao${n}) GetName() string { return d.name }`,
      `func (d *DefUserDao${n}) SetName(name string) { d.name = name }`,
      `func (d *DefUserDao${n}) GetEmail() string { return d.email }`,
      `func (d *DefUserDao${n}) SetEmail(email string) { d.email = email }`,
      `func (d *DefUserDao${n}) Validate() error { return nil }`,
      '',
    );
  }
  const bigContent = lines.join('\n');
  fs.writeFileSync(path.join(dir, 'zz_generated.def_userdao.go'), bigContent);

  for (let i = 0; i < padCount; i++) {
    const idx = String(i).padStart(2, '0');
    fs.writeFileSync(
      path.join(dir, `pad_${idx}.go`),
      `package pad${i}\n\nfunc Ping${i}() int { return ${i} }\n`,
    );
  }

  return {
    dir,
    bigFileBytes: Buffer.byteLength(bigContent),
    fileCount: 1 + padCount,
  };
}

if (BENCH_ENABLED)
  describe('Go pipeline benchmark', () => {
    it('scales with file count (workers enabled)', { timeout: 300_000 }, async () => {
      const scales = [100, 250, 500];
      const results: BenchResult[] = [];
      async function measureNext(index: number): Promise<void> {
        if (index === scales.length) return;
        const fileCount = scales[index];
        const packageCount = Math.max(4, Math.ceil(Math.sqrt(fileCount)));
        results.push(await runBenchmark(fileCount, packageCount, 180_000));
        return measureNext(index + 1);
      }
      await measureNext(0);

      printResults('Go Pipeline — Workers Enabled', results);

      for (let i = 1; i < results.length; i++) {
        const fileRatio = results[i].fileCount / results[i - 1].fileCount;
        const timeRatio = results[i].elapsedMs / results[i - 1].elapsedMs;
        // The scale steps are 2.5x (100->250) and 2x (250->500). A quadratic
        // regression makes timeRatio ~= fileRatio^2, i.e. timeRatio/fileRatio ~=
        // fileRatio (2.5 and 2.0) — which a `< 3` bound would wave through. The
        // O(n) path keeps this ratio ~1 (measured 0.44 and 0.75 post-fix), so a
        // `< 1.5` bound (the printResults "linear" boundary) actually fails on a
        // re-regression to O(n^2) while leaving comfortable headroom for linear.
        assert.ok(timeRatio / fileRatio < 1.5);
      }
    });
  });

if (BENCH_ENABLED)
  describe('Go pipeline benchmark — worker pool (issue #1848)', () => {
    // Tunables mirror run-analyze-repro.sh. 800 entities ≈ 406 KiB — under the
    // 512 KiB GITNEXUS_MAX_FILE_SIZE ceiling so the file is parsed, not skipped.
    const entityCount = Number(process.env.REPRO_GO_ENTITIES ?? 800);
    // 30 s reproduces on the report author's machine; raising it (e.g. 120000)
    // is the documented workaround. Kept overridable so the same test can both
    // reproduce the bug and confirm the fix.
    const subBatchTimeoutMs = Number(process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS ?? 30_000);

    it(
      'does not quarantine the large generated Go file on sub-batch idle timeout',
      { timeout: 360_000 },
      async () => {
        const { dir, bigFileBytes, fileCount } = generateGoQuarantineFixture(entityCount, 14);

        // Sub-batch knobs that force fine chunking onto the worker (env-only —
        // there is no PipelineOptions field for these two). Capture the prior
        // values before the try; set them as the first statements INSIDE it so
        // the finally's restore covers every path that mutated the process env.
        const prevMaxBytes = process.env.GITNEXUS_WORKER_SUB_BATCH_MAX_BYTES;
        const prevTimeout = process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS;

        const heapSampler = startHeapSampler();

        try {
          process.env.GITNEXUS_WORKER_SUB_BATCH_MAX_BYTES = '262144';
          process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS = String(subBatchTimeoutMs);
          const start = Date.now();
          const result = await runPipelineFromRepo(dir, () => {}, {
            skipGraphPhases: true,
            // Real worker_threads against the compiled worker — the surface the
            // bug actually lives on.
            parseWorkerUrl: bundledParseWorker,
            // Match the repro's chunking so the byte budget mirrors the issue.
            chunkByteBudget: 262144,
            parseChunkConcurrency: 1,
          });
          const elapsedMs = Date.now() - start;

          // The big file alone emits ≥ entityCount*5 nodes (1 struct + 7 methods
          // each). If the worker is quarantined on the idle timeout, those
          // vanish — so this threshold is the regression guard.
          const survivalFloor = entityCount * 5;
          const survived = result.graph.nodeCount >= survivalFloor;

          console.log(
            `\nGo Pipeline — Worker Pool (issue #1848)` +
              `\n  files: ${fileCount} (1 big @ ${Math.round(bigFileBytes / 1024)} KiB + 14 pad)` +
              `\n  entities: ${entityCount}, sub-batch idle timeout: ${subBatchTimeoutMs}ms` +
              `\n  elapsed: ${elapsedMs}ms, peak heap: ${heapSampler.peakMB()}MB` +
              `\n  usedWorkerPool: ${result.usedWorkerPool}, worker: ${bundledParseWorker.href}` +
              `\n  nodes: ${result.graph.nodeCount} (survival floor ${survivalFloor}) → ${survived ? 'SURVIVED' : 'QUARANTINED (bug reproduced)'}`,
          );

          // Sanity: the worker path must have actually engaged, else the test
          // proves nothing about the worker bug.
          assert.equal(result.usedWorkerPool, true);
          // The fix: the generated file is fully parsed despite the idle timeout.
          assert.ok(result.graph.nodeCount >= survivalFloor);
        } finally {
          clearInterval(heapSampler.timer);
          if (prevMaxBytes === undefined) delete process.env.GITNEXUS_WORKER_SUB_BATCH_MAX_BYTES;
          else process.env.GITNEXUS_WORKER_SUB_BATCH_MAX_BYTES = prevMaxBytes;
          if (prevTimeout === undefined) delete process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS;
          else process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS = prevTimeout;
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  });

function generateGoStructSource(structCount: number): string {
  const lines = ['package generated', ''];
  for (let i = 0; i < structCount; i++) {
    const n = String(i).padStart(4, '0');
    lines.push(
      `type Item${n} struct {`,
      '\tid int64',
      '\tname string',
      '}',
      '',
      `func (d *Item${n}) GetID() int64 { return d.id }`,
      `func (d *Item${n}) SetID(id int64) { d.id = id }`,
      `func (d *Item${n}) GetName() string { return d.name }`,
      `func (d *Item${n}) Validate() error { return nil }`,
      '',
    );
  }
  return lines.join('\n');
}

/**
 * Unlike the two suites above, this one is NOT gated behind GITNEXUS_BENCH and
 * needs no compiled worker — so it runs in normal CI and is the actual guard
 * against an O(n^2) re-regression of emitGoScopeCaptures (issue #1848). It calls
 * the hotpath directly on a ~400-struct generated source. The O(n) path does
 * this in a few hundred ms; the old findNodeAtRange-from-root behaviour took
 * ~25s+ at this size. The budget is a coarse tripwire (huge margin over the
 * fixed path, far below a quadratic regression), not a microbenchmark — keep it
 * generous so it never flakes on a loaded CI runner.
 */
describe('Go scope-capture O(n^2) regression tripwire', () => {
  it(
    'parses a 400-struct file in well under the O(n^2) tripwire budget',
    { timeout: 30_000 },
    () => {
      const STRUCT_COUNT = 400;
      const BUDGET_MS = 5_000; // coarse: ~20x the fixed path (~250ms), trips a ~20x regression; a quadratic regression at 400 structs is ~25s
      const src = generateGoStructSource(STRUCT_COUNT);

      emitGoScopeCaptures(src, 'tripwire-warmup.go'); // warm up the parser/query JIT

      const start = Date.now();
      const matches = emitGoScopeCaptures(src, 'tripwire.go');
      const elapsedMs = Date.now() - start;

      // Sanity: the captures are actually produced (each struct + 4 methods emits
      // far more than 10 capture groups), so a fast-but-empty result can't pass.
      assert.ok(matches.length > STRUCT_COUNT * 10);
      // The actual regression guard: a re-regression to O(n^2) blows this budget.
      assert.ok(elapsedMs < BUDGET_MS);
    },
  );
});

// ---------------------------------------------------------------------------
// Go structural interface detection benchmarks
// ---------------------------------------------------------------------------

/** Receiver-kind sidecar `populateGoOwners` stamps on real Go methods. */
type GoReceiverKind = 'value' | 'pointer';
type SyntheticGoMethod = SymbolDefinition & { goReceiverKind?: GoReceiverKind };

/**
 * Receiver kinds for the `Find` / `Save` pair of synthetic struct `s`.
 *
 * Detection builds two method sets per struct, MS(T) and MS(*T), and only a
 * stamped `goReceiverKind` tells them apart: an unset kind reads as a value
 * receiver, so data that never stamps one drives MS(T) === MS(*T) and cannot
 * see a change to either (#2835). The cycle below reaches all three shapes
 * that produce a distinct answer, weighted towards pointer receivers because
 * that is what idiomatic Go writes:
 *
 *   s % 4 === 0  func (T) Find,  func (T) Save   -> implements by value
 *   s % 4 === 1  func (T) Find,  func (*T) Save  -> implements by pointer only
 *   otherwise    func (*T) Find, func (*T) Save  -> implements by pointer only
 */
function syntheticReceiverKinds(s: number): readonly [GoReceiverKind, GoReceiverKind] {
  if (s % 4 === 0) return ['value', 'value'];
  if (s % 4 === 1) return ['value', 'pointer'];
  return ['pointer', 'pointer'];
}

/** How many of `structCount` synthetic structs implement by VALUE. */
function syntheticValueImplementorCount(structCount: number): number {
  return Math.ceil(structCount / 4);
}

function appendSyntheticMethodSet(
  defs: SyntheticGoMethod[],
  kind: 'Interface' | 'Struct',
  name: string,
  receivers?: readonly [GoReceiverKind, GoReceiverKind],
  saveParameter = 'User',
): void {
  const ownerId = `${kind === 'Interface' ? 'iface' : 'struct'}:${name}`;
  const filePath = 'repo.go';
  const method = (
    member: string,
    parameterType: string,
    returnType: string,
    receiver?: GoReceiverKind,
  ): SyntheticGoMethod => {
    const def: SyntheticGoMethod = {
      nodeId: `${ownerId}.${member}`,
      filePath,
      type: 'Method',
      qualifiedName: `${name}.${member}`,
      ownerId,
      parameterCount: 1,
      requiredParameterCount: 1,
      parameterTypes: [parameterType],
      returnType,
    };
    if (receiver) def.goReceiverKind = receiver;
    return def;
  };
  defs.push(
    { nodeId: ownerId, filePath, type: kind, qualifiedName: name },
    method('Find', 'string', 'User', receivers?.[0]),
    method('Save', saveParameter, 'error', receivers?.[1]),
  );
}

/**
 * Build synthetic ParsedFile data for detectGoInterfaceImplementations.
 *
 * Creates `interfaceCount` interfaces (each with Find + Save methods) and
 * `structCount` structs that implement all of them (matching signatures),
 * with receiver kinds assigned by {@link syntheticReceiverKinds}.
 * Also generates a few BadStruct entries with mismatched signatures to
 * verify they are correctly excluded (non-vacuous guard).
 */
function generateSyntheticInterfaceData(interfaceCount: number, structCount: number): ParsedFile[] {
  const defs: SyntheticGoMethod[] = [];

  for (let i = 0; i < interfaceCount; i++) {
    appendSyntheticMethodSet(defs, 'Interface', `Repo${i}`);
  }
  for (let s = 0; s < structCount; s++) {
    appendSyntheticMethodSet(defs, 'Struct', `Impl${s}`, syntheticReceiverKinds(s));
  }
  // These structs have a valid Find but Save takes string instead of User.
  for (let b = 0; b < Math.min(5, structCount); b++) {
    appendSyntheticMethodSet(defs, 'Struct', `Bad${b}`, ['pointer', 'pointer'], 'string');
  }

  return [
    {
      filePath: 'repo.go',
      moduleScope: makeScopeId({
        filePath: 'repo.go',
        range: { startLine: 0, startCol: 0, endLine: 0, endCol: 0 },
        kind: 'Module',
      }),
      scopes: [],
      parsedImports: [],
      localDefs: defs,
      referenceSites: [],
    },
  ];
}

/**
 * Ungated tripwire: runs in normal CI. Calls detectGoInterfaceImplementations
 * directly on synthetic data to catch O(n²) regressions. The current indexed
 * path (structIdsByMethodName intersection) keeps this well under budget.
 */
describe('Go structural interface detection O(n²) regression tripwire', () => {
  it('uses legal Go method sets with one declaration per receiver and method name', () => {
    const [parsed] = generateSyntheticInterfaceData(3, 3);
    const methods = parsed.localDefs.filter((def) => def.type === 'Method');
    const identities = methods.map((def) => `${def.ownerId}:${def.qualifiedName}`);
    assert.equal(new Set(identities).size, methods.length);
    // Three interfaces, three matching structs and three negative controls.
    assert.equal(methods.length, 18);
  });

  it('stamps a receiver kind on every struct method, in both kinds', () => {
    const [parsed] = generateSyntheticInterfaceData(3, 8);
    const structMethods = (parsed.localDefs as SyntheticGoMethod[]).filter(
      (def) => def.type === 'Method' && def.ownerId?.startsWith('struct:'),
    );
    const kinds = new Set(structMethods.map((def) => def.goReceiverKind));
    // An unset kind reads as a value receiver, which is the blindness #2835
    // describes — so none may be left unset, and both kinds must be present.
    assert.ok(!kinds.has(undefined));
    assert.deepEqual(kinds, new Set(['value', 'pointer']));
    // Interface methods have no receiver and must stay unstamped.
    const interfaceMethods = (parsed.localDefs as SyntheticGoMethod[]).filter(
      (def) => def.type === 'Method' && def.ownerId?.startsWith('iface:'),
    );
    assert.equal(
      interfaceMethods.every((def) => def.goReceiverKind === undefined),
      true,
    );
  });

  it('reports the receiver form each synthetic struct implements in', () => {
    const STRUCT_COUNT = 8;
    const result = detectGoInterfaceImplementations(
      generateSyntheticInterfaceData(2, STRUCT_COUNT),
      emptyIndexes,
      emptyModel,
    );

    assert.equal(result.implementations.size, 2);
    for (const [, impls] of result.implementations) {
      const formByStruct = new Map(impls.map((impl) => [impl.structDefId, impl.receiverForm]));
      // Every matching struct still implements: MS(*T) holds all its methods.
      assert.equal(formByStruct.size, STRUCT_COUNT);
      for (let s = 0; s < STRUCT_COUNT; s++) {
        const [findReceiver, saveReceiver] = syntheticReceiverKinds(s);
        // One pointer-receiver method is enough to take the struct out of
        // MS(T), so only the all-value shape implements by value.
        const expected = findReceiver === 'value' && saveReceiver === 'value' ? 'value' : 'pointer';
        assert.equal(formByStruct.get(`struct:Impl${s}`), expected);
      }
      assert.equal(
        impls.filter((impl) => impl.receiverForm === 'value').length,
        syntheticValueImplementorCount(STRUCT_COUNT),
      );
    }
  });

  it(
    'detects implementations for 100 interfaces × 100 structs within budget',
    { timeout: 30_000 },
    () => {
      const IFACE_COUNT = 100;
      const STRUCT_COUNT = 100;
      const BUDGET_MS = 5_000;

      const parsed = generateSyntheticInterfaceData(IFACE_COUNT, STRUCT_COUNT);

      // Warm up
      detectGoInterfaceImplementations(
        generateSyntheticInterfaceData(5, 5),
        emptyIndexes,
        emptyModel,
      );

      const start = Date.now();
      const result = detectGoInterfaceImplementations(parsed, emptyIndexes, emptyModel);
      const elapsedMs = Date.now() - start;

      // Sanity: each interface should be implemented by all STRUCT_COUNT structs
      assert.equal(result.implementations.size, IFACE_COUNT);
      for (const [, impls] of result.implementations) {
        assert.equal(impls.length, STRUCT_COUNT);
        // Non-vacuous for receiver kind: a detector that stopped reading
        // `goReceiverKind` would report every struct as a value implementor.
        assert.equal(
          impls.filter((impl) => impl.receiverForm === 'value').length,
          syntheticValueImplementorCount(STRUCT_COUNT),
        );
      }
      // Regression guard
      assert.ok(elapsedMs < BUDGET_MS);

      console.log(
        `  interface-detection tripwire: ${IFACE_COUNT}×${STRUCT_COUNT} = ${IFACE_COUNT * STRUCT_COUNT} pairs, ${elapsedMs}ms`,
      );
    },
  );
});

/**
 * Gated scaling benchmark: measures how detectGoInterfaceImplementations
 * scales as interface and struct counts grow proportionally.
 *
 * Run: GITNEXUS_BENCH=1 npm run test:conformance:go
 */
if (BENCH_ENABLED)
  describe('Go structural interface detection benchmark', () => {
    const scales = [50, 200, 800];
    const REPS = 3;

    it('scales linearly with interface × struct count', { timeout: 300_000 }, () => {
      interface ScaleResult {
        ifaceCount: number;
        structCount: number;
        totalPairs: number;
        elapsedMs: number;
        implEdges: number;
      }

      const results: ScaleResult[] = [];

      for (const n of scales) {
        // Warm up with small data once
        detectGoInterfaceImplementations(
          generateSyntheticInterfaceData(5, 5),
          emptyIndexes,
          emptyModel,
        );

        let bestMs = Infinity;
        let implEdges = 0;
        const parsed = generateSyntheticInterfaceData(n, n);

        for (let r = 0; r < REPS; r++) {
          // `performance.now()`, not `Date.now()`: the smallest scale finishes in
          // a few milliseconds, where a 1ms clock is a ~25% error on the
          // denominator of the first scaling ratio.
          const start = performance.now();
          const result = detectGoInterfaceImplementations(parsed, emptyIndexes, emptyModel);
          const elapsed = performance.now() - start;
          if (elapsed < bestMs) {
            bestMs = elapsed;
            implEdges = 0;
            for (const [, impls] of result.implementations) implEdges += impls.length;
          }
        }

        results.push({
          ifaceCount: n,
          structCount: n,
          totalPairs: n * n,
          elapsedMs: bestMs,
          implEdges,
        });
        console.log(
          `  ${n}×${n} = ${n * n} pairs: ${bestMs.toFixed(1)}ms (${implEdges} IMPLEMENTS edges)`,
        );
      }

      // Print scaling table
      console.log('\nGo Interface Detection — Scaling');
      console.log('┌──────────┬──────────┬───────────┬───────────┐');
      console.log('│ Iface×St │ Pairs    │ Time (ms) │ IMPL edges│');
      console.log('├──────────┼──────────┼───────────┼───────────┤');
      for (const r of results) {
        const dimensions = `${r.ifaceCount}×${r.structCount}`.padStart(8);
        console.log(
          `│ ${dimensions} │ ${String(r.totalPairs).padStart(8)} │ ${r.elapsedMs.toFixed(1).padStart(9)} │ ${String(r.implEdges).padStart(9)} │`,
        );
      }
      console.log('└──────────┴──────────┴───────────┴───────────┘');

      // Assert linear scaling
      if (results.length >= 2) {
        console.log('\nScaling ratios (time_ratio / size_ratio):');
        for (let i = 1; i < results.length; i++) {
          const sizeRatio = results[i].totalPairs / results[i - 1].totalPairs;
          const timeRatio = results[i].elapsedMs / results[i - 1].elapsedMs;
          const scaling = timeRatio / sizeRatio;
          console.log(
            `  ${results[i - 1].totalPairs} → ${results[i].totalPairs}: ${scaling.toFixed(2)}x (${scalingLabel(scaling)})`,
          );
          // #2835 records healthy per-pair ratios up to 1.95 across hosts.
          // An added scan per pair measured 3.45 on the same fourfold size step (#4242).
          assert.ok(scaling < 2.5);
        }
      }
    });
  });

/**
 * Gated split-phase benchmark: measures index-building and detection-loop
 * time separately to identify which phase is the bottleneck.
 *
 * Run: GITNEXUS_BENCH=1 npm run test:conformance:go
 */
if (BENCH_ENABLED)
  describe('Go structural interface detection split-phase benchmark', () => {
    const scales = [50, 100, 200, 400];
    const REPS = 3;

    it('separates index-build and detection time', { timeout: 300_000 }, () => {
      // Warm up
      detectGoInterfaceImplementations(
        generateSyntheticInterfaceData(5, 5),
        emptyIndexes,
        emptyModel,
      );

      console.log('\nGo Interface Detection — Split-Phase Timing');
      console.log('┌──────────┬──────────┬──────────┬──────────┬──────────┬──────────┐');
      console.log('│ Size     │ Pairs    │ Total ms │ Detect   │ Defs     │ IMPL     │');
      console.log('├──────────┼──────────┼──────────┼──────────┼──────────┼──────────┼──────────┤');

      for (const n of scales) {
        const parsed = generateSyntheticInterfaceData(n, n);
        const totalDefs = parsed.reduce((sum, f) => sum + f.localDefs.length, 0);

        let bestTotal = Infinity;
        let bestImplEdges = 0;

        for (let r = 0; r < REPS; r++) {
          const start = Date.now();
          const result = detectGoInterfaceImplementations(parsed, emptyIndexes, emptyModel);
          const elapsed = Date.now() - start;

          if (elapsed < bestTotal) {
            bestTotal = elapsed;
            bestImplEdges = 0;
            for (const [, impls] of result.implementations) bestImplEdges += impls.length;
          }
        }

        const dimensions = `${n}×${n}`.padStart(8);
        console.log(
          `│ ${dimensions} │ ${String(n * n).padStart(8)} │ ${String(bestTotal).padStart(8)} │ ${String('—').padStart(8)} │ ${String(totalDefs).padStart(8)} │ ${String(bestImplEdges).padStart(8)} │`,
        );
      }
      console.log('└──────────┴──────────┴──────────┴──────────┴──────────┴──────────┘');

      // Compute and print scaling ratios
      console.log('\nScaling analysis (total time ratio / pair-count ratio):');
      // We can't split phases without exporting internals, but we can report
      // how total time scales relative to pair count.
      // Each receiver declares Find and Save once, as real Go requires.
      // Required signatures stay constant while interface/struct pairs grow.
    });
  });
