---
name: gitnexus-review
description: 'Review code changes with GitNexus from a GitHub PR URL or number, a branch/ref or commit range, or local staged, unstaged, and untracked changes. Use when the user asks for a code review, merge-risk assessment, regression hunt, missing-test analysis, or a verdict on whether a PR, branch, commit range, or local diff is safe.'
---

# GitNexus review

Review the requested change surface without editing source, committing, pushing,
posting, or resolving threads. A later explicit request may authorize those
actions. Use GitNexus for structural evidence and source inspection for proof;
neither substitutes for the other.

## Resolve the target

Accept these forms:

| Input                                                  | Review surface                                                              |
| ------------------------------------------------------ | --------------------------------------------------------------------------- |
| PR URL, `owner/repo#42`, `#42`, or bare number         | GitHub PR                                                                   |
| `base...head`                                          | Merge-base range                                                            |
| `base..head`                                           | Exact two-dot range                                                         |
| Branch, tag, or commit                                 | Ref against the repository default branch                                   |
| `local`, `staged`, `unstaged`, or working-tree wording | Local changes                                                               |
| No target                                              | Current branch's open PR; otherwise local changes; otherwise current branch |

An explicit target always wins. Interpret a bare number as a PR only in a
GitHub repository with working `gh` authentication; otherwise ask for a ref or
URL. If implicit mode finds both branch commits and local changes, review them
as two labeled surfaces rather than silently dropping or blending either one.

Record the resolved target kind, repository root, default branch, base SHA,
head SHA, merge-base when applicable, and included local states. Resolve the
default branch from remote metadata (`refs/remotes/<remote>/HEAD` or GitHub
repository metadata); use `main` or `master` only as an explicit fallback and
say when doing so.

### PR

Use `gh pr view`/`gh api` to pin the PR number, repository, title, URL, base
ref, base SHA, head ref, and head SHA. Fetch those exact commits without
switching the user's branch. Compute `git merge-base <base> <head>` and use
that SHA as the review base: GitHub PR diffs are merge-base diffs, while
`detect_changes(scope: "compare")` is a two-dot comparison.

Use the local `git diff <merge-base> <head>` as the complete diff source of
truth; use GitHub metadata for PR facts and review state. For fork PRs, fetch
the pull ref or the contributor remote instead of assuming the head branch
exists on `origin`.

### Branch, ref, or range

Resolve every ref to a commit before reviewing. For a branch or `A...B`, use
the merge-base as the comparison base. For an explicit `A..B`, honor `A` as
the exact base. Do not compare a feature branch directly with a moving default
branch tip when merge-base semantics were intended.

### Local changes

Inspect `git status --short`, the staged diff, the unstaged diff, and every
untracked file. Use `detect_changes` with `staged`, `unstaged`, or `all` as
requested. Untracked files are not guaranteed to appear in Git diff or graph
mapping, so read them directly and list them in the review provenance.

## Align the checkout and index

The graph and diff must describe the same head. Reuse an existing worktree only
when it is at the exact target SHA. Otherwise create a temporary detached
worktree for the PR/ref head, review there, and remove only that temporary
worktree afterward. Never switch or reset the user's current worktree.

Check GitNexus status in the target worktree. If stale, run
`node .gitnexus/run.cjs analyze --index-only` before trusting graph results
(temporary worktrees never carry the gitignored `run.cjs` — fall back to the
installed `gitnexus` CLI, then `npx gitnexus`), and include `--pdg` in that
same refresh when the diff plausibly touches trust or data-flow boundaries,
so the taint pass below doesn't pay a second full analyze. Taint and
dependence evidence needs that PDG layer: when the workflow's taint pass
finds it missing, rebuild with `analyze --pdg --index-only` and record the
rebuild in provenance. For local changes, refresh the index so new or
modified source is represented.
If an exact target checkout/index cannot be established, state the limitation
and do not claim a complete graph-backed review.

## Review workflow

1. Read the full diff and changed-file list. Separate generated files,
   dependency churn, tests, and behavior changes.
2. Run `detect_changes` against the exact surface:
   - PR/branch/`...`: `scope: "compare"`, `base_ref: <merge-base SHA>`.
   - Explicit `A..B`: `scope: "compare"`, `base_ref: <A SHA>` from a worktree
     at `B`.
   - Local: `scope: "staged"`, `"unstaged"`, or `"all"`.
     Pass `worktree` when the MCP server is attached elsewhere.
3. Run upstream `impact` with `includeTests: true` for each behaviorally changed
   symbol. Prioritize public contracts, shared types, control flow, persistence,
   security boundaries, and error handling; skip mechanical/generated changes.
