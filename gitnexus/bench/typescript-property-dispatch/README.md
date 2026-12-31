# TypeScript property dispatch fan-out

Build the package and run the current behavior benchmark:

```sh
npm run build
node bench/typescript-property-dispatch/measure.mjs --check
```

From the same harness, `--root /path/to/built/gitnexus` selects another build.
Leave `GITNEXUS_MAX_PROPERTY_DISPATCH_FANOUT` unset for both. The runner checks
every caller and target identity, the fixture hash, and the exact counts of
registration edges. Each fixture has equal numbers of typed and dynamic
calls to `execute`. Typed calls must reach only `Worker.execute`. Dynamic
calls exercise the fan-out cap. A `controls.onReady()` call checks that
dispatch can still reach the function stored in a property.

| Calls per receiver kind | Registrations for `execute` | Exact Worker edges | Dynamic edges to plugins |
| ---: | ---: | ---: | ---: |
| 64 | 8 | 64 | 512 |
| 256 | 8 | 256 | 2,048 |
| 64 | 32 | 64 | 2,048 |
| 256 | 32 | 256 | 8,192 |
| 256 | 33 | 256 | 0 |

At or below the registration cap the speculative edge count is dynamic call sites
times distinct registrations. Above the cap the entire key is skipped. The timings are three cold worker-ingestion samples per
shape after warmup. They include parsing and resolution, with graph publication
and derived phases outside the timer. Peak RSS is for the process across
all shapes. The check gates deterministic workload and edge identities.

This is the current behavior measured for [#3924](https://github.com/abhigyanpatwari/GitNexus/issues/3924).
