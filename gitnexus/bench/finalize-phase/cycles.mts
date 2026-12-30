/**
 * Adversarial import cycles for the shared `finalize` pass (#946).
 *
 * Every shape puts all files in ONE strongly connected component, so the
 * whole workload runs through the bounded SCC fixpoint, whose cap is the
 * number of import edges inside the SCC. The run checks deterministic
 * invariants (termination, edge accounting, one SCC, stable output) and
 * reports how finalize time grows with the number of intra-SCC edges.
 *
 *   node --expose-gc --import tsx bench/finalize-phase/cycles.mts --check
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  finalize,
  type FinalizeFile,
  type FinalizeHooks,
  type ParsedImport,
} from 'gitnexus-shared';
import { checkCycleResult, growthExponent, median } from './analysis.mjs';

/** Imports of missing names each file in the dense shape makes. */
const DENSE_FANOUT = 8;

interface Workload {
  readonly files: FinalizeFile[];
  readonly expectedLinked: number;
  readonly expectedUnresolved: number;
}

const pathOf = (i: number) => `cycle/m${i}.ts`;
const scopeOf = (i: number) => `scope:m${i}`;
const classDef = (i: number, name: string) => ({
  nodeId: `def:m${i}:${name}`,
  filePath: pathOf(i),
  type: 'Class' as const,
  qualifiedName: name,
});
const named = (name: string, target: number): ParsedImport => ({
  kind: 'named',
  localName: name,
  importedName: name,
  targetRaw: pathOf(target),
});

/** Each file imports one existing and one missing name from the next file. */
function ring(count: number): Workload {
  const files = Array.from({ length: count }, (_, i) => {
    const next = (i + 1) % count;
    return {
      filePath: pathOf(i),
      moduleScope: scopeOf(i),
      localDefs: [classDef(i, `C${i}`)],
      parsedImports: [named(`C${next}`, next), named(`Missing${i}`, next)],
    };
  });
  return { files, expectedLinked: count, expectedUnresolved: count };
}

/**
 * Each file imports missing names from its next `DENSE_FANOUT` files: the
 * largest intra-SCC edge count per file, so the largest cap and the most
 * drafts per pass. No edge can link, so the first pass makes no progress and
 * the fixpoint stops after that one pass, whatever its cap.
 */
function dense(count: number): Workload {
  const fanout = Math.min(DENSE_FANOUT, count - 1);
  const files = Array.from({ length: count }, (_, i) => ({
    filePath: pathOf(i),
    moduleScope: scopeOf(i),
    localDefs: [classDef(i, `C${i}`)],
    parsedImports: Array.from({ length: fanout }, (_, k) => {
      const target = (i + k + 1) % count;
      return named(`Absent${i}_${target}`, target);
    }),
  }));
  return { files, expectedLinked: 0, expectedUnresolved: count * fanout };
}

/**
 * File 0 declares `X`; every other file re-exports `X` from the next file, and
 * file 0 imports a name from file 1 to close the cycle. Each re-export settles
 * only through the multi-hop closure, the longest chain being `count - 1` hops.
 */
function reexportRing(count: number): Workload {
  const files = Array.from({ length: count }, (_, i) => {
    const next = (i + 1) % count;
    const parsedImports: ParsedImport[] =
      i === 0
        ? [named('C1', 1)]
        : [{ kind: 'reexport', localName: 'X', importedName: 'X', targetRaw: pathOf(next) }];
    return {
      filePath: pathOf(i),
      moduleScope: scopeOf(i),
      localDefs: i === 0 ? [classDef(0, 'X'), classDef(0, 'C0')] : [classDef(i, `C${i}`)],
      parsedImports,
    };
  });
  return { files, expectedLinked: count, expectedUnresolved: 0 };
}

const SHAPES = { ring, dense, 'reexport-ring': reexportRing } as const;
type ShapeName = keyof typeof SHAPES;

