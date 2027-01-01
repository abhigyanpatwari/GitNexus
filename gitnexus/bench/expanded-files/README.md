# Compact query benchmark

Run `gitnexus query "open session" --compact -l 5` to see one pointer per
file. The limit of 1–20 applies after ranking. The ordinary query and group
outputs stay in JSON.

## Replay the comparison

For each entry in [cases.json](cases.json), copy the listed source subtree
from the pinned commit into an empty directory. Keep the path relative to
the repository root, for example `express/lib` and `flask/src/flask`.
Use the same fresh `GITNEXUS_HOME` throughout. From a built `gitnexus/`, run

```sh
node dist/cli/index.js analyze /path/to/express --skip-git --index-only --name bench-express
node dist/cli/index.js analyze /path/to/flask --skip-git --index-only --name bench-flask
node bench/expanded-files/run.mjs /path/to/express /path/to/flask > results.jsonl
```

The 16 queries and one manually labelled reference file per query come
from #4804. Rank zero means the reference is absent from the displayed
files. The sample covers the Express and Flask subtrees only. The 83 calls
in #4759 used a different corpus.

- **Stock** records the first five distinct files in the JSON response.
- **Display** formats that same response in its original order. Its time
  includes the stock command and the extra formatting.
- **Acquisition** appends the extra candidates in retrieval order. It runs
  the backend directly in a fresh process and uses the compact formatter.
- **Ranked** runs the compact CLI at the default limit and again at one.
  The runner checks that the single result matches the full first pointer.

The runner measures UTF-8 stdout including diagnostics, excluding the final
newline. Only paths under the frozen source directories count as hits.
Each CLI timing includes startup and excludes indexing. Fixed run order,
warm caches and local load affect timing.
