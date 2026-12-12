# Finalize-phase benchmark (#946)

Measures the scope-resolution finalize phase against parse time, the latency
of `Registry.lookup` as a file grows, and the bounded SCC fixpoint on
adversarial import cycles. Parent: #909 (RFC §3.3).

The legacy DAG that #946 originally named as the baseline was removed in #942,
so every comparison here is against a **pinned `main` commit**: run the same
scripts on that commit, save the JSON with `--output`, and pass it to the
candidate run with `--baseline`.

A comparison only reports deltas between runs of the same workload. Each row
records its language, methods per entity, file count and a hash of the
generated input files. If any of those differ, or the baseline has no row
for a candidate size, the run fails before printing any delta. Each run
also records `revisions`: a content hash of the harness (`pipeline.mts`,
`analysis.mjs`, the corpus generator) and the analyzer's git `HEAD`, with
`analyzerDirty` set when `src/` or `gitnexus-shared/src/` has uncommitted
changes. A harness that differs from the baseline's is reported as
`harnessChanged` and printed as a warning. It is not a failure, because the
pinned-main workflow copies this harness onto an older analyzer.

Run from `gitnexus/` after `npm run build`:

```sh
# Real ingestion, small / medium / large (~100 / ~1,000 / ~10,000 files)
node --import tsx bench/finalize-phase/pipeline.mts --check --output /tmp/finalize-pipeline.json

# Registry.lookup latency, 100 to 100,000 declarations in one file
node --import tsx bench/finalize-phase/lookup.mts --check --output /tmp/finalize-lookup.json

# Adversarial import cycles through the shared finalize pass
node --expose-gc --import tsx bench/finalize-phase/cycles.mts --check --output /tmp/finalize-cycles.json

# Compare a candidate against a pinned-main run of the same workload
node --import tsx bench/finalize-phase/pipeline.mts --baseline /tmp/finalize-pipeline-main.json
```

Smaller diagnostic runs: `--sizes 100,1000`, `--repetitions 1`, `--defs 100,1000`,
`--calls 50000`, `--shapes dense`, `--language python`.

## What each script measures

### `pipeline.mts`: finalize inside real ingestion

Each sample runs in a fresh process. It parses a generated workload with the
real worker parser (one worker) and runs the production scope-resolution pass
with `PROF_SCOPE_RESOLUTION=1`. The analyzer's own sub-phase timings
(`extract`, `finalize`, `propagate`, `resolve`, `emit`) are read from the PROF
line it logs; nothing in the analyzer is patched or re-timed. The workload is
the TypeScript corpus of `bench/scope-resolution/corpus.mts` (one class per
file, 20 methods, a cross-file import chain), so sizes match that benchmark.

| Metric | Source |
| --- | --- |
| Total ingestion time | worker parse + scope resolution (`total` in the PROF line) |
| Finalize phase time | `finalize` in the PROF line: from the end of extraction through `finalizeScopeModel` and index construction |
| Memory peak | process peak RSS (`resourceUsage().maxRSS`), including the parse worker |
| Edge emission rate | relationships added by scope resolution / `emit` time |

The JSON reports the median of three samples per size. `--check` requires one
PROF line per sample, an identical graph fingerprint across samples, and the
#946 acceptance criterion: finalize under 20% of parse time on the medium
(1,000-entity) workload. It refuses to start if `--sizes` leaves out 1,000, so a
skipped criterion can never read as a pass.

Parse time includes starting the parse worker and loading its grammars. On a
100-file workload that fixed cost dominates, which is why acceptance is checked
on the medium workload.

### `lookup.mts`: `Registry.lookup` latency

One module per tier with N declarations (half classes, half functions) and a
class > function > block scope chain. Every lookup starts in the innermost
block, so it walks the whole lexical chain. Calls rotate through five cases: a
class hit and a function hit by simple name, a bare miss, and two dotted names
that only the global qualified-name fallback can answer (step 6 of
`lookupCore`, which runs for dotted names only): a hit such as `big.C0` and a
miss such as `big.Missing0`. Each tier runs in a fresh process. Its 5,120
queries are built before timing, and every answer is checked in an untimed pass
(hits must find the declaration, misses must return nothing), so the timed
loops only call `lookup`.

