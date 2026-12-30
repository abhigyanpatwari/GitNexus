export type StandardSkillDistribution = 'project' | 'npm' | 'claudePlugin' | 'cursor';

export interface StandardSkillCatalogEntry {
  readonly name: `gitnexus-${string}`;
  readonly agentTableTask: string;
  readonly fallbackDescription: string;
  readonly distributions: Readonly<Record<StandardSkillDistribution, boolean>>;
}

const allDistributions = { project: true, npm: true, claudePlugin: true, cursor: true } as const;
const withoutCursor = { ...allDistributions, cursor: false } as const;

/**
 * Canonical metadata for the standard skills installed by `gitnexus analyze`.
 *
 * Keep distribution intent here so generated agent guidance and drift guards
 * cannot disagree about which copies should exist. The ordering intentionally
 * matches the generated AGENTS.md / CLAUDE.md task table.
 */
export const STANDARD_SKILL_CATALOG = [
  {
    name: 'gitnexus-exploring',
    agentTableTask: 'Understand architecture / "How does X work?"',
    fallbackDescription:
      'Use when the user asks how code works, wants to understand architecture, trace execution flows, or explore unfamiliar parts of the codebase. Examples: "How does X work?", "What calls this function?", "Show me the auth flow"',
    distributions: allDistributions,
  },
  {
    name: 'gitnexus-impact-analysis',
    agentTableTask: 'Blast radius / "What breaks if I change X?"',
    fallbackDescription:
      'Use when the user wants to know what will break if they change something, or needs safety analysis before editing code. Examples: "Is it safe to change X?", "What depends on this?", "What will break?"',
    distributions: allDistributions,
  },
  {
    name: 'gitnexus-debugging',
    agentTableTask: 'Trace bugs / "Why is X failing?"',
    fallbackDescription:
      'Use when the user is debugging a bug, tracing an error, or asking why something fails. Examples: "Why is X failing?", "Where does this error come from?", "Trace this bug"',
    distributions: allDistributions,
  },
  {
    name: 'gitnexus-refactoring',
    agentTableTask: 'Rename / extract / split / refactor',
    fallbackDescription:
      'Use when the user wants to rename, extract, split, move, or restructure code safely. Examples: "Rename this function", "Extract this into a module", "Refactor this class", "Move this to a separate file"',
    distributions: allDistributions,
  },
  {
    name: 'gitnexus-guide',
    agentTableTask: 'Tools, resources, schema reference',
    fallbackDescription:
      'Use when the user asks about GitNexus itself — available tools, how to query the knowledge graph, MCP resources, graph schema, or workflow reference. Examples: "What GitNexus tools are available?", "How do I use GitNexus?"',
    distributions: withoutCursor,
  },
  {
    name: 'gitnexus-cli',
    agentTableTask: 'Index, status, clean, wiki CLI commands',
    fallbackDescription:
      'Use when the user needs to run GitNexus CLI commands like analyze/index a repo, check status, clean the index, generate a wiki, or list indexed repos. Examples: "Index this repo", "Reanalyze the codebase", "Generate a wiki"',
    distributions: withoutCursor,
  },
] as const satisfies readonly StandardSkillCatalogEntry[];

export type StandardSkillName = (typeof STANDARD_SKILL_CATALOG)[number]['name'];
