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
 * Each tier runs in a fresh process. Latency is sampled per batch of
 * `BATCH` calls, so p99 describes batch means, not single calls.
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

/** Deterministic xorshift so every run asks for the same names. */
function* names(defs: number): Generator<{ kind: LookupKind; name: string }, never> {
  let state = 0x9e3779b9;
  for (let call = 0; ; call++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const index = (state >>> 0) % defs;
    // Even indices are classes, odd indices functions. With an odd `defs`
    // the last index is a class, so step back to the previous function.
    const even = index - (index % 2);
    const odd = even + 1 < defs ? even + 1 : even - 1;
    const kind = KINDS[call % KINDS.length];
    const name = {
      class: `C${even}`,
      function: `f${odd}`,
      miss: `Missing${index}`,
      qualified: `big.C${even}`,
      'qualified-miss': `big.Missing${index}`,
    }[kind];
    yield { kind, name };
  }
}

function sampleTier(defs: number, batches: number) {
  const { classes, methods } = buildTier(defs);
  const source = names(defs);
  const call = () => {
    const { kind, name } = source.next().value;
    const found =
      kind === 'function'
        ? methods.lookup(name, 'scope:block')
        : classes.lookup(name, 'scope:block');
    const expectMiss = kind === 'miss' || kind === 'qualified-miss';
    if (expectMiss ? found.length !== 0 : found.length === 0) {
      throw new Error(`lookup ${kind} ${name} returned ${found.length} results`);
    }
  };
  for (let i = 0; i < WARMUP_BATCHES * BATCH; i++) call();
  const nanos: number[] = [];
  for (let batch = 0; batch < batches; batch++) {
    const started = process.hrtime.bigint();
    for (let i = 0; i < BATCH; i++) call();
    nanos.push(Number(process.hrtime.bigint() - started) / BATCH);
  }
  return summarizeLookupTier(defs, nanos);
}

const args = process.argv.slice(2);
if (args[0] === '--worker') {
  console.log(MARKER + JSON.stringify(sampleTier(Number(args[1]), Number(args[2]))));
} else {
  const value = (flag: string, fallback: string) => {
    const index = args.indexOf(flag);
    return index < 0 ? fallback : args[index + 1];
  };
  const tiers = value('--defs', '100,1000,10000,100000').split(',').map(Number);
  const batches = Number(value('--batches', '500'));
  const output = value('--output', '');
  const check = args.includes('--check');
  assert.ok(tiers.length >= 2, 'Need at least two --defs tiers');
  assert.ok(
    [...tiers, batches].every((n) => Number.isSafeInteger(n) && n >= 2),
    'Tiers and batches must be integers >= 2',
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
      ],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    const line = child.stdout?.split('\n').find((row) => row.startsWith(MARKER));
    if (child.status !== 0 || line === undefined) {
      throw new Error(`defs=${defs}: ${child.stderr || child.error?.message || child.status}`);
    }
    const tier = JSON.parse(line.slice(MARKER.length));
    console.error(
      `defs=${defs} p50=${tier.p50.toFixed(0)}ns p99=${tier.p99.toFixed(0)}ns ` +
        `tail=${tier.tail.toFixed(2)}`,
    );
    return tier;
  });
  const verdict = lookupVerdict(results);
  const json = JSON.stringify(
    { benchmark: 'finalize-phase/lookup', batchSize: BATCH, tiers: results, verdict },
    null,
    2,
  );
  if (output) writeFileSync(output, `${json}\n`);
  console.log(json);
  if (check && !verdict.pass) {
    console.error(
      `Lookup latency growth exponent ${verdict.exponent.toFixed(3)} ` +
        `(limit ${verdict.growthLimit}); tiers with a tail: ${verdict.tiersWithTail.join(', ') || 'none'}`,
    );
    process.exit(1);
  }
}
