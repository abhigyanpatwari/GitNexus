/**
 * `Registry.lookup` latency as a file grows (#946).
 *
 * Each tier is one module with N declarations (half classes, half functions)
 * and a class > function > block scope chain. Lookups start in the innermost
 * block, so every call walks the whole lexical chain. Calls rotate through five
 * cases: a class and a function found at module scope by simple name, a bare
 * miss, and two dotted names that only the global qualified-name fallback
 * (lookupCore step 6, which runs for dotted names only) can answer: a hit
 * (`big.C0`) and a miss (`big.Missing0`).
 *
 * Each tier runs in a fresh process. Its 5,120 queries are built and their
 * answers checked before timing; the timed loops only call `lookup`. Two
 * independent samples are taken:
 *
 * - throughput: the mean cost per call over batches of `BATCH` calls. Precise
 *   enough to fit growth across tiers, but a batch mean hides how single calls
 *   spread, so it says nothing about tail latency.
 * - per call: every call timed on its own, minus the measured cost of reading
 *   the clock. Its p99 / p50 is the tail check.
 *
 *   node --import tsx bench/finalize-phase/lookup.mts --check
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  buildClassRegistry,
  buildDefIndex,
  buildMethodRegistry,
  buildModuleScopeIndex,
  buildQualifiedNameIndex,
  buildScopeTree,
  type BindingRef,
  type RegistryContext,
  type Scope,
  type ScopeId,
  type ScopeKind,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { lookupVerdict, summarizeLookupTier } from './analysis.mjs';

const MARKER = 'LOOKUP_BENCH_RESULT ';
const FILE = 'src/big.ts';
// ~1,000 calls take a few milliseconds, long enough that one minor GC pause
// does not dominate a batch and read as algorithmic tail latency.
const BATCH = 1000;
const WARMUP_BATCHES = 20;
/** Single calls timed on their own per tier, for the per-call latency distribution. */
const DEFAULT_CALLS = 200_000;

function scope(
  id: ScopeId,
  parent: ScopeId | null,
  kind: ScopeKind,
  startLine: number,
  endLine: number,
  bindings = new Map<string, readonly BindingRef[]>(),
  ownedDefs: readonly SymbolDefinition[] = [],
): Scope {
  return {
    id,
    parent,
    kind,
    range: { startLine, startCol: 0, endLine, endCol: 0 },
    filePath: FILE,
    bindings,
    ownedDefs,
    imports: [],
    typeBindings: new Map(),
  };
}

/** One module with `defs` declarations and a three-deep nested scope chain. */
function buildTier(defs: number) {
  const declarations: SymbolDefinition[] = [];
  const bindings = new Map<string, readonly BindingRef[]>();
  for (let i = 0; i < defs; i++) {
    const isClass = i % 2 === 0;
    const name = isClass ? `C${i}` : `f${i}`;
    const def: SymbolDefinition = {
      nodeId: `def:${name}`,
      filePath: FILE,
      type: isClass ? 'Class' : 'Function',
      qualifiedName: `big.${name}`,
    };
    declarations.push(def);
    bindings.set(name, [{ def, origin: 'local' }]);
  }
  const end = defs + 20;
  const scopes = [
    scope('scope:module', null, 'Module', 1, end, bindings, declarations),
    scope('scope:class', 'scope:module', 'Class', 2, end - 1),
    scope('scope:fn', 'scope:class', 'Function', 3, end - 2),
    scope('scope:block', 'scope:fn', 'Block', 4, end - 3),
  ];
  const ctx: RegistryContext = {
    scopes: buildScopeTree(scopes),
    defs: buildDefIndex(declarations),
    qualifiedNames: buildQualifiedNameIndex(declarations),
    moduleScopes: buildModuleScopeIndex([{ filePath: FILE, moduleScopeId: 'scope:module' }]),
    ownedMembersByOwner: () => [],
    providers: {},
  };
  return { classes: buildClassRegistry(ctx), methods: buildMethodRegistry(ctx) };
}

type LookupKind = 'class' | 'function' | 'miss' | 'qualified' | 'qualified-miss';
const KINDS: readonly LookupKind[] = ['class', 'function', 'miss', 'qualified', 'qualified-miss'];
/** Queries built per tier, cycled through by the timed loop. A multiple of KINDS.length. */
const POOL_SIZE = 5 * 1024;

interface Query {
  readonly kind: LookupKind;
  readonly name: string;
  readonly registry: { lookup(name: string, scope: string): readonly unknown[] };
}

/**
 * Every query of a tier, built before timing so the timed loop does nothing
 * but call `lookup`. Names come from a deterministic xorshift, so every run
 * asks the same questions.
 */
function buildQueries(defs: number, registries: ReturnType<typeof buildTier>): Query[] {
  const queries: Query[] = [];
  let state = 0x9e3779b9;
  for (let i = 0; i < POOL_SIZE; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const index = (state >>> 0) % defs;
    // Even indices are classes, odd indices functions. With an odd `defs`
    // the last index is a class, so step back to the previous function.
    const even = index - (index % 2);
    const odd = even + 1 < defs ? even + 1 : even - 1;
    const kind = KINDS[i % KINDS.length];
    let name: string;
    if (kind === 'class') name = `C${even}`;
    else if (kind === 'function') name = `f${odd}`;
    else if (kind === 'miss') name = `Missing${index}`;
    else if (kind === 'qualified') name = `big.C${even}`;
    else name = `big.Missing${index}`;
    const registry = kind === 'function' ? registries.methods : registries.classes;
    queries.push({ kind, name, registry });
  }
  return queries;
}