Each tier takes two independent samples:

| Sample | How | Used for |
| --- | --- | --- |
| Throughput | mean cost per call over each of 500 batches of 1,000 calls | growth across tiers |
| Per call | 200,000 calls (`--calls`), each timed on its own, minus the measured clock-read overhead (about 100 ns) | tail latency |

A batch mean hides how single calls are spread: a batch of fast calls with a
few 20× slower ones has the same mean as every other batch. So batch numbers
are reported as throughput only, and the tail check reads the per-call
distribution.

`--check` fits throughput `p50 ~ N^k` across the tiers. It fails if `k > 0.25`
(log N between 100 and 100,000 fits about 0.13; a linear scan is 1.0) or if
any tier's per-call p99 exceeds 10× its per-call p50.

### `cycles.mts`: the SCC fixpoint cap

Calls the shared `finalize` directly on workloads where every file is in one
SCC. The fixpoint's cap is the number of import edges inside the SCC, so its
worst case is O(edges²).

| Shape | Construction | Expected |
| --- | --- | --- |
| `ring` | each file imports an existing and a missing name from the next file | half linked, half unresolved |
| `dense` | each file imports missing names from its next 8 files | every edge unresolved; the largest cap and the most drafts per pass |
| `reexport-ring` | a chain of re-exports around the cycle, settled through multi-hop closures | every edge linked |

`--check` requires termination, one SCC holding every file, linked + unresolved
= total edges, the expected outcome for every edge, and identical output across
repetitions. The JSON also reports `timeGrowthExponent`, the `k` in
`time ~ edges^k`.

Timings in all three scripts are measurements, not CI thresholds, apart from the
two #946 acceptance criteria above. Compare the same workload on the same
machine.

## Results

Measured 2026-12-06 on `main` at `90f7a2e11` (this benchmark adds no analyzer
changes, so these runs are the pinned-main baseline). Host: Intel Core
i5-5350U (2 cores, 4 threads), 8 GiB RAM, macOS, Node v24.11.0. A slow laptop:
compare ratios and shapes, not absolute times, with other machines.

### Acceptance

| #946 criterion | Result | Verdict |
| --- | --- | --- |
| Finalize < 20% of parse time on the medium benchmark | 1.72% (385 ms of 22,363 ms) | pass |
| Per-call lookup latency bounded, no unexpected tail | throughput growth `k = 0.021`; worst per-call p99/p50 = 2.40 | pass |
| SCC fixpoint bounded by its cap in the worst case | every shape terminates, all edges accounted for; time grows as `edges^0.73` to `edges^1.02` | pass |

### Pipeline (TypeScript corpus, median of 3 fresh processes)

| Size | Parse | Extract | Finalize | Propagate | Resolve | Emit | Ingestion total | Finalize / parse | Peak RSS | Edges emitted | Edges/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 files | 5,684 ms | 23 ms | 58 ms | 65 ms | 76 ms | 136 ms | 6,035 ms | 1.02% | 435 MiB | 2,297 | 16,890 |
| 1,000 files | 22,363 ms | 219 ms | 385 ms | 274 ms | 306 ms | 843 ms | 25,029 ms | 1.72% | 822 MiB | 22,997 | 27,280 |
| 10,000 files | 164,117 ms | 1,266 ms | 5,626 ms | 2,476 ms | 3,300 ms | 14,006 ms | 192,355 ms | 3.43% | 2,236 MiB | 229,997 | 16,421 |

Graphs were identical across the three samples of each size (100: 2,299 nodes /
4,496 edges; 1,000: 22,999 / 44,996; 10,000: 229,999 / 449,996).

Observation for follow-up: from 1,000 to 10,000 files, finalize grows as
`N^1.16` and emit as `N^1.22`, while parse grows as `N^0.87`, so finalize's share
of parse rises from 1.7% to 3.4%. It stays far inside the 20% limit, but the
growth is mildly superlinear. These runs do not separate algorithmic cost from
GC pressure (2.2 GiB peak RSS on an 8 GiB host); a heap profile of the large
workload (`GITNEXUS_DEBUG_HEAP=1`, `sr-finalize-*` markers) would be the next
step.

