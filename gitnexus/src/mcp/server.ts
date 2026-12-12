/**
 * MCP Server (Multi-Repo)
 *
 * Model Context Protocol server that runs on stdio.
 * External AI tools (Cursor, Claude) spawn this process and
 * communicate via stdin/stdout using the MCP protocol.
 *
 * Supports multiple indexed repositories via the global registry.
 *
 * Tools: list_repos, query, cypher, context, read_file, grep, impact, detect_changes, rename (preview by default; dry_run:false applies)
 * Resources: repos, repo/{name}/context, repo/{name}/clusters, ...
 *
 * initialize returns tool-usage instructions from tool-usage-policy.ts.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { packageVersion } from '../core/package-version.js';
import { CompatibleStdioServerTransport } from './compatible-stdio-transport.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  type ServerNotification,
} from '@modelcontextprotocol/sdk/types.js';
import {
  findToolDefinition,
  GITNEXUS_TOOLS,
  REFRESH_INDEX_TOOL,
  REPO_SCOPED_TOOLS,
} from './tools.js';
import { installGlobalStdoutSentinel } from './stdio-context.js';
import {
  createFaultScope,
  faultOf,
  markFault,
  type FaultClass,
  type FaultScope,
} from '../core/fault-class.js';
import type { LocalBackend, McpToolCallContext } from './local/local-backend.js';
import { getResourceDefinitions, getResourceTemplates, readResource } from './resources.js';
import { mcpServerInstructions } from './tool-usage-policy.js';
import {
  assertMcpReadOnlyResource,
  assertMcpReadOnlyToolCall,
  filterMcpReadOnlyResourceContent,
  MCP_READ_ONLY_TOOLS,
  readOnlyResourceTemplateAllowed,
  resolveMcpReadOnlyMode,
  toolForReadOnlyMcp,
} from './read-only-policy.js';
import { assertMcpRefreshToolCall, MCP_REFRESH_TOOL } from './refresh-policy.js';
import {
  createMcpRepositoryPolicy,
  McpRepositoryPolicy,
  mcpRepositoryPolicyConfigured,
} from './repository-policy.js';
import {
  applyMcpMaxTokens,
  McpBudgetExceededError,
  resolveMcpMaxTokens,
  withoutMcpBudgetArg,
} from './output-budget.js';
import { shapeImpactForAgent, withImpactAgentDefaults } from './impact-agent-output.js';
import { fitListsToTokenBudget } from './response-list-budget.js';
import { assertKnownMcpToolArguments, schemaSourceToolName } from './tool-arguments.js';
import {
  applyMcpResponseFilter,
  resolveMcpResponseFilter,
  withoutMcpResponseFilterArgs,
} from './response-filter.js';

/**
 * `_meta` key with the fault class of a failed `tools/call`: `client` when the
 * caller can fix the call, `server` for engine, storage and server faults. It
 * is set on `isError` results and on results that report `{ error }`, and is
 * `server` on any other result when part of the work failed on the server side
 * (a repository, group member or trace segment); otherwise it is absent, so a
 * proxy or gateway in front of the server can tell them apart without parsing
 * the text. Timeouts and fallbacks report nothing, so a missing key does not
 * prove the answer complete.
 */
export const MCP_FAULT_META_KEY = 'io.github.abhigyanpatwari.gitnexus/fault';

/** A tool result that reports a failure as `{ error }` instead of throwing. */
function hasToolError(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    'error' in value &&
    (value as { error?: unknown }).error !== undefined
  );
}

/**
 * Mark a budget the result cannot meet: the caller's only when the call set
 * `maxTokens`; the GITNEXUS_MCP_DEFAULT_MAX_TOKENS default is the operator's.
 */
function markBudgetFault(error: unknown, args: Record<string, unknown> | undefined): void {
  if (error instanceof McpBudgetExceededError) {
    markFault(error, args?.maxTokens !== undefined ? 'client' : 'server');
  }
}

