---
name: gitnexus-test-cleanup
description: "Isolate GitNexus tests and reproductions, clean up after testing, investigate Docker or Colima disk growth, and review or remove leftover C++ and PR test copies. Use for GitNexus requests like ‘what filled Docker again?’ Exclude unrelated projects and general Docker maintenance."
---

# GitNexus test cleanup

This skill is for developing GitNexus. Work inside the dev container as the checkout owner. Use Python 3.10+ and Git. Set `skill` to `tools/gitnexus-test-cleanup` in a trusted checkout using its absolute path. Both agents link here. Confirm the checkout, host, namespace and owner. Stop on ambiguity. Keep plans and logs private. Never print process arguments, secrets, environment values or conversations.

**Launching a test** — Follow [the run protocol](references/runs.md). Use `python3 -B "$skill/scripts/cleanup.py" run --cleanup-on-success -- COMMAND` for authorized private scratch. Omit the cleanup flag when retaining outputs. Wait for children, watchers and queues. Preserve the exit code and receipt. Keep failed, interrupted and possible OOM runs with logs, traces, screenshots, inputs and retry dependencies.

**Existing leftovers** — [Inventory first](references/leftovers.md). Diagnosis is read-only. Check worktrees, ownership, active and queued jobs, ready markers and incomplete inspection. An explicit cleanup request can authorize eligible items in scope. Review exact paths and reasons before applying. A prior plan never authorizes new output. Leave ambiguous items alone unless removal is necessary, then ask about those items only.

Keep Git metadata, registered worktrees, user files, skill drafts, agent state, active dependencies, shared caches and volumes. Never follow dependency links, sweep by age or prefix, prune Docker, run `git clean` or purge dependencies. For approved offloading or use from the Mac, see [private Mac archives](references/mac.md). Without a verified destination, keep the originals.

Report allocated bytes removed, net free-space change per disk, new writes and large retained paths with reasons and next safe checks. Separate memory pressure from disk use. Never pursue a free-space target, restart services or change VM settings.