4. Inspect every direct (`d=1`) dependent that is outside the diff. A dependent
   outside the diff is a lead, not automatically a bug—verify the changed
   contract and caller behavior in source.
5. Use `context` on key or ambiguous symbols and inspect affected execution
   flows. Read the surrounding implementation and tests at cited locations.
6. **Taint and dependence pass.** For changed code on trust or data-flow
   boundaries — external input, persistence, process execution, network,
   auth — run `explain` on the changed files or symbols and judge its
   source→sink taint findings against the diff: a flow the change
   introduces, or a sanitizer/guard the change removes, is a finding; a
   pre-existing flow is context, not a defect of this change. When the
   change claims to guard or sanitize something, verify with `pdg_query`:
   what controls the changed statement, and where its values flow. This
   needs a `--pdg` index; if one cannot be built, state that the taint pass
   was skipped rather than implying coverage.
7. Check whether tests exercise the changed behavior, boundary conditions, and
   affected flows. Run focused read-only validation when practical. When the
   diff refreshes a committed baseline, fingerprint, or golden, re-run the
   exact CI check command against the head instead of trusting the committed
   value — a stale artifact is invisible in the diff and fails only in CI.
8. Reconcile graph evidence with the raw diff. New files, dynamic dispatch,
   configuration, reflection, and untracked content may require direct review
   even when graph results are empty. Version and invalidation constants are
   review surface: when the diff changes what gets emitted or persisted,
   verify every schema/version constant gating caches, incremental
   writebacks, and fingerprint baselines was bumped or regenerated — in
   GitNexus itself, for example: graph DDL needs no manual bump, because
   `SCHEMA_FINGERPRINT` (`gitnexus/src/core/lbug/schema.ts`) is derived
   from `NODE_SCHEMA_QUERIES` + `REL_SCHEMA_QUERIES` and moves on its own;
   the check there is whether the diff changed any string in those arrays,
   and, if it added a new DDL array, whether that array was folded into the
   fingerprint. Parser compatibility is also automatic: review the base/PDG
   ownership boundaries in `gitnexus/src/core/parse-cache-identity.ts`, the
   import/asset coverage audit, and real cold → warm replay tests. New parser
   dependencies outside those boundaries need explicit coverage; contributors
   do not allocate a semantic counter. Both benchmark fingerprint sets still
   need deliberate review before re-baselining: automatic invalidation does
   not establish semantic correctness. Other semantic changes that leave DDL
   untouched rely on the analyzer runner-identity receipt in index metadata.

## Expert lenses

After step 2, group changed files and symbols by functional area using the
diff and the index's cluster listing. `context` identifies each symbol's
cluster. Use the [specialist briefs](references/specialists.md) from this
trusted skill to assign the affected contracts. For example, a provider
change needs a language expert. A change to the shared lookup contract
also needs a resolution expert to check another provider.

Run the numbered workflow once. Dispatch specialists after step 6 with
the exact scope, affected callers, existing graph and taint evidence and
a neutral question. Share results of `impact` and `context` to avoid
repeating queries. Ground each check in the repository's architecture,
rules and domain tests.

When the runner permits it, exercise a changed pure function such as a
parser, extractor or formatter on the suspected failing input and a
nearby control. Use the project's toolchain, cite the observed output
and remove any scratch probe. Prefer observed behaviour to predictions.
If execution is unavailable, trace the input in source. Record the
checks actually performed and any uncovered contracts in review coverage.

Four cross-cutting lenses run regardless of domain:

- **Architectural fit** — the change lands where the architecture says the
  concern lives, reuses existing seams, and adds no parallel structure.
- **Language conformance** — the repo's own type/lint/test contract as
  configured (tsconfig strictness, lint rules, test conventions); in a
  strict TypeScript repo, for example: strictness intact, no `any`/`as any`
  escapes, module boundaries typed. Judge by the repo's contract, never a
  universal style bar.
- **Definition of Done** — changed behavior has tests, docs the change makes
  stale are updated, and sync/drift guards (shipped copies, manifests,
  changelogs) still hold.
- **Simplicity** — YAGNI and clear-code check: flag speculative abstraction,
  unused knobs, and overengineering; the smallest diff that meets the
  Definition of Done is the standard.

