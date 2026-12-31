# Review existing leftovers

Inside the intended GitNexus checkout, run `python3 -B "$skill/scripts/cleanup.py" plan`. On the Mac use [the bridge](mac.md) throughout. With no paths the helper lists registered worktrees, immediate entries under `.worktrees`, GitNexus temp roots and matching npm executables. Narrow subsequent plans to exact absolute directories. No wildcards. Pass a child and its parent in separate plans to avoid overlap.

Check the target owner, namespace, checkout and `git worktree list --porcelain -z` results. Keep all registered trees, including ones under `/tmp`. Matching commits say nothing about staged, unstaged or untracked edits. Never descend through linked dependencies. A copy with such a link or Git metadata stays put.

Run the helper as the project user. It checks Linux process working directories, descriptors, maps, queued paths and locks. In Docker only, if root-owned processes hide these paths, it can use existing passwordless permission for two fixed read-only `sudo -n -k` queries against their numeric `/proc` entries. It never elevates the helper or file operations. Set `GITNEXUS_CLEANUP_NO_SUDO=1` to disable this fallback. Missing visibility means keep. Never change permissions to get a clean report.

Routine container scratch requires no Docker socket or Mac session. Local `/proc` cannot see other containers' workers. Inventory separately mounted checkout and npm data, then keep it unless [Docker confirms exclusive use](mac.md). Only verified disposable leaves qualify. Preserve the volumes, mount points, unrelated caches and nested mounts.

**Verify the job before using `--finished-run`.** This option is your attestation of ownership and completion. Require a GitNexus runner record or equivalent provenance for that exact private job, terminal success, and an empty scheduler with no watchers, pending handoffs, queued locks or retries. Check the external runner as well as local processes. No evidence means keep. Never supply a shared evidence root as a job. Treat `source.ready`, `deps.ready` and `backend.ready` with their matching sources and dependencies as one retry unit. Earlier green steps cannot override a failed browser step.

```sh
umask 077
review=$(mktemp -d) || exit 1
python3 -B "$skill/scripts/cleanup.py" plan --finished-run "$job" "$cache" > "$review/plan.json"
```

Run the planner as a standalone command. A waiting `sh -c` with the job path in its command text can look like a queued step. Use a private script file for the planner if needed. Recheck from a fresh invocation and never ignore an ancestor process.

Keep the plan as a regular file with no other links in your own private directory. Read the private JSON. Check each action, path, UID, newest nested change, allocated bytes and activity. Use `counted_bytes` to avoid double counting. When a budget or mount limits inspection, values marked `lower_bound` are partial. Unknown sizes are not zero. Check one narrower directory at a time. A hidden process, inaccessible queue or unresolved identity blocks disposal.

- Legacy jobs can be specific GitNexus temp runs or jobs under `.worktrees/deliver-evidence` and `.worktrees/cpp-<number>-evidence`. Only per-run `tsx-cache-<uid>`, `gitnexus-analyzer-identity-<uid>`, `node-compile-cache` and `only-installed-cache/_cacache` qualify for direct deletion. Require at least one quiet hour for leftovers, including nested changes.
- Inspect each `~/.npm/_npx/<16 hex digits>` separately. Only a dedicated GitNexus install idle for at least seven days qualifies. Keep unrelated tools, shared npm content, Bun and uv caches. Age alone never authorizes removal.
- Use `--archive` only for approved inactive test copies. Follow [Mac offloading](mac.md). Do not force a skipped path through an alternative command.

If the current cleanup request covers **every** proposed mutation, use the full `id` from that reviewed file. For a narrower scope make a fresh plan. Never compute approval from a file you have not reviewed.

```sh
python3 -B "$skill/scripts/cleanup.py" apply "$review/plan.json" --approve "$reviewed_id"
```

Review skipped or partial results. Report `removed_bytes` separately from each disk's `net_free_gain`. Count verified aliases once. Equal capacities alone cannot prove that the overlay and workspace use the same backing disk. Show `possible_aliases` readings separately and never add them together. `new_or_changed` covers reviewed paths and new sibling outputs since the plan. For ongoing batches take a fresh read-only snapshot and compare. List the largest retained paths, their blockers and the next safe check. Leave new work untouched. Keep the brief result, then discard only your own temporary review file and empty review directory when no longer needed.
