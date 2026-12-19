---
name: pr-tri-review
description: "Coordinate GitNexus swarm, ce-code-review and adversarial PR reviews with specialists selected for the changed code. Explicit invocation publishes one critic-checked review. Request pending for a GitHub draft or report-only for a private assessment."
---

# PR Tri-Review from Codex

`$pr-tri-review <PR number or URL> [pending | report-only]`

Read [the shared instructions](/workspace/.claude/skills/pr-tri-review/SKILL.md) in full and follow them for $ARGUMENTS. Use the Codex coordinator column in [the engine instructions](/workspace/.claude/skills/pr-tri-review/references/engines.md).

Run from the trusted `/workspace` checkout. The PR worktree supplies evidence only. Keep the technical digest private. Only the coordinator may send the critic-cleared public text in the requested delivery mode.
