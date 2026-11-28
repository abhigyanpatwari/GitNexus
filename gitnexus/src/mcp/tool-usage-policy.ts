/**
 * Always Do / Never Do tool-usage policy.
 *
 * The MCP initialize `instructions` field and the AGENTS.md / CLAUDE.md block
 * both render this text. Per-index clauses stay parameters: one server covers
 * every repository, while `gitnexus analyze` knows the index it just built.
 */

/** Project-relative runner path the file block uses when analyze omits one. */
export const DEFAULT_POLICY_RUNNER_PATH = '.gitnexus/run.cjs';

/** CLI prefix matching {@link DEFAULT_POLICY_RUNNER_PATH}. */
export const DEFAULT_POLICY_RUNNER = `node ${DEFAULT_POLICY_RUNNER_PATH}`;

/**
 * Strip backticks from a branch name before it is embedded in a Markdown
 * inline-code span (#1996 tri-review P1). validateBranchName already rejects
 * backticks for CLI/config/auto-detect inputs; this is the last-line defense at
 * the generation sink so the embedding is provably safe regardless of caller.
 */
export function markdownSafeBranch(branch: string): string {
  return branch.replace(/`/g, '');
}

/** Regression-review sentence inside the detect_changes bullet (#243, #3509). */
export function regressionReviewGuidance(
  defaultBranch: string | undefined,
  runner?: string,
  repoArgument = '',
): string {
  const fetchTarget =
    defaultBranch === undefined
      ? "determine the selected repository's target branch and fetch it"
      : `fetch target branch ${JSON.stringify(markdownSafeBranch(defaultBranch))}`;
  const cliFallback = runner
    ? ` or \`${runner} detect-changes --scope compare --base-ref "<merge-base SHA>" --repo .\``
    : '';
  return `For regression review, ${fetchTarget} from its remote; compute its merge base with the reviewed HEAD and pass that SHA to \`detect_changes({scope: "compare", base_ref: "<merge-base SHA>"${repoArgument}})\`${cliFallback}.`;
}

export interface ToolUsagePolicyOptions {
  /** CLI prefix recorded for a specific checkout, when available. */
  runner?: string;
  /** Show the explicit checkout selector in server-wide examples. */
  showRepoSelector?: boolean;
  defaultBranch?: string;
  /** Render preview-only rename guidance for a read-only MCP server. */
  readOnly?: boolean;
  /** Index was built with `--pdg`. Gates the PDG bullets. */
  hasPdg?: boolean;
  /** Index includes opt-in Spring Actuator runtime evidence. */
  hasSpringActuator?: boolean;
}

/**
 * Always Do / Never Do markdown. Callers that pass the same options as
 * `generateGitNexusContent` get the exact section that function embeds.
 */
export function renderToolUsagePolicy(opts: ToolUsagePolicyOptions): string {
  const { runner, defaultBranch, readOnly, hasPdg = false, hasSpringActuator = false } = opts;
  const repoArgument = opts.showRepoSelector ? ', repo: "<checkout path>"' : '';
  const cliAlternative = (args: string) => (runner ? ` or \`${runner} ${args} --repo .\`` : '');
  const renameGuidance = readOnly
    ? 'use `rename` with `dry_run: true` to review semantic spans and coverage. Rename is preview-only in read-only mode.'
    : 'use `rename` with `dry_run: true`, review semantic spans and coverage, then apply with `dry_run: false` and its `plan_token`.';
  return `## Always Do

- **MUST run impact before code/config/test edits.** Use \`impact({target: "symbolName", direction: "upstream"${repoArgument}})\`${cliAlternative('impact "symbolName" --direction upstream')}; report callers/processes/risk. Never substitute grep for graph analysis. Docs-only exempt.${
    hasPdg
      ? ` For unified PDG impact, add \`mode: "pdg"\` with optional \`line: <N>\` — it returns statement-level \`affectedStatements\` over CDG + REACHING_DEF and inter-procedural symbols in \`interproceduralByDepth\`/\`byDepth\`; no-layer/degraded PDG results are UNKNOWN-risk notes (\`--pdg\` layer).${runner ? ` CLI equivalent: \`${runner} impact "symbolName" --direction upstream --mode pdg --line <N> --repo .\`.` : ''}`
      : ''
  }
- **MUST analyze changes before commit.** Run \`detect_changes({scope: "all"${repoArgument}})\`${cliAlternative('detect-changes --scope all')}. \`partial: true\` or \`truncated: true\` is not a clean check — a zero means unseen, not unaffected; re-run it. ${regressionReviewGuidance(defaultBranch, runner, repoArgument)}
- MUST warn on HIGH/CRITICAL \`risk\` pre-edit; never use \`riskSharedAxes\` to waive a HIGH/CRITICAL \`risk\` warning. Compare File/symbol: MCP File omits axes; Graph-RAG expands File.
- **MUST treat \`risk: UNKNOWN\` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). \`impact\` pairs \`UNKNOWN\` with a \`riskNote\` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- **MUST use \`query({search_query: "concept"${repoArgument}})\` for concepts/flows, \`context({name: "symbolName"${repoArgument}})\` for a named symbol, or \`impact\` for blast radius, on read-only callers, dependencies, imports, or execution flow.** Graph first; text search only for empty/\`UNKNOWN\`/literals.${
    hasSpringActuator
      ? '\n- Spring Actuator runtime evidence is enabled. A Route is authoritative only when `runtimeConfirmed === true`; `runtimeSource` is provenance and may also describe conflicts. Snapshot values are never persisted.'
      : ''
  }
- For security review, \`explain({target: "fileOrSymbol"${repoArgument}})\` lists taint findings (source→sink flows; needs \`analyze --pdg\`).${
    hasPdg
      ? `\n- For control/data dependence, \`pdg_query({mode: "controls", target: "fileOrSymbol"${repoArgument}})\` answers "under what condition does X run?" (CDG, incl. guard clauses) and \`pdg_query({mode: "flows", target, variable${repoArgument}})\` traces "where does variable Y flow?" (REACHING_DEF). \`--pdg\` layer.`
      : ''
  }

## Never Do

- NEVER edit code/config/tests without MCP/CLI impact.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read \`UNKNOWN\` as an all-clear — it means the walk could not answer, which is the one verdict that requires confirming by other means.
- NEVER rename symbols with find-and-replace — ${renameGuidance}
- NEVER commit before MCP/CLI graph change analysis.`;
}

const SERVER_INSTRUCTIONS_PREAMBLE =
  'Call `list_repos`. Apply the following policy only when the current checkout appears in the result. Replace `<checkout path>` with its listed path. Use these MCP examples through this connection.';

/**
 * `instructions` for the MCP initialize result.
 *
 * The server supplies MCP examples for the selected checkout. The file block
 * passes its checkout-specific CLI runner and index options to
 * {@link renderToolUsagePolicy}.
 */
export function mcpServerInstructions(readOnly = false): string {
  return `${SERVER_INSTRUCTIONS_PREAMBLE}\n\n${renderToolUsagePolicy({
    showRepoSelector: true,
    readOnly,
  })}`;
}
