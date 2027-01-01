# Opt-in file expansion (#4759)

Run `gitnexus query "open session" --expand-files [-l 5]` to get JSON file
pointers with repository-relative paths and one-based symbol lines where
available. The file limit is 1–20. Select one checkout with `--repo` or cwd
and optionally `--branch`. Groups and `--content` are unsupported.
A partial query or unavailable supplemental search returns the original
distinct paths in order, a warning, and a nonzero exit status.

## Replaying the comparison

Use the repository and commit in each entry of [cases.json](cases.json).
Copy just the listed source subtree into an empty directory per fixture,
retaining its relative path (e.g. `express/lib`). From a built `gitnexus/`,
use a fresh GITNEXUS_HOME for both indexing and replay.

```sh
node dist/cli/index.js analyze /path/to/express --skip-git --index-only --name bench-express
node dist/cli/index.js analyze /path/to/flask --skip-git --index-only --name bench-flask
node bench/expanded-files/run.mjs > results.jsonl
```

Queries and one manually labelled reference per case were frozen before
implementing the ranking. Rank zero denotes a miss in five distinct paths.
These are navigation examples on held-out source snapshots, not upstream
patch labels or a reproduction of the 83 development calls.

## Local sample

Windows x64, Node 26.15.1, keyword indexes without embeddings. Each row
covers eight queries. Latency includes startup and excludes indexing.
p95 is the slowest of eight observations. Bytes are median UTF-8 payload
size excluding the final newline. Columns Δ1 and Δ5 count gains/losses
versus stock on paired queries.

| Repo | Mode | First | Δ1 | Five | Δ5 | ms median / p95 | Bytes |
| --- | --- | ---: | --- | ---: | --- | ---: | ---: |
| Express | Stock | 7 | 0/0 | 8 | 0/0 | 2040 / 2195 | 1527.5 |
| Express | Display | 7 | 0/0 | 8 | 0/0 | 2040 / 2195 | 70.5 |
| Express | Acquisition | 7 | 0/0 | 8 | 0/0 | 1892.5 / 2067 | 772.5 |
| Express | Ranked | 6 | 0/1 | 8 | 0/0 | 2286 / 2480 | 770.5 |
| Express | Ranked -l 1 | 6 | 0/1 | — | — | 2276.5 / 2462 | 675 |
| Flask | Stock | 2 | 0/0 | 6 | 0/0 | 2285.5 / 2397 | 7878 |
| Flask | Display | 2 | 0/0 | 6 | 0/0 | 2285.5 / 2397 | 189.5 |
| Flask | Acquisition | 2 | 0/0 | 6 | 0/0 | 2154 / 2261 | 994 |
| Flask | Ranked | 8 | 6/0 | 8 | 2/0 | 2428.5 / 2608 | 993 |
| Flask | Ranked -l 1 | 8 | 6/0 | — | — | 2400.5 / 2768 | 688.5 |

Display simulates a path/line/name list over the stock response, excluding
diagnostics, and adds formatting time to stock. Acquisition uses a fresh
backend worker without the CLI wrapper, appending lexical, symbol and
exact candidates in first-seen order. Its timing is indicative only.
Ranked uses the real CLI and reciprocal file votes with graph symbol
matches. It excludes the experimental relationship rules from #4761.

On Express, “trust proxy client address” moved the reference request file
to second behind application settings. This small, single-pass comparison
does not establish that extra retrieval alone improves ranking. Fixed run
order, warmed caches, concurrent local tasks and the source-only snapshots
limit generalization.
