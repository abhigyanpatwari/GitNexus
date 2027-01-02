<!-- version: 1.23.0 -->
<!-- Last updated: 2027-01-02 -->

# GitNexus contributor instructions

Last reviewed 2027-01-02 · Shared by Codex and Claude Code

## Scope

- Work in the requested checkout. Confirm the worktree, branch, HEAD and existing changes before editing. Preserve unrelated work, including untracked files. Never reset or stash another contributor's changes. Require explicit authorization for destructive Git operations.
- Read relevant source, tests, docs and public configuration. Keep changes limited to the task. Update the owning lockfile when dependencies change. Leave `CHANGELOG.md` to the release process.
- Use Git, project Node/npm scripts, `uv run` in `eval/`, `python3 -B` for the cleanup helper and the documented development and CI tools. Respect the requested execution environment. Never read real `.env` files or credentials, expose secrets, or modify unrelated repositories.
- Follow [GUARDRAILS.md](GUARDRAILS.md) for safety, recovery and escalation. Get maintainer approval before editing symbols with HIGH/CRITICAL impact, changing CI, release or security-sensitive configuration, or risking data loss. A local review does not authorize posting, pushing or publishing.
- For reproducible model runs, record the explicit model ID and relevant settings. Avoid floating aliases. The CLI indexer does not require an LLM.

## Long tasks and resuming work

1. **Define the result.** For multi-step work, state the goal, out-of-scope changes, relevant guardrails and planned verification commands. Map each requested behavior to a test or observable check. Update the session task list or checkpoint when the user changes direction.
2. **Work in small steps.** Verify the current index and run upstream `impact` before each symbol edit. Follow the GitNexus rules below. Check the real caller and consumer paths. Keep each step independently testable.
3. **Checkpoint after each meaningful step and before handing off.** Keep checkpoints in the session task list, in chat or in a private file outside the checkout. Record the worktree, HEAD, uncommitted changes, remaining criteria, decisions, failed approaches, commands and results, retained paths or running jobs, and next action. Never commit scratch notes or `HANDOFF.md`.
4. **Resume from evidence.** Re-read the request and checkpoint. Compare `git status --short`, HEAD, staged and unstaged diffs, and untracked files with the recorded state. Check index freshness and build outputs. Recheck affected assumptions, impact and tests after drift, even if HEAD is unchanged. Verify landed steps before repeating work.
5. **Check the result.** Review the complete diff against [DoD.md](DoD.md), including later user corrections. Report each criterion with its evidence and any remaining risk. Distinguish passed, failed, skipped and unrun checks. A partial run, timeout or killed worker leaves the affected check unverified.

**Executing a verified plan.** Keep the plan read-only during `gitnexus-work`. If a change invalidates its scope, requirements, a key technical decision or the implementation approach, pause the affected steps and return to `gitnexus-plan` Deepen mode.

## Verify changes

- Start with the smallest test that exercises the changed runtime path. For a regression, show that it fails for the intended reason before the fix and passes afterwards when feasible. Never weaken assertions, skip failures or regenerate expected output just to turn a run green.
- Build `gitnexus-shared/dist` with a consumer's compiler before checking consumers. The pre-commit hook never builds shared and skips both typechecks on a shared-only diff. Rebuild stale `dist/` code before testing shipped entry points. Follow the [validation baseline](DoD.md#4-validation-baseline) for every touched area, then the [PR checklist](CONTRIBUTING.md#before-you-open-a-pr) before opening a PR.
- Run targeted checks during development and the required suites on the final changes. [TESTING.md](TESTING.md) covers test lanes, browser setup and compiler conformance. Investigate lock errors, flaky retries and memory failures. Preserve the original failure and report what changed on retry.
- The [pre-commit hook](.husky/pre-commit) runs `lint-staged` and typechecks staged CLI/web packages. Run tests separately. Review automatic fixes and repeat affected checks if the diff changes.
- Before every commit run `detect_changes` and account for all affected symbols and flows. If results are partial or truncated, diagnose the gap and recheck the intended changes in full. If coverage remains incomplete, stop before committing and report the gap.

## Architecture and reference docs