/**
 * The `_meta` of a returned result: a returned error is the caller's unless
 * the tool reported a server fault. A result without one carries `server` when
 * the tool reported a server fault while it ran, since part of the work
 * failed, and no `_meta` otherwise; a client report alone does not flag it.
 */
function returnedFaultMeta(
  result: unknown,
  scope: FaultScope,
): { _meta?: Record<string, FaultClass> } {
  const server = scope.fault() === 'server';
  if (!hasToolError(result)) return server ? { _meta: { [MCP_FAULT_META_KEY]: 'server' } } : {};
  return { _meta: { [MCP_FAULT_META_KEY]: server ? 'server' : 'client' } };
}

/** The `_meta` of a thrown error: its class, or server for an unclassified one. */
function thrownFaultMeta(error: unknown): Record<string, FaultClass> {
  return { [MCP_FAULT_META_KEY]: faultOf(error) ?? 'server' };
}

/**
 * Next-step hints appended to tool responses.
 *
 * Agents often stop after one tool call. These hints guide them to the
 * logical next action, creating a self-guiding workflow without hooks.
 *
 * Design: Each hint is a short, actionable instruction (not a suggestion).
 * The hint references the specific tool/resource to use next.
 */
export function getNextStepHint(
  toolName: string,
  args: Record<string, any> | undefined,
  readOnly = false,
  toolResult?: unknown,
): string {
  const repo = args?.repo;
  const repoParam = repo ? `, repo: "${repo}"` : '';
  const repoPath = repo || '{name}';

  if ((toolName === 'query' || toolName === 'search') && Array.isArray(repo)) {
    const hint = hasToolError(toolResult)
      ? 'Resolve the reported error before retrying this search.'
      : `For a returned symbol, use context({uid: "<id>", repo: "<row._repo>"}) to inspect its references and processes.${args?.include_content === true ? ' Source previews marked content_truncated are incomplete; use context({uid: "<id>", repo: "<row._repo>", include_content: true}) or read_file with a bounded line range for more.' : ''}`;
    return toolName === 'search' ? `\n\n---\n**Next:** ${hint}` : hint;
  }

  switch (toolName) {
    case 'list_repos':
      return `\n\n---\n**Next:** READ gitnexus://repo/{name}/context for any repo above to get its overview and check staleness. If pagination.hasMore is true, call list_repos again with offset set to pagination.nextOffset to fetch the rest.`;

    case 'query':
      return `Use context({uid: "<id>"${repoParam}}) for a symbol's references and processes.${args?.include_content === true ? ` Source previews marked content_truncated are incomplete; use context({uid: "<id>", include_content: true${repoParam}}) or read_file with a bounded line range for more.` : ''}`;

    case 'context':
      return `If planning changes, use impact({target: "${args?.name || '<name>'}", direction: "upstream"${repoParam}}) to check blast radius. To see execution flows, READ gitnexus://repo/${repoPath}/processes.`;

    case 'impact': {
      const depthOne =
        args?.direction === 'downstream'
          ? 'direct dependencies, what this symbol relies on'
          : 'direct dependents, most likely to need changes';
      return `\n\n---\n**Next:** Review d=1 items first (${depthOne}). To check affected execution flows, READ gitnexus://repo/${repoPath}/processes.`;
    }

    case 'detect_changes':
      return `\n\n---\n**Next:** Review affected processes. Use context() on high-risk changed symbols. READ gitnexus://repo/${repoPath}/process/{name} for full execution traces.`;

    case 'rename': {
      // Only an explicit dry_run:false can have written files. Everything else
      // is a preview (omitted defaults to true), so the next step is to apply it,
      // not to verify side effects that cannot exist yet.
      if (args?.dry_run === false) {
        const result =
          toolResult !== null && typeof toolResult === 'object'
            ? (toolResult as Record<string, unknown>)
            : undefined;
        if (result?.status === 'partial' || result?.application_status === 'partial')
          return '\n\n---\n**Next:** Reconcile landed changes, failed_files and unattempted_files, then re-analyze and review a fresh preview before applying again. The operation was partial.';
        if (result?.applied !== true)
          return '\n\n---\n**Next:** No successful apply was confirmed. Inspect code and error, then request and review a fresh rename preview and use its plan_token to apply.';
        return `\n\n---\n**Next:** Run detect_changes(${repoParam ? `{repo: "${repo}"}` : ''}) to verify no unexpected side effects from the rename.`;
      }
      if (readOnly) {
        return `\n\n---\n**Next:** This is a preview; MCP read-only mode cannot apply it. To apply, request and review a fresh preview from a server that permits writes, then use that server's plan_token.`;
      }
      const target = args?.symbol_uid
        ? `symbol_uid: ${JSON.stringify(args.symbol_uid)}`
        : `symbol_name: ${JSON.stringify(args?.symbol_name ?? '<symbol_name>')}`;
      return `\n\n---\n**Next:** Preview only; no files were changed. If status is "success", review semantic_edits and coverage, then apply with rename({${target}, new_name: ${JSON.stringify(args?.new_name ?? '<new_name>')}, dry_run: false, plan_token: "<plan_token from this preview>"${repoParam}}). If it failed closed, act on its code and error rather than retrying unchanged.`;
    }

    case 'cypher':
      return `\n\n---\n**Next:** To explore a result symbol, use context({name: "<name>"${repoParam}}). For schema reference, READ gitnexus://repo/${repoPath}/schema.`;

    case 'read_file':
      return `\n\n---\n**Next:** To pin a symbol seen in the file, use context({name: "<symbol>"${repoParam}}). To find other occurrences, use grep({pattern: "<token>"${repoParam}}).`;

    case 'grep':
      return `\n\n---\n**Next:** Read the hit window with read_file({path: "<file>"${repoParam}, startLine: <hit.line - 1>, endLine: <hit.line - 1>}). Grep line is 1-based; read_file is 0-based. Or pin the symbol with context({name: "<symbol>"${repoParam}}).`;
    // Legacy tool names — still return useful hints
    case 'search':
      return `\n\n---\n**Next:** To understand a result in context, use context({name: "<symbol_name>"${repoParam}}).`;
    case 'explore':
      return `\n\n---\n**Next:** If planning changes, use impact({target: "<name>", direction: "upstream"${repoParam}}).`;
    case 'overview':
      return `\n\n---\n**Next:** To drill into an area, READ gitnexus://repo/${repoPath}/cluster/{name}. To see execution flows, READ gitnexus://repo/${repoPath}/processes.`;

    case 'refresh_index':
      // Dry runs and refusals come back as plain results; only a rebuild changes what to do next.
      return (toolResult as { status?: unknown } | null)?.status === 'refreshed'
        ? `\n\n---\n**Next:** Re-run the call that reported the stale index; it now reads the refreshed one.`
        : '';

    default:
      return '';
  }
}

