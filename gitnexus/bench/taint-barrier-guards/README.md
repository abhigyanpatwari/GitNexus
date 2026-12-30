# Taint barrier-guard bench (#3913)

Build-free scaling + cleanliness gate for validating-predicate barrier guards.

```bash
node --import tsx bench/taint-barrier-guards/measure.mjs
node --import tsx bench/taint-barrier-guards/measure.mjs --check
```

The timed section is **`computeTaintFlows` only** (site safety, matching, and
reaching-defs are prepared before the timer).

- **guarded** exits the loop after the first validated key. That case and
  both early-return writers must stay at **0 findings**.
- **reentrant** keeps the original loop over all keys. A call can affect a
  later iteration, so the conservative mutation check in #4424 keeps one
  finding per loop. Both early-return writers must still stay clean.
- **unguarded** keeps findings at all three sinks per unit.
- Rejecting `__proto__` alone cannot establish safety for command injection.
- `--check` compares fingerprints + analyzed counts to `baseline.json` and
  enforces `scaling ≤ scaling_budget` (default 2.5) for all three arms.