/** Untimed pass: hits must find a declaration, misses must find nothing. */
function verifyQueries(queries: readonly Query[]): void {
  for (const { kind, name, registry } of queries) {
    const found = registry.lookup(name, 'scope:block').length;
    const expectMiss = kind === 'miss' || kind === 'qualified-miss';
    if (expectMiss ? found !== 0 : found === 0) {
      throw new Error(`lookup ${kind} ${name} returned ${found} results`);
    }
  }
}

/** Median cost of one clock read pair with nothing between them. */
function timerOverheadNs(): number {
  const samples = new Float64Array(10_000);
  for (let i = 0; i < samples.length; i++) {
    const started = process.hrtime.bigint();
    samples[i] = Number(process.hrtime.bigint() - started);
  }
  return samples.sort()[samples.length / 2];
}

function sampleTier(defs: number, batches: number, calls: number) {
  const queries = buildQueries(defs, buildTier(defs));
  verifyQueries(queries);
  // Summed result counts keep the calls observable, so they cannot be
  // optimized away; reported as `results`.
  let results = 0;
  let next = 0;
  const run = (calls: number) => {
    for (let i = 0; i < calls; i++) {
      const query = queries[next];
      results += query.registry.lookup(query.name, 'scope:block').length;
      next = next + 1 === POOL_SIZE ? 0 : next + 1;
    }
  };
  run(WARMUP_BATCHES * BATCH);
  const nanos: number[] = [];
  for (let batch = 0; batch < batches; batch++) {
    const started = process.hrtime.bigint();
    run(BATCH);
    nanos.push(Number(process.hrtime.bigint() - started) / BATCH);
  }
  // Per-call pass. Each sample is clamped to 1 ns so a call faster than the
  // measured clock overhead cannot produce a zero or negative latency.
  const overhead = timerOverheadNs();
  const callNanos = new Float64Array(calls);
  for (let i = 0; i < calls; i++) {
    const query = queries[next];
    const started = process.hrtime.bigint();
    results += query.registry.lookup(query.name, 'scope:block').length;
    callNanos[i] = Math.max(1, Number(process.hrtime.bigint() - started) - overhead);
    next = next + 1 === POOL_SIZE ? 0 : next + 1;
  }
  return { ...summarizeLookupTier(defs, nanos, callNanos), timerOverheadNs: overhead, results };
}

const args = process.argv.slice(2);
if (args[0] === '--worker') {
  const tier = sampleTier(Number(args[1]), Number(args[2]), Number(args[3]));
  console.log(MARKER + JSON.stringify(tier));
} else {
  const value = (flag: string, fallback: string) => {
    const index = args.indexOf(flag);
    return index < 0 ? fallback : args[index + 1];
  };
  const tiers = value('--defs', '100,1000,10000,100000').split(',').map(Number);
  const batches = Number(value('--batches', '500'));
  const calls = Number(value('--calls', String(DEFAULT_CALLS)));
  const output = value('--output', '');
  const check = args.includes('--check');
  assert.ok(tiers.length >= 2, 'Need at least two --defs tiers');
  assert.ok(
    [...tiers, batches, calls].every((n) => Number.isSafeInteger(n) && n >= 2),
    'Tiers, batches and calls must be integers >= 2',
  );
  const results = tiers.map((defs) => {
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(import.meta.url),
        '--worker',
        String(defs),
        String(batches),
        String(calls),
      ],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    const line = child.stdout?.split('\n').find((row) => row.startsWith(MARKER));
    if (child.status !== 0 || line === undefined) {
      throw new Error(`defs=${defs}: ${child.stderr || child.error?.message || child.status}`);
    }
    const tier = JSON.parse(line.slice(MARKER.length));
    console.error(
      `defs=${defs} throughput p50=${tier.throughput.p50.toFixed(0)}ns ` +
        `per-call p50=${tier.perCall.p50.toFixed(0)}ns p99=${tier.perCall.p99.toFixed(0)}ns ` +
        `tail=${tier.perCall.tail.toFixed(2)}`,
    );
    return tier;
  });
  const verdict = lookupVerdict(results);
  const json = JSON.stringify(
    {
      benchmark: 'finalize-phase/lookup',
      batchSize: BATCH,
      callsPerTier: calls,
      tiers: results,
      verdict,
    },
    null,
    2,
  );
  if (output) writeFileSync(output, `${json}\n`);
  console.log(json);
  if (check && !verdict.pass) {
    console.error(
      `Lookup latency growth exponent ${verdict.exponent.toFixed(3)} ` +
        `(limit ${verdict.growthLimit}); tiers with a per-call tail: ${verdict.tiersWithTail.join(', ') || 'none'}`,
    );
    process.exit(1);
  }
}