/** Include a string `Error.code` in MCP error text when present. */
function formatMcpToolError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Unknown error';
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code: unknown }).code
      : undefined;
  return typeof code === 'string' ? `Error [${code}]: ${message}` : `Error: ${message}`;
}

/**
 * Relay `refresh_index` worker progress as MCP progress notifications when the
 * client asked for them. Values only move forward, as the protocol requires,
 * and a failed send never fails the refresh.
 */
function refreshProgress(
  progressToken: string | number | undefined,
  extra: { sendNotification: (notification: ServerNotification) => Promise<void> },
): McpToolCallContext | undefined {
  if (progressToken === undefined) return undefined;
  let last = -1;
  return {
    onProgress: (percent, message) => {
      const progress = Math.min(100, Math.max(last, percent));
      if (progress === last) return;
      last = progress;
      void extra
        .sendNotification({
          method: 'notifications/progress',
          params: { progressToken, progress, total: 100, message },
        })
        .catch(() => {});
    },
  };
}

/**
 * Create a configured MCP Server with all handlers registered.
 * Transport-agnostic — caller connects the desired transport.
 */
export function createMCPServer(
  backend: LocalBackend,
  options: {
    repositoryPolicy?: McpRepositoryPolicy;
    /** Expose `refresh_index`; only the local `gitnexus mcp` command passes it (#3524). */
    refreshIndex?: boolean;
  } = {},
): Server {
  const readOnly = resolveMcpReadOnlyMode();
  const refreshEnabled = options.refreshIndex === true && !readOnly;
  if (!options.repositoryPolicy && mcpRepositoryPolicyConfigured()) {
    throw new Error('Configured MCP repository policy must be validated before server creation.');
  }
  const repositoryPolicy = options.repositoryPolicy ?? McpRepositoryPolicy.unrestricted();
  const scopedBackend = repositoryPolicy.scopeBackend(backend);
  const server = new Server(
    {
      name: 'gitnexus',
      version: packageVersion(),
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions: mcpServerInstructions(readOnly),
    },
  );

  // Handle list resources request
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const resources = getResourceDefinitions();
    return {
      resources: resources.map((r) => ({
        uri: r.uri,
        name: r.name,
        description: r.description,
        mimeType: r.mimeType,
      })),
    };
  });

  // Handle list resource templates request (for dynamic resources)
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    const templates = getResourceTemplates().filter(
      (template) =>
        readOnlyResourceTemplateAllowed(template.uriTemplate, readOnly) &&
        repositoryPolicy.resourceTemplateAllowed(template.uriTemplate),
    );
    return {
      resourceTemplates: templates.map((t) => ({
        uriTemplate: t.uriTemplate,
        name: t.name,
        description: t.description,
        mimeType: t.mimeType,
      })),
    };
  });

  // Handle read resource request
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;

    try {
      assertMcpReadOnlyResource(uri, readOnly);
      repositoryPolicy.assertResourceUri(uri);
      const content = filterMcpReadOnlyResourceContent(
        await readResource(uri, scopedBackend),
        readOnly,
      );
      return {
        contents: [
          {
            uri,
            mimeType: 'text/yaml',
            text: content,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        contents: [
          {
            uri,
            mimeType: 'text/plain',
            text: formatMcpToolError(err),
          },
        ],
      };
    }
  });

  // Make the effective routing contract machine-readable. Read-only tools may
  // use a cwd-derived default; mutating rename remains explicit unless policy
  // supplies a single/default repository.
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const { readOnlyRequiresRepo, mutatingRequiresRepo } =
      await repositoryPolicy.toolSchemaRepoRequirements(backend);
    return {
      tools: (refreshEnabled ? [...GITNEXUS_TOOLS, REFRESH_INDEX_TOOL] : GITNEXUS_TOOLS)
        .filter(
          (tool) =>
            (!readOnly || MCP_READ_ONLY_TOOLS.has(tool.name)) &&
            repositoryPolicy.toolAllowed(tool.name),
        )
        .map((tool) => repositoryPolicy.toolForMcp(toolForReadOnlyMcp(tool, readOnly)))
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema:
            // Read-only `rename` is preview-only, so it follows the read-tool rule.
            ((tool.name === 'rename' && !readOnly) || tool.name === MCP_REFRESH_TOOL
              ? mutatingRequiresRepo
              : readOnlyRequiresRepo) && REPO_SCOPED_TOOLS.has(tool.name)
              ? {
                  ...tool.inputSchema,
                  required: [...new Set([...tool.inputSchema.required, 'repo'])],
                }
              : tool.inputSchema,
          annotations: tool.annotations,
        })),
    };
  });

  // Handle tool calls — append next-step hints to guide agent workflow
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    let maxTokens: number | undefined;
    // Collects the classes of errors the tool catches and returns as results.
    const faultScope = createFaultScope();

    try {
      const typedArgs = args as Record<string, unknown> | undefined;
      assertMcpReadOnlyToolCall(name, typedArgs, readOnly);
      assertMcpRefreshToolCall(name, refreshEnabled);
      const schemaSource = schemaSourceToolName(name);
      const advertisedTool = findToolDefinition(schemaSource);
      if (advertisedTool) {
        const listed = repositoryPolicy.toolForMcp(toolForReadOnlyMcp(advertisedTool, readOnly));
        assertKnownMcpToolArguments(name, typedArgs, listed.inputSchema.properties);
      }
      const responseFilter = resolveMcpResponseFilter(schemaSource, typedArgs);
      maxTokens = resolveMcpMaxTokens(name, typedArgs);
      const isImpact = schemaSource === 'impact';
      const strippedArgs = withoutMcpResponseFilterArgs(
        withoutMcpBudgetArg(typedArgs),
        responseFilter,
      );
      const backendArgs = isImpact ? withImpactAgentDefaults(strippedArgs) : strippedArgs;
      // Only a refresh with a progress token takes a context; every other call
      // keeps its exact arguments.
      const callContext =
        name === MCP_REFRESH_TOOL
          ? refreshProgress(request.params._meta?.progressToken, extra)
          : undefined;
      const rawResult = applyMcpResponseFilter(
        await faultScope.run(() =>
          callContext
            ? scopedBackend.callTool(name, backendArgs, callContext)
            : scopedBackend.callTool(name, backendArgs),
        ),
        responseFilter,
      );
      const hint = getNextStepHint(
        name,
        args as Record<string, any> | undefined,
        readOnly,
        rawResult,
      );
      // query and context carry the hint inside their JSON as "next", so the
      // whole text item parses; other tools append it.
      const nextInJson = name === 'query' || name === 'context';
      // Trim whole records to the budget so the JSON stays valid; the byte cap
      // below remains the backstop for plain-text and error results.
      const hintBytes = Buffer.byteLength(
        nextInJson ? `,"next":${JSON.stringify(hint)}` : hint,
        'utf8',
      );
      let result: unknown = rawResult;
      if (isImpact) {
        result = shapeImpactForAgent(rawResult, maxTokens, hintBytes);
      } else if (schemaSource === 'context') {
        result = fitListsToTokenBudget('context', rawResult, maxTokens, hintBytes);
      } else if (schemaSource === 'query') {
        result = fitListsToTokenBudget('query', rawResult, maxTokens, hintBytes);
      }
      const resultText =
        nextInJson && result !== null && typeof result === 'object' && !Array.isArray(result)
          ? JSON.stringify({ ...result, next: hint })
          : (typeof result === 'string' ? result : JSON.stringify(result)) + hint;

      return {
        content: [
          {
            type: 'text',
            text: applyMcpMaxTokens(resultText, maxTokens),
          },
        ],
        ...returnedFaultMeta(rawResult, faultScope),
      };
    } catch (error) {
      markBudgetFault(error, args);
      return {
        content: [
          {
            type: 'text',
            text:
              error instanceof McpBudgetExceededError
                ? error.toJSONText()
                : applyMcpMaxTokens(formatMcpToolError(error), maxTokens),
          },
        ],
        isError: true,
        _meta: thrownFaultMeta(error),
      };
    }
  });

  // Handle list prompts request
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: 'detect_impact',
        description:
          'Analyze the impact of your current changes before committing. Guides through scope selection, change detection, process analysis, and risk assessment.',
        arguments: [
          {
            name: 'scope',
            description: 'What to analyze: unstaged, staged, all, or compare',
            required: false,
          },
          { name: 'base_ref', description: 'Branch/commit for compare scope', required: false },
        ],
      },
      {
        name: 'generate_map',
        description:
          'Generate architecture documentation from the knowledge graph. Creates a codebase overview with execution flows and mermaid diagrams.',
        arguments: [
          {
            name: 'repo',
            description: 'Repository name (omit if only one indexed)',
            required: false,
          },
        ],
      },
    ],
  }));

  // Handle get prompt request
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    if (name === 'detect_impact') {
      const scope = args?.scope || 'all';
      const baseRef = args?.base_ref || '';
      return {
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: `Analyze the impact of my current code changes before committing.

Follow these steps:
1. Run \`detect_changes(${JSON.stringify({ scope, ...(baseRef ? { base_ref: baseRef } : {}) })})\` to find what changed and affected processes
2. For each changed symbol in critical processes, run \`context({name: "<symbol>"})\` to see its full reference graph
3. For any high-risk items (many callers or cross-process), run \`impact({target: "<symbol>", direction: "upstream"})\` for blast radius
4. Summarize: changes, affected processes, risk level, and recommended actions

Present the analysis as a clear risk report.`,
            },
          },
        ],
      };
    }

    if (name === 'generate_map') {
      const repo = args?.repo || '';
      return {
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: `Generate architecture documentation for this codebase using the knowledge graph.

Follow these steps:
1. READ \`gitnexus://repo/${repo || '{name}'}/context\` for codebase stats
2. READ \`gitnexus://repo/${repo || '{name}'}/clusters\` to see all functional areas
3. READ \`gitnexus://repo/${repo || '{name}'}/processes\` to see all execution flows
4. For the top 5 most important processes, READ \`gitnexus://repo/${repo || '{name}'}/process/{name}\` for step-by-step traces
5. Generate a mermaid architecture diagram showing the major areas and their connections
6. Write an ARCHITECTURE.md file with: overview, functional areas, key execution flows, and the mermaid diagram`,
            },
          },
        ],
      };
    }

    throw new Error(`Unknown prompt: ${name}`);
  });

  return server;
}