### `Registry.lookup` (per tier: 500 batches of 1,000 calls, then 200,000 single calls)

| Declarations in file | Throughput p50 | Throughput p99 | Per-call p50 | Per-call p99 | Per-call p99 / p50 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 3,239 ns | 7,150 ns | 2,950 ns | 6,867 ns | 2.33 |
| 1,000 | 3,450 ns | 6,451 ns | 2,935 ns | 7,043 ns | 2.40 |
| 10,000 | 3,568 ns | 8,013 ns | 3,141 ns | 6,881 ns | 2.19 |
| 100,000 | 3,758 ns | 7,676 ns | 3,362 ns | 7,449 ns | 2.22 |

A 1,000× larger file costs 16% more per lookup: `k = 0.021`, below the 0.13 a
log-N curve would fit over this range. The bindings, definition and
qualified-name indexes are hash maps, so the remaining growth is consistent
with cache effects rather than a scan. Single calls show no outsized tail at
any size: p99 stays within 2.4× of p50.

This run was measured on `f3a44b51` plus the per-call sampling change; it
adds no analyzer changes. The host was busy during the run (load average
about 7 on 2 cores), so these are upper bounds. Run-to-run variation is
large on this host. Earlier batch-only runs of the same lookup code gave `k`
between 0.014 and 0.044, and one run under heavier load failed the old
batch tail check at 1,000 declarations. Run `lookup.mts --check` on an
otherwise idle machine.

### Adversarial cycles (median of 5 runs)

| Shape | Files | Intra-SCC edges | Finalize | ns / edge | Linked | Unresolved |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `ring` | 100 | 200 | 4.1 ms | 20,478 | 100 | 100 |
| `ring` | 1,000 | 2,000 | 23.7 ms | 11,865 | 1,000 | 1,000 |
| `ring` | 10,000 | 20,000 | 256.2 ms | 12,810 | 10,000 | 10,000 |
| `dense` | 100 | 800 | 15.1 ms | 18,851 | 0 | 800 |
| `dense` | 1,000 | 8,000 | 44.2 ms | 5,525 | 0 | 8,000 |
| `dense` | 10,000 | 80,000 | 440.2 ms | 5,502 | 0 | 80,000 |
| `reexport-ring` | 100 | 100 | 3.2 ms | 31,956 | 100 | 0 |
| `reexport-ring` | 1,000 | 1,000 | 31.0 ms | 31,021 | 1,000 | 0 |
| `reexport-ring` | 10,000 | 10,000 | 350.7 ms | 35,068 | 10,000 | 0 |

The `dense` 10,000-file SCC gives the fixpoint a cap of 80,000 iterations, and
no edge can ever link; it still finishes in 440 ms. Time per edge stays flat as
the cycle grows (growth exponents: `ring` 0.90, `dense` 0.73, `reexport-ring`
1.02), so the work is linear in edges, not the O(edges²) the cap permits. This
matches the code: a draft's outcome depends only on static inputs (target
`localDefs` and the re-export closures, built once), so a later pass can never
link what an earlier pass could not. A cycle where some edge links takes two
passes (one that links, one that sees no progress); `dense`, where nothing
links, stops after one. No input can make the fixpoint run long enough to reach
its cap, so `dense` measures the largest cap and draft count, not repeated
passes.

### Limits

- The workloads are generated: one class per file in a linear import chain, not
  a real repository. They exercise the analyzer at known sizes; they do not
  predict the cost of any particular codebase.
- Fixpoint iterations are not counted directly. `finalize` does not expose them,
  and this benchmark adds no analyzer instrumentation; the bound is shown by
  termination, edge accounting and linear time instead.
- Per-call latencies include what one clock read cannot separate from the
  call: scheduler preemption and GC pauses that land inside a call. The
  measured clock overhead is subtracted, but `hrtime` reads still cost about
  100 ns each, so a per-call figure carries about that much uncertainty.
