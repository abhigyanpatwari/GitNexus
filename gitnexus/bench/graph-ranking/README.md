# Shared bases and entry imports (#4761)

This experiment keeps both ranking rules outside the product. Run from a
built `gitnexus/` using a fresh GITNEXUS_HOME. For each pinned commit in
[cases.json](cases.json), copy just the named directory into an empty
snapshot, keeping the directory name. Do not install or execute that code.
Keep the indexed content unchanged for the file-read measurement.

```sh
node dist/cli/index.js analyze /path/to/scrapy --skip-git --index-only --name bench-scrapy
node dist/cli/index.js analyze /path/to/axios --skip-git --index-only --name bench-axios
node --import tsx bench/graph-ranking/run.ts > results.jsonl
npm test -- test/unit/graph-ranking.test.ts
```

## Protocol

We fixed eight navigation queries and one manually labelled reference path
per repository before running the experiment. A hit means the reference
appears in the first one or five distinct paths. Rank zero means absent
from the first five. The labels approximate likely edit locations and
cannot identify every valid fix. They are independent of the original
issue's development calls.

Each replay shares one stock query and a 50-file lexical window across
all four modes. Direct takes process symbols, definitions, then lexical
paths in order. There is no dependency on the proposed #4759 scorer.

- Base requires the same indexed base ID and at least two distinct
  derived files in that window. A unique qualifying base can enter at
  position two. Repeated symbols from one file count once.
- Imports requires three or more query terms and exactly one declared
  entry in the window. We declare `lib/axios.js` for Axios and no root
  for Scrapy. This tests ranking given an entry, leaving automatic entry
  discovery out of scope. Only direct resolved file links with a filename
  term matching the query beyond the root's own terms qualify. The first
  three positions survive. Up to two targets enter in lexical order.
- Both applies base first. Neither rule evicts a direct hit with its full
  filename stem in the query. Each rule issues at most one parameterized
  read against the pinned database. A 101st edge signals overflow.
  Exceptions and overflow restore the direct list.

## Windows sample

Node 26.15.1 on x64, keyword indexes without embeddings. Latency includes
shared retrieval and each mode's graph/ranking work, excluding setup,
process startup and file reads. p95 is the largest of eight calls. Fixed
mode order can favor later modes through caching. Reads count actual
sequential file opens until the reference or end of the five-file list,
a proxy for downstream work. Changes are paired gains/losses vs Direct.

| Repo | Mode | First | Δ1 | Five | Δ5 | ms median / p95 | Reads |
| --- | --- | ---: | --- | ---: | --- | ---: | ---: |
| Scrapy | Direct | 2 | 0/0 | 5 | 0/0 | 774 / 1356 | 31 |
| Scrapy | Base | 2 | 0/0 | 6 | 1/0 | 798 / 1388 | 28 |
| Scrapy | Imports | 2 | 0/0 | 5 | 0/0 | 774 / 1354 | 31 |
| Scrapy | Both | 2 | 0/0 | 6 | 1/0 | 799 / 1376 | 28 |
| Axios | Direct | 1 | 0/0 | 4 | 0/0 | 535 / 1105 | 33 |
| Axios | Base | 1 | 0/0 | 4 | 0/0 | 558 / 1128 | 33 |
| Axios | Imports | 1 | 0/0 | 6 | 2/0 | 558 / 1130 | 32 |
| Axios | Both | 1 | 0/0 | 6 | 2/0 | 582 / 1151 | 32 |

The base rule moved Scrapy's Spider into second place for “spider parse
callback”. Derived targets for “CrawlSpider follow links” and
“XMLFeedSpider parse_node” stayed fifth and fourth. “sitemap spider
filter” missed the derived implementation in every mode. The import gains
were AxiosHeaders at four and AxiosError at five. First place is preserved
by design. The small sample and concentration of gains in one repository
per rule do not justify enabling either by default.
