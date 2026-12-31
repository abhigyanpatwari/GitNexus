# Launch a GitNexus test

Use `cleanup.py` from the intended package inside the verified container checkout. Put `--` before a trusted program on `PATH` or an executable in the checkout. The launcher passes arguments directly. For disposable scratch covered by the GitNexus project instructions, use the following form.

```sh
python3 -B "$skill/scripts/cleanup.py" run --cleanup-on-success -- npm test -- test/unit/ai-context.test.ts
```

Omit `--cleanup-on-success` when permission is missing, a deliverable would be lost, the queue cannot be observed or another runner may retry. Use a fresh run for each attempt. A missing process check [blocks deletion](leftovers.md).

- Runs live in `~/.gitnexus-test-runs/gitnexus-test-*` under the container account's home. The parent must be private (mode 0700), outside every worktree and owned by that user. Each run has `run.json`, `queue/` and `outputs/`. The receipt tracks the worktree, owner, run ID, paths, observed PIDs, timestamps, memory counters and result. Standard output and errors go to `outputs/test.log`. Review only the minimum diagnostic lines privately.
- `TMPDIR`, Node's compile cache and Playwright HTML output are redirected. Have the test write other throwaway data under `GITNEXUS_TEST_OUTPUT`, including `inputs/`, `traces/` and `screenshots/`. A private temp directory alone does not redirect build, coverage or browser results. For Playwright, run `run --playwright -- npm run test:e2e --` from the web package. This appends `--output`. For a disposable, single-repository index and embedding runtime use `--isolated-index`. Keep shared indexes and requested results outside scratch.
- Wait for the supervising command to finish. Register externally queued work **before scheduling** with a unique empty file in `GITNEXUS_TEST_QUEUE`. The scheduler removes only its own token after every dependent step finishes. Keep the token on uncertainty or an outstanding retry. A daemon that detaches immediately needs this protocol. The helper observes descendants and waits up to `--wait` seconds (default 60) after the leader exits. A timeout retains the run. Never stop other jobs to enable cleanup.
- Return the original status, including when cleanup is skipped. The launcher forwards interrupts to the run's process group while waiting for workers. A signal maps to `128 + signal` even if a handler exits successfully. The receipt also records the leader's own status. Report the receipt, any retained path, size and reason. Keep the entire failed or interrupted run. A cgroup OOM counter increase during the run warrants investigation. It does not identify the killed process. Neither 130 nor 137 alone diagnoses OOM. Only attribute it with matching kernel or supervisor evidence.
- For an older successful run review its exact `outputs` directory using [the inventory procedure](leftovers.md). The completion fingerprint must still match. Never delete the receipt to make a failed run appear eligible.
