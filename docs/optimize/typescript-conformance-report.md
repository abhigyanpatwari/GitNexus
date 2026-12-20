# TypeScript conformance timing

Local runtime for the full TypeScript conformance suite fell from **38m 39s to 28m 04s** with V8 coverage enabled. The observed saving was 10m 35s (27.4%). This comparison has one run per revision. Use the repeated measurements below to assess variability. CI setup, coverage merging and upload are outside these measurements.

## Why workers started slowly

Each new TypeScript worker compiled 156 definition patterns and 78 scope patterns for callable initializers under wrappers such as parentheses, `as` and `satisfies`. In a separate trace, 13 isolated workers spent 21.757 seconds compiling Tree-sitter queries on the original revision and 9.788 seconds with this change.

The [TypeScript provider](../../gitnexus/src/core/ingestion/languages/typescript/query.ts) opts into smaller queries only when a clean, unchanged syntax tree rules out those patterns. Possible matches, parse errors and edited trees use the existing full query. Once a worker compiles that query, it reuses it for the grammar. TypeScript and TSX have separate caches.

There is a cost when wrapped declarations first appear late in a batch. A worker may compile both variants. In the full run, wrapped default imports and wrapped initializers took 0.71 and 0.70 seconds longer respectively. A separate mixed TS and TSX sequence took 1.22 seconds longer. These are individual observations.

## Paired measurements

The final comparison used clean builds of `169157a9e` and `dd995adee` on Linux arm64 with Node 22.23.3 and 12 available cores. Each row has three runs per side. The final runs alternated which revision ran first. The table reports medians and the difference between medians.

| Comparison | Original | Optimized | Saved | Reduction |
| --- | ---: | ---: | ---: | ---: |
| Experiment, selected cases | 63.69 s | 50.12 s | 13.57 s | 21.3% |
| Experiment, separate cases | 65.13 s | 48.67 s | 16.46 s | 25.3% |
| Final, selected cases | 61.15 s | 50.28 s | 10.87 s | 17.8% |
| Final, separate cases | 67.02 s | 50.67 s | 16.35 s | 24.4% |

The forecast for the selected workload was 9–13 seconds. The initial experiment saved 13.57 seconds, slightly above that range. Fresh confirmation saved 10.87 seconds. The initial and final figures measure the same change. The optimized revision was more than 5% faster in every final pair, and both measured median gains exceeded the 1.845-second spread across three identical runs of the original build. No absolute time target was set. No previously passing case failed.

| Fresh elapsed seconds in run order | Original | Optimized |
| --- | --- | --- |
| Selected cases | 60.79, 61.15, 61.18 | 50.84, 50.28, 48.40 |
| Separate cases | 69.64, 66.97, 67.02 | 50.35, 50.67, 51.20 |

Each workload compared eight projects with the compiler and ran six named resolution tests in real workers. The selected cases covered wrapped functions, signatures and a path-alias rebuild. The separate cases covered wrapped default imports, field signatures and an ignored configuration base. Both required matching relation counts, complete test results and worker coverage. Samples ran serially with other CPU use limited to an average of 0.6 cores. The original measurements on a busy host were set aside before implementation.

## Full-suite checks

| Local elapsed time | Original | Optimized |
| --- | ---: | ---: |
| 52 controls | 72.4 s | 58.9 s |
| Compiler projects and command overhead | 396.8 s | 225.9 s |
| 971 resolution tests | 1,849.9 s | 1,399.5 s |
| Total | 2,319.1 s | 1,684.3 s |

Compiler projects and overhead account for the time remaining after subtracting the two test runner durations from total wall time. Both revisions ran the same named tests in order with zero skips. All 156 projects matched 2,964 relation counts. The same three diagnostics-only cases ran. Both revisions produced 1,437 V8 coverage files.

Reproduce the full run from `gitnexus/` on each revision with identical dependencies and a fresh coverage directory.

```bash
npm run build
export GITNEXUS_BENCH=1 GITNEXUS_WORKER_READY_TIMEOUT_MS=60000
export GOMAXPROCS=2 GITNEXUS_SHARED_STORE=off
coverage_dir=$(mktemp -d)
time NODE_V8_COVERAGE="$coverage_dir" npm run test:conformance:typescript
```

- The full query strings were byte-identical. Across 509 fixture files and 1,467 product files the smaller queries preserved 2,047,060 ordered captures on eligible trees. A separate native worker comparison matched all 129 parses.
- JavaScript conformance passed 2 controls, 4 projects and 510 resolution tests. The package suite passed 42,309 tests. All 137 skips matched the prior package run. Production and test type checks passed.
- GitNexus mapped all seven implementation and test files. Repository-wide process tracing reached its limits. Direct caller inspection and tests supplemented the graph.

## Remaining work and run record

The optimized trace included one transition to the full query costing 1.632 seconds. Even removing that entire cost falls below 5% of the new sample time. Further splitting wrapper patterns overlaps this change. The run stopped when no remaining proposal could plausibly meet the 5% threshold within scope.

One algorithm experiment was retained after 3h 22m of active work including validation. Total time through final measurement was 6h 56m. Counts for reverted, unselected, inconclusive, censored, deferred, failed and timed-out experiments were all zero. Automated timing used no paid evaluation service. Total cost is unknown because pricing was unavailable. The local run log is `.context/compound-engineering/ce-optimize/typescript-conformance/experiment-log.yaml`.