/**
 * Start the MCP server on stdio transport (for CLI use).
 */
/** Force-exit fallback budget if graceful shutdown cleanup hangs. */
const SHUTDOWN_FORCE_EXIT_MS = 5_000;

/** Conventional 128 + signal-number exit codes for graceful termination. */
export const SHUTDOWN_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

type SignalRegistrar = (
  event: 'SIGINT' | 'SIGTERM',
  listener: (...args: unknown[]) => void,
) => void;

/**
 * Wire SIGINT/SIGTERM to a graceful shutdown using NUMERIC exit codes.
 *
 * Node invokes signal listeners with the signal NAME string as the first
 * argument, so registering an `(exitCode = 0) => process.exit(exitCode)`
 * shutdown directly passes `'SIGTERM'` into `process.exit()` and crashes with
 * `ERR_INVALID_ARG_TYPE` (#1132). These wrappers discard the signal argument
 * and pass the conventional 128+signal code instead. `on` is injectable so the
 * mapping can be unit-tested without touching the real process.
 */
export function installSignalShutdown(
  shutdown: (exitCode?: number) => unknown,
  on: SignalRegistrar = (event, listener) => {
    process.on(event, listener);
  },
): void {
  on('SIGINT', () => void shutdown(SHUTDOWN_EXIT_CODES.SIGINT));
  on('SIGTERM', () => void shutdown(SHUTDOWN_EXIT_CODES.SIGTERM));
}