Scale effort to the surface: a single-domain change of a few files gets one
combined pass covering its domain lens plus the four cross-cutting checks;
a multi-domain change gets one lens per touched area — run as parallel
subagents where the harness supports them, each scoped to its own files
plus the shared graph evidence, and as sequential passes otherwise. Never
spawn a lens for a domain the diff does not touch. Merge lenses that ground
in the same material — two lenses reading the same files pay twice for one
read's coverage, so give one reviewer both charges. Where the harness
offers model or effort tiers, run mechanical lenses (rename sweeps,
doc-consistency checks) on a cheaper tier and reserve the strongest engine
for adversarial judgment. Every lens reports
through the Finding standard below; merge and dedup before the verdict,
dropping anything without a concrete failing scenario.

### Swarm lanes

Six dispatchable lane definitions ship with this skill in `ci-personas/` —
read-only reviewers restricted to file reads plus the safe graph tools. Five are finder lanes: `ci-correctness-lens`, `ci-security-lens`,
`ci-blast-radius-lens`, `ci-coverage-lens`, and `ci-adversarial-lens`
(which assumes the change is broken and constructs reachable failure
scenarios the pattern checks miss). They carry the verification
dimensions of the numbered workflow across every touched domain; domain
grouping and the four cross-cutting checks above remain the
orchestrator's charge. The sixth, `ci-critic-lens`, is a gate, not a
finder — it audits the finished draft.

When the harness supports subagents and these lanes are registered as
agents (the CI review workflow installs them from its trusted control
checkout; a local harness may register them by copying `ci-personas/*.md`
into `~/.claude/agents/` or the project's `.claude/agents/`), run the
expert-lens pass as follows. First establish your own graph evidence —
make at least one substantive context call on a changed symbol yourself,
before dispatching any lane, since lane calls never satisfy the evidence
this skill or its runner requires. Then dispatch all five finder lanes in
parallel in a single message. Give each lane the diff, the changed-file
manifest, the exact base and head identifiers, the checkout paths, and the
slice of changed files matching its charge.

In CI, honour the runner's lane selection, permissions and output formats.
Give the selected finders the matching briefs, such as language semantics
for correctness, caller compatibility for blast radius and test oracles
for coverage. A bare `NO FINDINGS` tells you only that the lane reported
no defects. Before claiming a specific check ran, verify the evidence
yourself or record the gap. Cover unassigned questions within the same
permissions.

Treat every lane report as an unverified claim: re-anchor each finding to
the diff, the source, or your own graph queries before it enters the
review; dedup across lanes; drop anything without a concrete failing
scenario. Lane tool calls never substitute for evidence this skill or its
runner requires from the orchestrating conversation itself.

After composing the complete draft review, dispatch `ci-critic-lens` with
the full draft body plus the same context. On `DEFECTS`, repair the draft
and re-dispatch the critic once; if defects remain after the second pass,
fix what you accept, note the unresolved critic objections in the
coverage section, and proceed — the critic hardens the review; it never
blocks it. This fail-open is deliberate: the critic is bounded to two
passes so it cannot deadlock or wedge the run, and the review is still
gated by the runner's own evidence and schema checks. (This is distinct
from the separate `gitnexus-pr-swarm-review` skill, whose interactive
roster treats its critic as a hard gate that must clear before emission;
this CI lane must always emit a review or a clean failure.) If subagent
dispatch is unavailable or any lane fails, run that lane's charge inline —
the lanes structure the work; they never gate it.

## Finding standard

Report a finding only when the reviewed change introduces a concrete defect,
regression, security issue, compatibility break, material coverage gap, or a
maintainability cost with a concrete carrying scenario (a dead knob, a
duplicated contract, a drift-prone copy).
Each finding must include:

- severity and a precise `path:line` anchor;
- the failing scenario or contract;
- GitNexus evidence (dependent symbol/process) when applicable;
- why existing code or tests do not mitigate it;
- a concise remediation or missing test.

Do not report style preferences, pre-existing issues, raw risk counts, or
speculation as defects. Do not infer safety from zero graph hits. Calibrate
overall risk from consequence, reachability, reversibility, and test evidence,
not from the number of changed symbols alone.

## Output

Lead with findings in severity order. If there are none, say so explicitly.
Then provide:

```markdown
## Review: <target>

### Findings

- [HIGH|MEDIUM|LOW] `path:line` — <problem, evidence, impact, remediation>

### Change and blast-radius summary

- Target/base/head/merge-base and local states reviewed
- Changed symbols and affected execution flows

### Coverage and residual risk

- Tests present, tests missing, graph/diff limitations

### Verdict

APPROVE | REQUEST CHANGES | NEEDS DISCUSSION
```

For a branch or local review, use `READY`, `NOT READY`, or `NEEDS DISCUSSION`
instead of a PR approval action. Include the exact target SHAs so a later run
can tell whether the evidence is stale.
