/**
 * Always Do / Never Do tool-usage policy.
 *
 * The MCP initialize `instructions` field and the AGENTS.md / CLAUDE.md block
 * both render this text. Per-index clauses stay parameters: one server covers
 * every repository, while `gitnexus analyze` knows the index it just built.
 */

/** Quoted MCP selector used in generated examples and retained instruction blocks. */
export const MCP_REPO_SELECTOR = '"<repo>"';

function cliAlternative(runner: string | undefined, args: string): string {
  return runner ? ` or \`${runner} ${args} --repo .\`` : '';
}

/**
 * Strip backticks before quoting a branch name in regression-review prose.
 * Direct callers can supply a name that has not passed validateBranchName.
 */
export function markdownSafeBranch(branch: string): string {
  return branch.replaceAll('`', '');
}

/** Regression-review sentence inside the detect_changes bullet (#243, #3509). */
export function regressionReviewGuidance(
  defaultBranch: string | undefined,
  runner?: string,
  mcpRepo?: string,
): string {
  const fetchTarget =
    defaultBranch === undefined
      ? "determine the selected repository's target branch and fetch it"
      : `fetch target branch ${JSON.stringify(markdownSafeBranch(defaultBranch))}`;
  const repoArgument = mcpRepo === undefined ? '' : `, repo: ${mcpRepo}`;
  const cliFallback = cliAlternative(
    runner,
    'detect-changes --scope compare --base-ref "<merge-base SHA>"',
  );
  return `For regression review, ${fetchTarget} from its remote; compute its merge base with the reviewed HEAD and pass that SHA to \`detect_changes({scope: "compare", base_ref: "<merge-base SHA>"${repoArgument}})\`${cliFallback}.`;
}

export interface ToolUsagePolicyOptions {
  /** CLI prefix recorded for a specific checkout, when available. */
  runner?: string;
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
  const mcpRepo = MCP_REPO_SELECTOR;
  const pdgCli = runner
    ? ` CLI equivalent: \`${runner} impact "symbolName" --direction upstream --mode pdg --line <N> --repo .\`.`
    : '';
  const pdgImpact = hasPdg
    ? ' For unified PDG impact, add `mode: "pdg"` with optional `line: <N>` — it returns statement-level `affectedStatements` over CDG + REACHING_DEF and inter-procedural symbols in `interproceduralByDepth`/`byDepth`; no-layer/degraded PDG results are UNKNOWN-risk notes (`--pdg` layer).' +
      pdgCli
    : '';
  const springEvidence = hasSpringActuator
    ? '\n- Spring Actuator runtime evidence is enabled. A Route is authoritative only when `runtimeConfirmed === true`; `runtimeSource` is provenance and may also describe conflicts. Snapshot values are never persisted.'
    : '';
  const pdgQuery = hasPdg
    ? `\n- For control/data dependence, \`pdg_query({mode: "controls", target: "fileOrSymbol", repo: ${mcpRepo}})\` answers "under what condition does X run?" (CDG, incl. guard clauses) and \`pdg_query({mode: "flows", target, variable, repo: ${mcpRepo}})\` traces "where does variable Y flow?" (REACHING_DEF). \`--pdg\` layer.`
    : '';
  const renameGuidance = readOnly
    ? 'use `rename` with `dry_run: true` to review semantic spans and coverage. Rename is preview-only in read-only mode.'
    : 'use `rename` with `dry_run: true`, review semantic spans and coverage, then apply with `dry_run: false` and its `plan_token`.';
  return `## Always Do

- **MUST run impact before code/config/test edits.** Use \`impact({target: "symbolName", direction: "upstream", repo: ${mcpRepo}})\`${cliAlternative(runner, 'impact "symbolName" --direction upstream')}; report callers/processes/risk. Never substitute grep for graph analysis. Docs-only exempt.${pdgImpact}
- **MUST analyze changes before commit.** Run \`detect_changes({scope: "all", repo: ${mcpRepo}})\`${cliAlternative(runner, 'detect-changes --scope all')}. \`partial: true\` or \`truncated: true\` means incomplete; rerun even if zero. ${regressionReviewGuidance(defaultBranch, runner, mcpRepo)}
- MUST warn on HIGH/CRITICAL \`risk\` pre-edit; never use \`riskSharedAxes\` to waive a HIGH/CRITICAL \`risk\` warning. MCP File omits axes; Graph-RAG expands File.
- **MUST treat \`risk: UNKNOWN\` as unresolved, not as low.** The index may miss plain-object property access, dynamic dispatch, or cross-language calls. Read \`impact\`'s \`riskNote\` and confirm with text search before edits/deletes; zero alone is inconclusive.
- **MUST use \`query({search_query: "concept", repo: ${mcpRepo}})\` for concepts/flows, \`context({name: "symbolName", repo: ${mcpRepo}})\` for a named symbol, or \`impact\` for blast radius, on read-only callers, dependencies, imports, or execution flow.** Graph first; text search only for empty/\`UNKNOWN\`/literals.${springEvidence}
- \`explain({target: "fileOrSymbol", repo: ${mcpRepo}})\` shows taint (source→sink; needs \`analyze --pdg\`).${pdgQuery}

## Never Do

- NEVER edit code/config/tests without MCP/CLI impact.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read \`UNKNOWN\` as an all-clear: verify it by other means.
- NEVER rename symbols with find-and-replace — ${renameGuidance}
- NEVER commit before MCP/CLI graph change analysis.`;
}

const SERVER_INSTRUCTIONS_PREAMBLE = [
  'Call `list_repos` on this server. Apply this policy only to the matching indexed repository.',
  'On a shared filesystem, match the checkout path. For a remote server or container, match the Git remote (`remoteUrl`) and use `branch` or `lastCommit` to distinguish checkouts.',
  'If the match is unclear, ask which listed repository to use.',
  'In the MCP calls below, replace `<repo>` with the selected entry’s server path or unique name. Git diff scopes read changes in that server checkout.',
].join(' ');

/**
 * `instructions` for the MCP initialize result.
 *
 * The server supplies MCP examples for the selected checkout. The file block
 * passes its checkout-specific CLI runner and index options to
 * {@link renderToolUsagePolicy}.
 */
export function mcpServerInstructions(readOnly = false): string {
  return `${SERVER_INSTRUCTIONS_PREAMBLE}\n\n${renderToolUsagePolicy({ readOnly })}`;
}