/** Stdio can outlive its launcher when another process holds the pipe open. */
export function installParentShutdown(
  shutdown: (exitCode?: number) => unknown,
  parentPid = process.ppid,
): () => void {
  if (parentPid <= 1) return () => {};
  const timer = setInterval(() => {
    // Reparenting also detects death when the original PID has been reused.
    let parentGone = process.ppid !== parentPid;
    if (!parentGone) {
      try {
        process.kill(parentPid, 0);
      } catch (error) {
        // EPERM (or any unrecognized failure) is not proof of parent death.
        parentGone = (error as NodeJS.ErrnoException).code === 'ESRCH';
      }
    }
    if (parentGone) {
      clearInterval(timer);
      void shutdown(0);
    }
  }, 1_000);
  timer.unref();
  return () => clearInterval(timer);
}

export async function startMCPServer(
  backend: LocalBackend,
  repositoryPolicy?: McpRepositoryPolicy,
  options: { refreshIndex?: boolean } = {},
): Promise<void> {
  const parentPid = process.ppid;
  const validatedRepositoryPolicy = repositoryPolicy ?? (await createMcpRepositoryPolicy(backend));
  const server = createMCPServer(backend, {
    repositoryPolicy: validatedRepositoryPolicy,
    refreshIndex: options.refreshIndex,
  });

  // Idempotent global sentinel install. cli/mcp.ts calls this first thing
  // (before warnMissingOptionalGrammars / backend.init can emit to stdout);
  // calling again here is a safety net for direct callers of startMCPServer
  // (tests, future entry points). The transport's _safeStdout Proxy is a
  // second layer that guarantees transport writes reach the sentinel even
  // if anything else re-replaces process.stdout.write later. Tagged
  // transport writes (wrapped in withMcpWrite by compatible-stdio-transport.send)
  // pass through to the captured realStdoutWrite; untagged writes reaching
  // the Proxy or process.stdout get redirected to stderr with the
  // [mcp:stdout-redirect] prefix. See stdio-context.ts.
  const sentinel = installGlobalStdoutSentinel();
  const safeStdout = new Proxy(process.stdout, {
    get(target, prop, receiver) {
      if (prop === 'write') return sentinel.write;
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  const transport = new CompatibleStdioServerTransport(process.stdin, safeStdout);

  // Surface the redirect counter on shutdown so users see the volume of
  // stray writes even when individual payloads were truncated/suppressed.
  process.on('exit', () => sentinel.flushSummary());

  // Graceful shutdown helper. Pino's default destination is `sync: false`
  // (buffered), so we must `flushLoggerSync()` before `process.exit` —
  // otherwise records emitted during disconnect/close are lost. The flush
  // is a no-op when the singleton was never used or when running under
  // vitest. See `gitnexus/src/core/logger.ts`.
  let shuttingDown = false;
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopParentWatch();
    // Safety net: if backend.disconnect()/server.close() hangs, still exit so a
    // SIGINT/SIGTERM reliably terminates the process. Unref'd so the timer alone
    // never keeps the event loop alive.
    const forceExit = setTimeout(() => process.exit(exitCode), SHUTDOWN_FORCE_EXIT_MS);
    forceExit.unref();
    try {
      await backend.disconnect();
    } catch {}
    try {
      await server.close();
    } catch {}
    const { flushLoggerSync } = await import('../core/logger.js');
    flushLoggerSync();
    clearTimeout(forceExit);
    process.exit(exitCode);
  };
  const stopParentWatch = installParentShutdown(shutdown, parentPid);

  // Handle graceful shutdown. Node invokes signal listeners with the signal
  // NAME (e.g. 'SIGTERM') as the first argument; registering `shutdown`
  // directly passed that string to process.exit() and crashed with
  // ERR_INVALID_ARG_TYPE (#1132). Map each signal to its conventional
  // 128+signal exit code instead.
  installSignalShutdown(shutdown);

  // Log crashes to stderr so they aren't silently lost.
  // uncaughtException is fatal — shut down.
  // unhandledRejection is logged but kept non-fatal (availability-first):
  // killing the server for one missed catch would be worse than logging it.
  process.on('uncaughtException', (err) => {
    process.stderr.write(`GitNexus MCP uncaughtException: ${err?.stack || err}\n`);
    void shutdown(1);
  });
  process.on('unhandledRejection', (reason: any) => {
    process.stderr.write(`GitNexus MCP unhandledRejection: ${reason?.stack || reason}\n`);
  });

  // Handle stdio errors — stdin close means the parent process is gone.
  // Defense-in-depth: the transport also listens for stdin end/close and
  // handles transport-level cleanup. These listeners handle process-level
  // shutdown. Both paths are idempotent and safe to fire together.
  // Wrap so the event payload (e.g. an Error for 'error') can never reach
  // process.exit() as a non-numeric exit code, and void the returned promise.
  process.stdin.on('end', () => void shutdown(0));
  process.stdin.on('close', () => void shutdown(0));
  process.stdin.on('error', () => void shutdown(0));
  process.stdout.on('error', () => void shutdown(0));

  if (process.stdin.readableEnded || process.stdin.destroyed) {
    await shutdown(0);
    return;
  }

  await server.connect(transport);
}