- `gitnexus/` owns the CLI, indexing, MCP server and HTTP bridge. `gitnexus-web/` is the React client. `gitnexus-shared/` defines shared contracts. Verify both consumers when a shared contract changes.
- [ARCHITECTURE.md](ARCHITECTURE.md) covers the scope-resolution pipeline. Keep ingestion, MCP, CLI, HTTP and web Graph-RAG code language-agnostic. Put syntax, filename conventions and semantics in the owning provider or format processor. Use `LanguageProvider` and `ScopeResolver` hooks. Register concrete resolvers in `SCOPE_RESOLVERS` and handle unavailable or incomplete evidence in shared callers.
- Before changing Objective-C parsing or resolution, read the [Objective-C guide](docs/languages/objective-c-provider.md). For R, read the [R guide](docs/languages/r-provider.md) and [ingestion gaps](docs/languages/r-ingestion-gaps.md).
- [CONTRIBUTING.md](CONTRIBUTING.md#development-setup) covers setup. See [the CLI reference](docs/cli-reference.md#environment-variables) for optional grammars and [RUNBOOK.md](RUNBOOK.md) for recovery.

## Index freshness

- The [gitnexus-work build and index verification procedure](.claude/skills/gitnexus-work/SKILL.md#build-currentindex-current-procedure) takes precedence over generic recovery commands and the generated refresh advice in `AGENTS.md` and `CLAUDE.md`. Run it before every `impact` query and again after the last edit before final graph verification. Use the verified local analyzer for this checkout. If verification fails, report the failing command and evidence. Stop graph-dependent work and leave the task incomplete.
- The generated rule about `behind` or `diverged` covers only commit comparisons. A `current` result cannot verify the working tree or analyzer. After any edit that could change symbols or relationships, refresh before the next graph query, even if HEAD is unchanged.
- Worktrees can share [index storage](docs/cli-reference.md#index-storage-and-multiple-repositories) with private graphs for local edits. `GITNEXUS_STORAGE_PATH` overrides `GITNEXUS_STORAGE_ROOT`. Verify the checkout and storage path before recovery. Preserve existing embeddings.

## Engineering planning & execution

Claude Code can invoke these skills by slash command. Codex and other clients should read the corresponding `SKILL.md` directly when asked to use one.

| Workflow | Entry point |
| --- | --- |
| Plan a change or deepen a plan | [gitnexus-plan](.claude/skills/gitnexus-plan/SKILL.md) |
| Resume and execute a verified plan | [gitnexus-work](.claude/skills/gitnexus-work/SKILL.md) |
| Review a PR, branch, range or local diff read-only | [gitnexus-review](.claude/skills/gitnexus-review/SKILL.md) |
| Plan, pause for approval, implement and review | [gitnexus-lfg](.claude/skills/gitnexus-lfg/SKILL.md) |

Edit this family in `.claude/skills/`, sync the shipped package, plugin and applicable Cursor mirrors, then run `npm test -- test/unit/shipped-skills-sync.test.ts` in `gitnexus/`. See [workflow benchmarks](eval/workflow_bench/README.md) for quality and cost comparisons.

## PR Swarm Review (cross-CLI)

Use the [canonical orchestration](pr-swarm-review/orchestration.md) for a requested PR swarm review. Run the review lanes sequentially in solo mode or in parallel when delegated. Keep reviews read-only and private. Edit review logic in the canonical files, leaving [client wrappers](pr-swarm-review/README.md) thin.

## Temporary files and cleanup

Inside the GitNexus dev container, use the [development-only cleanup skill](tools/gitnexus-test-cleanup/SKILL.md). Both Codex and Claude should read the instructions and run the helper from this checkout even if a personal `gitnexus-test-cleanup` skill is installed. For your own disposable test output, use `run --cleanup-on-success` unless asked to retain it. These rules apply even without the skill.

1. **Isolate each reproduction, test, build, or benchmark.** Create a private `TMPDIR` outside the checkout. Redirect fixed outputs before launch. For Playwright, set `PLAYWRIGHT_HTML_OUTPUT_DIR` and pass `--output`. For a throwaway GitNexus index, set `GITNEXUS_HOME` and `GITNEXUS_STORAGE_PATH`. Use separate subdirectories.
2. **Arrange cleanup before starting.** Record the run's owner, worktree, paths and processes. Use the skill's launcher or an exit handler that preserves the test status and handles interrupts. Wait for workers, watchers and queued steps. On success, remove only authorized disposable outputs created by this run, including ignored files.
3. **Keep failure evidence.** On failure, interruption or possible memory exhaustion, preserve logs, traces, screenshots, inputs and retry dependencies together. Protect requested results, worktrees, active indexes, agent state, shared caches and pre-existing files even under `/tmp`.
4. **Verify before finishing.** Report retained paths, sizes and reasons. For disk investigations, inventory first. Older leftovers need an explicit cleanup request and a reviewed plan. Recheck each path for changes and activity. Skip uncertain items. Never sweep by pattern or run a blanket `git clean`.

## Changelog

| Date | Version | Change |
| --- | --- | --- |
| 2027-01-02 | 1.23.0 | Share the workflow with Claude Code. Track acceptance checks and handoffs separately from verified plans. Clarify graph refresh rules. |
| 2026-12-31 | 1.22.0 | Isolate and clean up temporary files after each run. |

Earlier entries are in Git history. GitNexus generates the section below in both instruction files. Keep project rules outside it.

<!-- gitnexus:start -->

# GitNexus — Code Intelligence

This project is indexed by GitNexus as **GitNexus** (248612 symbols, 565510 relationships, 918 execution flows).

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? Bootstrap with `npx`, `bunx`, or `pnpm dlx` — e.g. `bunx gitnexus@latest analyze` (npm 11 npx crash; #1939).
> On query/context/impact/cypher object results, read staleness.status and branch/lastCommit. Re-analyze only for behind or diverged — current is clone HEAD, not main.

## Always Do

- **MUST run impact analysis before editing.** Use `impact({target: "symbolName", direction: "upstream"})` (MCP) or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .` (CLI fallback); report callers, processes, and risk. Never substitute grep for graph analysis. For unified PDG impact, add `mode: "pdg"` with optional `line: <N>` — it returns statement-level `affectedStatements` over CDG + REACHING_DEF and inter-procedural symbols in `interproceduralByDepth`/`byDepth`; no-layer/degraded PDG results are UNKNOWN-risk notes (`--pdg` layer). CLI equivalent: `node .gitnexus/run.cjs impact "symbolName" --direction upstream --mode pdg --line <N> --repo .`.
- **MUST analyze changes before commit.** Run `detect_changes({scope: "all"})` or `node .gitnexus/run.cjs detect-changes --scope all --repo .`. `partial: true` or `truncated: true` is not a clean check — a zero means unseen, not unaffected; re-run it. For regression review, fetch target branch "main" from its remote; compute its merge base with the reviewed HEAD and pass that SHA to `detect_changes({scope: "compare", base_ref: "<merge-base SHA>"})` or `node .gitnexus/run.cjs detect-changes --scope compare --base-ref "<merge-base SHA>" --repo .`.
- MUST warn on HIGH/CRITICAL `risk` pre-edit; never use `riskSharedAxes` to waive a HIGH/CRITICAL `risk` warning. Compare File/symbol: MCP File omits axes; Graph-RAG expands File.
- **MUST treat `risk: UNKNOWN` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). `impact` pairs `UNKNOWN` with a `riskNote` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- **MUST use `query({search_query: "concept"})` for concepts/flows, `context({name: "symbolName"})` for a named symbol, or `impact` for blast radius, on read-only callers, dependencies, imports, or execution flow.** Graph first; text search only for empty/`UNKNOWN`/literals.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).
- For control/data dependence, `pdg_query({mode: "controls", target: "fileOrSymbol"})` answers "under what condition does X run?" (CDG, incl. guard clauses) and `pdg_query({mode: "flows", target, variable})` traces "where does variable Y flow?" (REACHING_DEF). `--pdg` layer.

## Never Do

- NEVER edit a function, class, or method before MCP/CLI impact analysis.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read `UNKNOWN` as an all-clear — it means the walk could not answer, which is the one verdict that requires confirming by other means.
- NEVER rename symbols with find-and-replace — use `rename` with `dry_run: true` first, review the graph-backed semantic spans and coverage, then apply with `dry_run: false` and that preview's `plan_token`.
- NEVER commit before MCP/CLI graph change analysis.

## Resources

| Resource                                  | Use for                                  |
| ----------------------------------------- | ---------------------------------------- |
| `gitnexus://repo/GitNexus/context`        | Codebase overview, check index freshness |
| `gitnexus://repo/GitNexus/clusters`       | All functional areas                     |
| `gitnexus://repo/GitNexus/processes`      | All execution flows                      |
| `gitnexus://repo/GitNexus/process/{name}` | Step-by-step execution trace             |

## CLI

| Task                                         | Read this skill file                               |
| -------------------------------------------- | -------------------------------------------------- |
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus-exploring/SKILL.md`       |
| Blast radius / "What breaks if I change X?"  | `.claude/skills/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?"             | `.claude/skills/gitnexus-debugging/SKILL.md`       |
| Rename / extract / split / refactor          | `.claude/skills/gitnexus-refactoring/SKILL.md`     |
| Tools, resources, schema reference           | `.claude/skills/gitnexus-guide/SKILL.md`           |
| Index, status, clean, wiki CLI commands      | `.claude/skills/gitnexus-cli/SKILL.md`             |

<!-- gitnexus:end -->