function hooksFor(files: readonly FinalizeFile[]): FinalizeHooks {
  const paths = new Set(files.map((file) => file.filePath));
  return {
    resolveImportTarget: (target) => (paths.has(target) ? target : null),
    expandsWildcardTo: () => [],
    mergeBindings: (existing, incoming) => [...existing, ...incoming],
  };
}

function runOnce(shape: ShapeName, count: number) {
  const workload = SHAPES[shape](count);
  const hooks = hooksFor(workload.files);
  global.gc?.();
  const started = performance.now();
  const result = finalize({ files: workload.files, workspaceIndex: undefined }, hooks);
  const elapsedMs = performance.now() - started;
  const serialized = JSON.stringify({
    imports: [...result.imports],
    bindings: [...result.bindings].map(([scope, bindings]) => [scope, [...bindings]]),
    sccs: result.sccs,
    stats: { ...result.stats, refusedWildcardBindings: undefined },
  });
  return {
    shape,
    files: count,
    elapsedMs,
    totalEdges: result.stats.totalEdges,
    linkedEdges: result.stats.linkedEdges,
    unresolvedEdges: result.stats.unresolvedEdges,
    sccCount: result.stats.sccCount,
    largestSccSize: result.stats.largestSccSize,
    expectedLinked: workload.expectedLinked,
    expectedUnresolved: workload.expectedUnresolved,
    fingerprint: createHash('sha256').update(serialized).digest('hex'),
  };
}

const args = process.argv.slice(2);
const value = (flag: string, fallback: string) => {
  const index = args.indexOf(flag);
  return index < 0 ? fallback : args[index + 1];
};
const sizes = value('--sizes', '100,1000,10000').split(',').map(Number);
const repetitions = Number(value('--repetitions', '5'));
const shapes = value('--shapes', Object.keys(SHAPES).join(',')).split(',') as ShapeName[];
const output = value('--output', '');
const check = args.includes('--check');
assert.ok(
  sizes.every((n) => Number.isSafeInteger(n) && n >= 2),
  'Sizes must be integers >= 2',
);
assert.ok(Number.isSafeInteger(repetitions) && repetitions >= 1, 'Repetitions must be >= 1');
for (const shape of shapes) assert.ok(shape in SHAPES, `Unknown shape: ${shape}`);

const failures: string[] = [];
const report = [];
for (const shape of shapes) {
  const rows = [];
  for (const count of sizes) {
    const runs = Array.from({ length: repetitions }, () => runOnce(shape, count));
    const first = runs[0];
    const problems = checkCycleResult(first);
    if (new Set(runs.map((run) => run.fingerprint)).size !== 1) {
      problems.push('output differs between repetitions');
    }
    for (const problem of problems) failures.push(`${shape}/${count}: ${problem}`);
    const elapsedMs = median(runs.map((run) => run.elapsedMs));
    rows.push({
      ...first,
      elapsedMs,
      nsPerEdge: (elapsedMs * 1e6) / first.totalEdges,
      ok: problems.length === 0,
    });
    console.error(
      `${shape} files=${count} edges=${first.totalEdges} finalize=${elapsedMs.toFixed(1)}ms ` +
        `unresolved=${first.unresolvedEdges} ${problems.length === 0 ? 'ok' : 'FAIL'}`,
    );
  }
  const timed = rows.filter((row) => row.elapsedMs > 0);
  report.push({
    shape,
    rows,
    // value ~ edges^k; the cap allows O(edges^2) work per SCC, a single
    // productive pass plus one confirming pass is O(edges).
    timeGrowthExponent:
      new Set(timed.map((row) => row.totalEdges)).size >= 2
        ? growthExponent(timed.map((row) => ({ n: row.totalEdges, value: row.elapsedMs })))
        : null,
  });
}

const json = JSON.stringify({ benchmark: 'finalize-phase/cycles', repetitions, report }, null, 2);
if (output) writeFileSync(output, `${json}\n`);
console.log(json);
if (check && failures.length > 0) {
  console.error(failures.join('\n'));
  process.exit(1);
}
