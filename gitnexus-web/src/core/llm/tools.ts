/**
 * Graph RAG Tools for LangChain Agent
 *
 * Consolidated tools (7 total):
 * - search: Hybrid search (BM25 + semantic + RRF), grouped by process/cluster
 * - cypher: Execute Cypher queries (auto-embeds {{QUERY_VECTOR}} if present)
 * - grep: Regex pattern search across files
 * - read: Read file content by path
 * - overview: Codebase map (clusters + processes)
 * - explore: Deep dive on a symbol, cluster, or process
 * - impact: Impact analysis (what depends on / is affected by changes)
 */

import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import {
  NODE_TABLES,
  REL_TYPES,
  escapeCypherString,
  impactEdgePredicate,
  GLOBAL_NAME_FALLBACK_REASON,
  scoreImpactRisk,
  unusedAxesForImpactWalk,
} from 'gitnexus-shared';
import {
  BackendError,
  type GrepOptions,
  type GrepResponse,
  type SearchResponse,
} from '../../services/backend-client';
import { debugLog } from '../../lib/debug';
import { fitRows, shortenValue } from './cypher-result';

/**
 * Tool names registered by createGraphRAGTools — kept in sync with each tool's `name`
 * field (enforced by agent-prompt.test.ts) and with BASE_SYSTEM_PROMPT in agent.ts.
 */
export const GRAPH_RAG_TOOL_NAMES = [
  'search',
  'cypher',
  'grep',
  'read',
  'overview',
  'explore',
  'impact',
] as const;

/** GREP_MAX_LIMIT of the server: it never returns more matches than this. */
const GREP_MAX_RESULTS = 200;

const validLabel = (label: string): boolean => (NODE_TABLES as readonly string[]).includes(label);

const validRelType = (t: string): boolean => (REL_TYPES as readonly string[]).includes(t);

function rateLimitMessage(error: unknown, route: 'Query' | 'Search'): string | undefined {
  if (!(error instanceof BackendError) || error.code !== 'rate_limited') return undefined;
  if (error.retryAfterMs === 0) return `${route} rate limit reached. Try again now.`;
  const wait =
    error.retryAfterMs === undefined ? 'later' : `in ${Math.ceil(error.retryAfterMs / 1000)}s`;
  return `${route} rate limit reached. Try again ${wait}.`;
}

function toolRequestError(error: unknown, route: 'Query' | 'Search'): string | undefined {
  // A heartbeat interruption can retire the request while the agent is still running.
  if (error instanceof DOMException && error.name === 'AbortError') return error.message;
  return rateLimitMessage(error, route);
}

const withSearchWarning = (output: string, warning?: string): string =>
  warning ? `Search warning: ${warning}\nResults may be incomplete.\n\n${output}` : output;

function searchWarning(
  { warning, vectorStatus, vectorError, vectorSkip }: SearchResponse,
  mode: 'hybrid' | 'semantic',
): string | undefined {
  if (!vectorStatus) return warning;
  const notes = [warning];
  if (vectorStatus === 'pending') {
    notes.push('Semantic embeddings are pending for this graph.');
  } else if (vectorStatus === 'failed') {
    notes.push('Semantic embeddings failed for this graph.');
    // The server may end this message with a copyable, generation-specific command.
    if (vectorError) notes.push(vectorError);
  } else {
    const reason =
      vectorSkip && typeof vectorSkip === 'object' && 'reason' in vectorSkip
        ? vectorSkip.reason
        : undefined;
    const detail = typeof reason === 'string' && reason ? ` (${reason})` : '';
    notes.push(`Semantic embeddings were skipped for this graph${detail}.`);
  }
  if (mode === 'hybrid') notes.push('Results may be keyword-only.');
  return notes.filter(Boolean).join('\n');
}

function formatSemanticResults(query: string, response: SearchResponse): string {
  const warning = searchWarning(response, 'semantic');
  if (response.results.length === 0) {
    if (response.vectorStatus) return `Search warning: ${warning}`;
    return withSearchWarning('Semantic search returned no results.', warning);
  }
  const formatted = response.results
    .map(
      (r, i) =>
        `[${i + 1}] ${r.label || 'File'}: ${r.name || r.filePath?.split('/').pop() || '?'} (score: ${(r.score ?? 0).toFixed(3)})\n    File: ${r.filePath || 'n/a'}`,
    )
    .join('\n');
  return withSearchWarning(
    `Semantic search for "${query}" (${response.results.length} results):\n\n${formatted}`,
    warning,
  );
}

/**
 * Backend query interface for Graph RAG tools.
 * All queries go through the backend HTTP API.
 */
export interface GraphRAGBackend {
  isDisconnected?: () => boolean;
  executeQuery: (cypher: string) => Promise<Record<string, unknown>[]>;
  search: (
    query: string,
    opts?: { limit?: number; mode?: 'hybrid' | 'semantic' | 'bm25'; enrich?: boolean },
  ) => Promise<SearchResponse>;
  grep: (pattern: string, limit?: number, opts?: GrepOptions) => Promise<GrepResponse>;
  readFile: (filePath: string) => Promise<string>;
}

/** Synthetic graph nodes can use -1 for an unknown source line. */
const isGraphLine = (line: unknown): line is number =>
  typeof line === 'number' && Number.isSafeInteger(line) && line >= 0;

/** Graph rows count lines from 0. Chat output and its [[file:line]] references count from 1. */
const toDisplayLine = (graphLine: number): number => graphLine + 1;

/**
 * Tool factory - creates tools bound to backend HTTP query functions
 */
export const createGraphRAGTools = (backend: GraphRAGBackend) => {
  // A streaming agent can invoke any of its tools after the heartbeat drops.
  const disconnected = 'Server disconnected. Retry after reconnecting.';
  const { executeQuery, search: backendSearch, grep: backendGrep, readFile } = backend;

  // ============================================================================
  // TOOL 1: SEARCH (Hybrid + 1-hop expansion)
  // ============================================================================

  /**
   * Unified search tool: BM25 + Semantic + RRF, with 1-hop graph context
   */
  const searchTool = tool(
    async ({
      query,
      limit,
      groupByProcess,
    }: {
      query: string;
      limit?: number;
      groupByProcess?: boolean;
    }) => {
      if (backend.isDisconnected?.()) return disconnected;
      const k = limit ?? 10;
      const shouldGroup = groupByProcess ?? true;

      // Step 1: Enriched search via backend (connections, cluster, processes pre-joined)
      let response: SearchResponse;
      try {
        response = await backendSearch(query, { limit: k, enrich: true });
      } catch (error) {
        return (
          toolRequestError(error, 'Search') ??
          'Search is not available. Please load a repository first.'
        );
      }

      const { results: searchResults } = response;
      const combinedWarning = searchWarning(response, 'hybrid');

      if (searchResults.length === 0) {
        return withSearchWarning(
          `No code found matching "${query}". Try different terms or use grep for exact patterns.`,
          combinedWarning,
        );
      }

      type ProcessInfo = { id: string; label: string; step?: number; stepCount?: number };
      type ResultInfo = {
        idx: number;
        nodeId: string;
        name: string;
        label: string;
        filePath: string;
        location: string;
        sources: string;
        score: string;
        connections: string;
        clusterLabel: string;
        processes: ProcessInfo[];
      };

      const results: ResultInfo[] = searchResults.slice(0, k).map((r, i) => {
        const nodeId = r.nodeId || '';
        const name = r.name || r.filePath?.split('/').pop() || 'Unknown';
        const label = r.label || 'File';
        const filePath = r.filePath || '';
        let location = '';
        if (isGraphLine(r.startLine)) {
          const endLine =
            isGraphLine(r.endLine) && r.endLine >= r.startLine ? r.endLine : r.startLine;
          location = ` (lines ${toDisplayLine(r.startLine)}-${toDisplayLine(endLine)})`;
        }
        const sources = r.sources?.join('+') || 'hybrid';
        const score = r.score ? ` [score: ${r.score.toFixed(2)}]` : '';

        // Format connections from enriched result
        let connections = '';
        if (r.connections) {
          const outgoing = (r.connections.outgoing || []).filter((c) => c?.name).slice(0, 3);
          const incoming = (r.connections.incoming || []).filter((c) => c?.name).slice(0, 3);
          const fmt = (
            c: { name: string; type: string; confidence?: number },
            dir: 'out' | 'in',
          ) => {
            const conf = c.confidence ? Math.round(c.confidence * 100) : 100;
            return dir === 'out'
              ? `-[${c.type} ${conf}%]-> ${c.name}`
              : `<-[${c.type} ${conf}%]- ${c.name}`;
          };
          const outList = outgoing.map((c) => fmt(c, 'out'));
          const inList = incoming.map((c) => fmt(c, 'in'));
          if (outList.length || inList.length) {
            connections = `\n    Connections: ${[...outList, ...inList].join(', ')}`;
          }
        }

        const clusterLabel = (r.cluster as string) || 'Unclustered';
        const processes: ProcessInfo[] = (r.processes || []).filter((p) => p.id && p.label);

        return {
          idx: i + 1,
          nodeId,
          name,
          label,
          filePath,
          location,
          sources,
          score,
          connections,
          clusterLabel,
          processes,
        };
      });

      const formatResult = (r: ResultInfo, stepInfo?: ProcessInfo) => {
        const stepLabel = stepInfo?.step
          ? ` (step ${stepInfo.step}/${stepInfo.stepCount ?? '?'})`
          : '';
        return `[${r.idx}] ${r.label}: ${r.name}${r.score}${stepLabel}\n    ID: ${r.nodeId}\n    File: ${r.filePath}${r.location}\n    Cluster: ${r.clusterLabel}\n    Found by: ${r.sources}${r.connections}`;
      };

      if (!shouldGroup) {
        return withSearchWarning(
          `Found ${searchResults.length} matches:\n\n${results.map((r) => formatResult(r)).join('\n\n')}`,
          combinedWarning,
        );
      }

      // Group by process (or "No process")
      const processMap = new Map<
        string,
        {
          label: string;
          stepCount?: number;
          entries: { result: ResultInfo; step?: number; stepCount?: number }[];
        }
      >();
      const noProcessKey = '__no_process__';

      for (const r of results) {
        if (r.processes.length === 0) {
          if (!processMap.has(noProcessKey)) {
            processMap.set(noProcessKey, { label: 'No process', entries: [] });
          }
          processMap.get(noProcessKey)!.entries.push({ result: r });
          continue;
        }

        for (const p of r.processes) {
          if (!processMap.has(p.id)) {
            processMap.set(p.id, { label: p.label, stepCount: p.stepCount, entries: [] });
          }
          processMap.get(p.id)!.entries.push({ result: r, step: p.step, stepCount: p.stepCount });
        }
      }

      const sortedProcesses = Array.from(processMap.entries()).sort((a, b) => {
        const aCount = a[1].entries.length;
        const bCount = b[1].entries.length;
        return bCount - aCount;
      });

      const lines: string[] = [];
      lines.push(`Found ${searchResults.length} matches grouped by process:`);
      lines.push('');

      for (const [pid, group] of sortedProcesses) {
        const stepInfo = group.stepCount ? `, ${group.stepCount} steps` : '';
        const header =
          pid === noProcessKey
            ? `NO PROCESS (${group.entries.length} matches)`
            : `PROCESS: ${group.label} (${group.entries.length} matches${stepInfo})`;
        lines.push(header);
        group.entries.forEach((entry) => {
          const stepLabel = entry.step
            ? { id: pid, label: group.label, step: entry.step, stepCount: entry.stepCount }
            : undefined;
          lines.push(formatResult(entry.result, stepLabel));
        });
        lines.push('');
      }

      return withSearchWarning(lines.join('\n').trim(), combinedWarning);
    },
    {
      name: 'search',
      description:
        'Search for code by keywords or concepts. Combines keyword matching and semantic understanding. Groups results by process with cluster context.',
      schema: z.object({
        query: z
          .string()
          .describe(
            'What you are looking for (e.g., "authentication middleware", "database connection")',
          ),
        groupByProcess: z
          .boolean()
          .optional()
          .nullable()
          .describe('Group results by process (default: true)'),
        limit: z.number().optional().nullable().describe('Max results to return (default: 10)'),
      }),
    },
  );

  // ============================================================================
  // TOOL 2: CYPHER (Raw Cypher, auto-embeds {{QUERY_VECTOR}} if present)
  // ============================================================================

  const runVectorQuery = async (query?: string) => {
    if (!query) {
      return "Error: Your Cypher contains {{QUERY_VECTOR}} but you didn't provide a 'query' to embed. Add a natural language query.";
    }
    // Route to backend semantic search instead of embedding locally
    try {
      const response = await backendSearch(query, { limit: 10, mode: 'semantic' });
      return formatSemanticResults(query, response);
    } catch (error) {
      return (
        toolRequestError(error, 'Search') ??
        'Semantic search not available. Embeddings may not be generated. Use a non-vector Cypher query instead.'
      );
    }
  };

  /**
   * Execute Cypher queries with optional vector embedding
   */
  const cypherTool = tool(
    async ({ query, cypher }: { query?: string; cypher: string }) => {
      if (backend.isDisconnected?.()) return disconnected;
      try {
        // If query contains {{QUERY_VECTOR}}, use semantic search via backend instead
        if (cypher.includes('{{QUERY_VECTOR}}')) {
          return runVectorQuery(query);
        }

        const results = await executeQuery(cypher);

        if (results.length === 0) {
          return 'Query returned no results.';
        }

        // Get column names from first result (now objects from executeQuery)
        const firstRow = results[0];
        const columnNames =
          typeof firstRow === 'object' && !Array.isArray(firstRow) ? Object.keys(firstRow) : [];

        // Format as markdown table (more token efficient than JSON per row)
        if (columnNames.length > 0) {
          const header = `| ${columnNames.join(' | ')} |`;
          const separator = `|${columnNames.map(() => '---').join('|')}|`;

          const rows = fitRows(
            results.slice(0, 50).map((row) => {
              const values = columnNames.map((col) => {
                const val = row[col];
                if (val === null || val === undefined) return '';
                // A node holds its whole source code. Items of a list have only an index
                // as their key, so the column says what they are.
                if (typeof val === 'object') {
                  return JSON.stringify(val, (key, item) =>
                    typeof item === 'string'
                      ? shortenValue(/^\d+$/.test(key) ? col : key, item, 200)
                      : item,
                  );
                }
                // Truncate long values and escape pipe characters. Escape
                // backslashes FIRST so the subsequent pipe escape isn't
                // unescaped by a trailing backslash (CodeQL
                // js/incomplete-sanitization).
                const str = String(val).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
                return shortenValue(col, str, 60);
              });
              return values;
            }),
          );

          const hidden = results.length - rows.length;
          const truncated = hidden > 0 ? `\n\n_(${hidden} more rows)_` : '';
          return `**${results.length} results:**\n\n${header}\n${separator}\n${rows.join('\n')}${truncated}`;
        }

        // Fallback for non-object results
        const formatted = results.slice(0, 50).map((row, i) => {
          return `[${i + 1}] ${JSON.stringify(row)}`;
        });
        const truncated = results.length > 50 ? `\n... (${results.length - 50} more)` : '';
        return `${results.length} results:\n${formatted.join('\n')}${truncated}`;
      } catch (error) {
        const diagnostic = toolRequestError(error, 'Query');
        if (diagnostic) return diagnostic;
        const message = error instanceof Error ? error.message : String(error);
        return `Cypher error: ${message}\n\nCheck your query syntax. Node tables: File, Folder, Function, Class, Interface, Method, CodeElement. Relation: CodeRelation with type property (CONTAINS, DEFINES, IMPORTS, CALLS). Example: MATCH (f:File)-[:CodeRelation {type: 'IMPORTS'}]->(g:File) RETURN f, g`;
      }
    },
    {
      name: 'cypher',
      description: `Execute a Cypher query against the code graph. Use for structural queries like finding callers, tracing imports, class inheritance, or custom traversals.

Node tables: File, Folder, Function, Class, Interface, Method, CodeElement
Relation: CodeRelation (single table with 'type' property: CONTAINS, DEFINES, IMPORTS, CALLS, EXTENDS, IMPLEMENTS)

Example queries:
- Functions calling a function: MATCH (caller:Function)-[:CodeRelation {type: 'CALLS'}]->(fn:Function {name: 'validate'}) RETURN caller.name, caller.filePath
- Class inheritance: MATCH (child:Class)-[:CodeRelation {type: 'EXTENDS'}]->(parent:Class) RETURN child.name, parent.name
- Classes implementing interface: MATCH (c:Class)-[:CodeRelation {type: 'IMPLEMENTS'}]->(i:Interface) RETURN c.name, i.name
- Files importing a file: MATCH (f:File)-[:CodeRelation {type: 'IMPORTS'}]->(target:File) WHERE target.name = 'utils.ts' RETURN f.name
- All connections (with confidence): MATCH (n)-[r:CodeRelation]-(m) WHERE n.name = 'MyClass' AND r.confidence > 0.8 RETURN m.name, r.type, r.confidence
- Find fuzzy matches: MATCH (n)-[r:CodeRelation]-(m) WHERE r.confidence < 0.8 RETURN n.name, r.reason

For semantic+graph queries, include {{QUERY_VECTOR}} placeholder and provide a 'query' parameter:
CALL QUERY_VECTOR_INDEX('CodeEmbedding', 'code_embedding_idx', {{QUERY_VECTOR}}, 10) YIELD node AS emb, distance
WITH emb, distance WHERE distance < 0.5
MATCH (n:Function {id: emb.nodeId}) RETURN n`,
      schema: z.object({
        cypher: z.string().describe('The Cypher query to execute'),
        query: z
          .string()
          .optional()
          .nullable()
          .describe(
            'Natural language query to embed (required if cypher contains {{QUERY_VECTOR}})',
          ),
      }),
    },
  );

  // ============================================================================
  // TOOL 3: GREP (Regex pattern search)
  // ============================================================================

  const grepTool = tool(
    async ({
      pattern,
      fileFilter,
      caseSensitive,
      maxResults,
    }: {
      pattern: string;
      fileFilter?: string;
      caseSensitive?: boolean;
      maxResults?: number;
    }) => {
      if (backend.isDisconnected?.()) return disconnected;
      try {
        // Validate regex locally before sending to backend
        try {
          new RegExp(pattern, caseSensitive ? 'g' : 'gi');
        } catch (e) {
          return `Invalid regex: ${pattern}. Error: ${e instanceof Error ? e.message : String(e)}`;
        }

        // The server applies the same bounds. Without them here, a larger
        // maxResults hides that the server cut the list.
        const limit = Math.max(1, Math.min(GREP_MAX_RESULTS, Math.trunc(maxResults ?? 100)));
        const { results, timedOut } = await backendGrep(pattern, limit, {
          fileFilter,
          caseSensitive,
        });
        const timeoutMsg = timedOut
          ? '\n\n(Scan timed out after a few seconds — results may be incomplete)'
          : '';

        if (results.length === 0) {
          return `No matches for "${pattern}"${fileFilter ? ` in files matching "${fileFilter}"` : ''}${timeoutMsg}`;
        }

        const formatted = results.map((r) => `${r.filePath}:${r.line}: ${r.text}`).join('\n');
        const truncatedMsg = results.length >= limit ? `\n\n(Showing first ${limit} results)` : '';

        return `Found ${results.length} matches:\n\n${formatted}${truncatedMsg}${timeoutMsg}`;
      } catch (error) {
        return `Grep error: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    {
      name: 'grep',
      description:
        'Search file contents with a regular expression (server executes it as a real regex — alternation like "sign|Sign" works). Matches are case-insensitive unless caseSensitive is set. fileFilter keeps only files whose path contains the substring. Each call caps at maxResults matches (default 100, at most 200) and the server stops after a few seconds (the tool will say so if the scan was incomplete), so prefer precise patterns over catch-alls.',
      schema: z.object({
        pattern: z
          .string()
          .describe(
            'Regex pattern to search for (e.g., "TODO|FIXME", "console\\.log", "signOrder")',
          ),
        fileFilter: z
          .string()
          .optional()
          .nullable()
          .describe(
            'Only search files whose path contains this substring (e.g., ".ts", "src/api", "Controller.java")',
          ),
        caseSensitive: z
          .boolean()
          .optional()
          .nullable()
          .describe('Case-sensitive search (default: false)'),
        maxResults: z
          .number()
          .optional()
          .nullable()
          .describe('Max results (default: 100, at most 200)'),
      }),
    },
  );

  // ============================================================================
  // TOOL 4: READ (Read file content)
  // ============================================================================

  const readTool = tool(
    async ({ filePath }: { filePath: string }) => {
      if (backend.isDisconnected?.()) return disconnected;
      try {
        const content = await readFile(filePath);

        // Truncate large files
        const MAX_CONTENT = 50000;
        if (content.length > MAX_CONTENT) {
          const lines = content.split('\n').length;
          return `File: ${filePath} (${lines} lines, truncated)\n\n${content.slice(0, MAX_CONTENT)}\n\n... [truncated]`;
        }

        const lines = content.split('\n').length;
        return `File: ${filePath} (${lines} lines)\n\n${content}`;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('not found') || message.includes('404')) {
          return `File not found: "${filePath}". Use grep to search for the correct path.`;
        }
        return `Error reading file: ${message}`;
      }
    },
    {
      name: 'read',
      description:
        'Read the full content of a file. Use to see source code after finding files via search or grep.',
      schema: z.object({
        filePath: z.string().describe('File path to read (can be partial like "src/utils.ts")'),
      }),
    },
  );

  // ============================================================================
  // TOOL 5: OVERVIEW (Codebase map)
  // ============================================================================

  const OVERVIEW_ROW_LIMIT = 200;

  // Each row carries the total, so that the list and the count come from one query.
  const overviewCount = (rows: any[], order: string) => {
    const [row] = rows;
    const total = Number(Array.isArray(row) ? row[5] : row?.total);
    return total > rows.length
      ? `${total} total, showing the ${rows.length} ${order}`
      : `${rows.length} total`;
  };

  const overviewTool = tool(
    async () => {
      if (backend.isDisconnected?.()) return disconnected;
      try {
        const clustersQuery = `
          MATCH (n:Community)
          WITH COUNT(n) AS total
          MATCH (c:Community)
          RETURN c.id AS id, c.label AS label, c.cohesion AS cohesion, c.symbolCount AS symbolCount, c.description AS description, total
          ORDER BY c.symbolCount DESC
          LIMIT ${OVERVIEW_ROW_LIMIT}
        `;
        const processesQuery = `
          MATCH (n:Process)
          WITH COUNT(n) AS total
          MATCH (p:Process)
          RETURN p.id AS id, p.label AS label, p.processType AS type, p.stepCount AS stepCount, p.communities AS communities, total
          ORDER BY p.stepCount DESC
          LIMIT ${OVERVIEW_ROW_LIMIT}
        `;
        const depsQuery = `
          MATCH (a)-[:CodeRelation {type: 'CALLS'}]->(b)
          MATCH (a)-[:CodeRelation {type: 'MEMBER_OF'}]->(c1:Community)
          MATCH (b)-[:CodeRelation {type: 'MEMBER_OF'}]->(c2:Community)
          WHERE c1.id <> c2.id
          RETURN c1.label AS \`from\`, c2.label AS \`to\`, COUNT(*) AS calls
          ORDER BY calls DESC
          LIMIT 15
        `;
        const criticalQuery = `
          MATCH (s)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
          RETURN p.label AS label, COUNT(r) AS steps
          ORDER BY steps DESC
          LIMIT 10
        `;

        const [clusters, processes, deps, critical] = await Promise.all([
          executeQuery(clustersQuery),
          executeQuery(processesQuery),
          executeQuery(depsQuery),
          executeQuery(criticalQuery),
        ]);

        const clusterLines = clusters.map((row: any) => {
          const label = Array.isArray(row) ? row[1] : row.label;
          const symbols = Array.isArray(row) ? row[3] : row.symbolCount;
          const cohesion = Array.isArray(row) ? row[2] : row.cohesion;
          const desc = Array.isArray(row) ? row[4] : row.description;
          const cohesionText =
            cohesion !== null && cohesion !== undefined ? Number(cohesion).toFixed(2) : '';
          return `| ${label || ''} | ${symbols ?? ''} | ${cohesionText} | ${desc ?? ''} |`;
        });

        const processLines = processes.map((row: any) => {
          const label = Array.isArray(row) ? row[1] : row.label;
          const steps = Array.isArray(row) ? row[3] : row.stepCount;
          const type = Array.isArray(row) ? row[2] : row.type;
          const communities = Array.isArray(row) ? row[4] : row.communities;
          const clusterText = Array.isArray(communities) ? communities.length : communities ? 1 : 0;
          return `| ${label || ''} | ${steps ?? ''} | ${type ?? ''} | ${clusterText} |`;
        });

        const depLines = deps.map((row: any) => {
          const from = Array.isArray(row) ? row[0] : row.from;
          const to = Array.isArray(row) ? row[1] : row.to;
          const calls = Array.isArray(row) ? row[2] : row.calls;
          return `- ${from} -> ${to} (${calls} calls)`;
        });

        const criticalLines = critical.map((row: any) => {
          const label = Array.isArray(row) ? row[0] : row.label;
          const steps = Array.isArray(row) ? row[1] : row.steps;
          return `- ${label} (${steps} steps)`;
        });

        return [
          `CLUSTERS (${overviewCount(clusters, 'largest')}):`,
          `| Cluster | Symbols | Cohesion | Description |`,
          `| --- | --- | --- | --- |`,
          ...clusterLines,
          ``,
          `PROCESSES (${overviewCount(processes, 'longest')}):`,
          `| Process | Steps | Type | Clusters |`,
          `| --- | --- | --- | --- |`,
          ...processLines,
          ``,
          `CLUSTER DEPENDENCIES:`,
          ...(depLines.length > 0 ? depLines : ['- None found']),
          ``,
          `CRITICAL PATHS:`,
          ...(criticalLines.length > 0 ? criticalLines : ['- None found']),
        ].join('\n');
      } catch (error) {
        return (
          rateLimitMessage(error, 'Query') ??
          `Overview error: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
    {
      name: 'overview',
      description: `Codebase map showing clusters and processes (at most ${OVERVIEW_ROW_LIMIT} of each, largest first), plus cross-cluster dependencies.`,
      schema: z.object({}),
    },
  );

  // ============================================================================
  // TOOL 6: EXPLORE (Deep dive on symbol, cluster, or process)
  // ============================================================================

  const MAX_OTHER_SYMBOLS = 10;

  const exploreTool = tool(
    async ({
      target,
      type,
    }: {
      target: string;
      type?: 'symbol' | 'cluster' | 'process' | null;
    }) => {
      if (backend.isDisconnected?.()) return disconnected;
      const safeTarget = escapeCypherString(target);
      let resolvedType = type ?? null;
      let processRow: any | null = null;
      let communityRow: any | null = null;
      let symbolRow: any | null = null;
      let otherSymbolRows: any[] = [];

      const getRowValue = (row: any, idx: number, key: string) =>
        Array.isArray(row) ? row[idx] : row[key];

      if (!resolvedType || resolvedType === 'process') {
        const processQuery = `
          MATCH (p:Process)
          WHERE p.id = '${safeTarget}' OR p.label = '${safeTarget}'
          RETURN p.id AS id, p.label AS label, p.processType AS type, p.stepCount AS stepCount
          LIMIT 1
        `;
        const processRes = await executeQuery(processQuery);
        if (processRes.length > 0) {
          processRow = processRes[0];
          resolvedType = 'process';
        }
      }

      if (!resolvedType || resolvedType === 'cluster') {
        const communityQuery = `
          MATCH (c:Community)
          WHERE c.id = '${safeTarget}' OR c.label = '${safeTarget}' OR c.heuristicLabel = '${safeTarget}'
          RETURN c.id AS id, c.label AS label, c.cohesion AS cohesion, c.symbolCount AS symbolCount, c.description AS description
          LIMIT 1
        `;
        const communityRes = await executeQuery(communityQuery);
        if (communityRes.length > 0) {
          communityRow = communityRes[0];
          resolvedType = 'cluster';
        }
      }

      if (!resolvedType || resolvedType === 'symbol') {
        const symbolQuery = `
          MATCH (n)
          WHERE n.name = '${safeTarget}' OR n.id = '${safeTarget}' OR n.filePath = '${safeTarget}'
          RETURN n.id AS id, n.name AS name, n.filePath AS filePath, label(n) AS nodeType,
            CASE WHEN n.id = '${safeTarget}' THEN 0 WHEN n.id = 'File:${safeTarget}' THEN 1 ELSE 2 END AS rank
          ORDER BY rank, id
          LIMIT ${MAX_OTHER_SYMBOLS + 2}
        `;
        const symbolRes = await executeQuery(symbolQuery);
        if (symbolRes.length > 0) {
          symbolRow = symbolRes[0];
          // An id or a file path names one node. Anything else can match several.
          if (getRowValue(symbolRow, 4, 'rank') === 2) otherSymbolRows = symbolRes.slice(1);
          resolvedType = 'symbol';
        }
      }

      if (!resolvedType) {
        return `Could not find "${target}" as a symbol, cluster, or process. Try search first.`;
      }

      if (
        (resolvedType === 'process' && !processRow) ||
        (resolvedType === 'cluster' && !communityRow) ||
        (resolvedType === 'symbol' && !symbolRow)
      ) {
        return `Could not find "${target}" as a ${resolvedType}. Try search first.`;
      }

      if (resolvedType === 'process') {
        const pid = getRowValue(processRow, 0, 'id');
        const label = getRowValue(processRow, 1, 'label');
        const ptype = getRowValue(processRow, 2, 'type');
        const stepCount = getRowValue(processRow, 3, 'stepCount');

        const stepsQuery = `
          MATCH (s)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process {id: '${escapeCypherString(pid)}'})
          RETURN s.name AS name, s.filePath AS filePath, r.step AS step
          ORDER BY r.step
        `;
        const clustersQuery = `
          MATCH (c:Community)<-[:CodeRelation {type: 'MEMBER_OF'}]-(s)
          MATCH (s)-[:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process {id: '${escapeCypherString(pid)}'})
          RETURN DISTINCT c.id AS id, c.label AS label, c.description AS description
          ORDER BY c.label
          LIMIT 20
        `;

        const [steps, clusters] = await Promise.all([
          executeQuery(stepsQuery),
          executeQuery(clustersQuery),
        ]);

        const stepLines = steps.map((row: any) => {
          const name = getRowValue(row, 0, 'name');
          const filePath = getRowValue(row, 1, 'filePath');
          const step = getRowValue(row, 2, 'step');
          return `- ${step}. ${name} (${filePath || 'n/a'})`;
        });

        const clusterLines = clusters.map((row: any) => {
          const clabel = getRowValue(row, 1, 'label');
          const desc = getRowValue(row, 2, 'description');
          return `- ${clabel}${desc ? ` — ${desc}` : ''}`;
        });

        return [
          `PROCESS: ${label}`,
          `Type: ${ptype || 'n/a'}`,
          `Steps: ${stepCount ?? steps.length}`,
          ``,
          `STEPS:`,
          ...(stepLines.length > 0 ? stepLines : ['- None found']),
          ``,
          `CLUSTERS TOUCHED:`,
          ...(clusterLines.length > 0 ? clusterLines : ['- None found']),
        ].join('\n');
      }

      if (resolvedType === 'cluster') {
        const cid = getRowValue(communityRow, 0, 'id');
        const label = getRowValue(communityRow, 1, 'label');
        const cohesion = getRowValue(communityRow, 2, 'cohesion');
        const symbolCount = getRowValue(communityRow, 3, 'symbolCount');
        const description = getRowValue(communityRow, 4, 'description');

        const membersQuery = `
          MATCH (c:Community {id: '${escapeCypherString(cid)}'})<-[:CodeRelation {type: 'MEMBER_OF'}]-(m)
          RETURN m.name AS name, m.filePath AS filePath, label(m) AS nodeType
          LIMIT 50
        `;
        const processesQuery = `
          MATCH (c:Community {id: '${escapeCypherString(cid)}'})<-[:CodeRelation {type: 'MEMBER_OF'}]-(s)
          MATCH (s)-[:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
          RETURN DISTINCT p.id AS id, p.label AS label, p.stepCount AS stepCount
          ORDER BY p.stepCount DESC
          LIMIT 20
        `;

        const [members, processes] = await Promise.all([
          executeQuery(membersQuery),
          executeQuery(processesQuery),
        ]);

        const memberLines = members.map((row: any) => {
          const name = getRowValue(row, 0, 'name');
          const filePath = getRowValue(row, 1, 'filePath');
          const nodeType = getRowValue(row, 2, 'nodeType');
          return `- ${nodeType}: ${name} (${filePath || 'n/a'})`;
        });

        const processLines = processes.map((row: any) => {
          const plabel = getRowValue(row, 1, 'label');
          const steps = getRowValue(row, 2, 'stepCount');
          return `- ${plabel} (${steps} steps)`;
        });

        return [
          `CLUSTER: ${label}`,
          `Symbols: ${symbolCount ?? members.length}`,
          `Cohesion: ${cohesion !== null && cohesion !== undefined ? Number(cohesion).toFixed(2) : 'n/a'}`,
          `Description: ${description || 'n/a'}`,
          ``,
          `TOP MEMBERS:`,
          ...(memberLines.length > 0 ? memberLines : ['- None found']),
          ``,
          `PROCESSES TOUCHING THIS CLUSTER:`,
          ...(processLines.length > 0 ? processLines : ['- None found']),
        ].join('\n');
      }

      if (resolvedType === 'symbol') {
        const nodeId = getRowValue(symbolRow, 0, 'id');
        const name = getRowValue(symbolRow, 1, 'name');
        const filePath = getRowValue(symbolRow, 2, 'filePath');
        const nodeType = getRowValue(symbolRow, 3, 'nodeType');

        if (!validLabel(nodeType)) {
          return `Unknown node type "${nodeType}" for symbol "${target}".`;
        }

        // The label is quoted because Macro and Union are Cypher keywords.
        const clusterQuery = `
          MATCH (n:\`${nodeType}\` {id: '${escapeCypherString(String(nodeId))}'})
          MATCH (n)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
          RETURN c.label AS label, c.description AS description
          LIMIT 1
        `;
        const processQuery = `
          MATCH (n:\`${nodeType}\` {id: '${escapeCypherString(String(nodeId))}'})
          MATCH (n)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
          RETURN p.label AS label, r.step AS step, p.stepCount AS stepCount
          ORDER BY r.step
        `;
        const connectionsQuery = `
          MATCH (n:\`${nodeType}\` {id: '${escapeCypherString(String(nodeId))}'})
          OPTIONAL MATCH (n)-[r1:CodeRelation]->(dst)
          OPTIONAL MATCH (src)-[r2:CodeRelation]->(n)
          RETURN 
            collect(DISTINCT {id: dst.id, name: dst.name, type: r1.type, confidence: r1.confidence}) AS outgoing,
            collect(DISTINCT {id: src.id, name: src.name, type: r2.type, confidence: r2.confidence}) AS incoming
          LIMIT 1
        `;

        const [clusterRes, processRes, connRes] = await Promise.all([
          executeQuery(clusterQuery),
          executeQuery(processQuery),
          executeQuery(connectionsQuery),
        ]);

        const clusterLabel =
          clusterRes.length > 0 ? getRowValue(clusterRes[0], 0, 'label') : 'Unclustered';
        const clusterDesc =
          clusterRes.length > 0 ? getRowValue(clusterRes[0], 1, 'description') : '';

        const processLines = processRes.map((row: any) => {
          const plabel = getRowValue(row, 0, 'label');
          const step = getRowValue(row, 1, 'step');
          const stepCount = getRowValue(row, 2, 'stepCount');
          return `- ${plabel} (step ${step}/${stepCount ?? '?'})`;
        });

        const MAX_CONNECTIONS = 5; // per direction
        let connections = 'None';
        if (connRes.length > 0) {
          const row = connRes[0];
          const rawOutgoing = Array.isArray(row) ? row[0] : row.outgoing || [];
          const rawIncoming = Array.isArray(row) ? row[1] : row.incoming || [];
          const outgoing = (rawOutgoing || []).filter((c: any) => c && c.name);
          const incoming = (rawIncoming || []).filter((c: any) => c && c.name);

          const fmt = (c: any, dir: 'out' | 'in', name: string) => {
            const conf = c.confidence ? Math.round(c.confidence * 100) : 100;
            return dir === 'out'
              ? `-[${c.type} ${conf}%]-> ${name}`
              : `<-[${c.type} ${conf}%]- ${name}`;
          };
          const named = [{ id: nodeId, name }, ...outgoing, ...incoming];
          const list = (all: any[], dir: 'out' | 'in') => {
            const lines = all.slice(0, MAX_CONNECTIONS).map((c) => {
              const shared = named.some((other) => other.name === c.name && other.id !== c.id);
              return fmt(c, dir, shared ? `${c.name} (${c.id})` : c.name);
            });
            const hidden = all.length - lines.length;
            if (hidden > 0)
              lines.push(`and ${hidden} more ${dir === 'out' ? 'outgoing' : 'incoming'}`);
            return lines;
          };
          const outList = list(outgoing, 'out');
          const inList = list(incoming, 'in');
          if (outList.length || inList.length) {
            connections = [...outList, ...inList].join(', ');
          }
        }

        const otherCount = otherSymbolRows.length;
        const otherLines = otherSymbolRows
          .slice(0, MAX_OTHER_SYMBOLS)
          .map(
            (row) =>
              `- ${getRowValue(row, 3, 'nodeType')} ${getRowValue(row, 1, 'name')}: ${getRowValue(row, 0, 'id')}`,
          );
        if (otherCount > 0) {
          const count = otherCount > MAX_OTHER_SYMBOLS ? `At least ${otherCount}` : otherCount;
          otherLines.unshift(
            `⚠️ ${count} other ${otherCount === 1 ? 'match' : 'matches'} for "${target}". Explore an ID to see that one:`,
          );
          otherLines.push(``);
        }

        return [
          `SYMBOL: ${nodeType} ${name}`,
          `ID: ${nodeId}`,
          `File: ${filePath || 'n/a'}`,
          `Cluster: ${clusterLabel}${clusterDesc ? ` — ${clusterDesc}` : ''}`,
          ``,
          ...otherLines,
          `PROCESSES:`,
          ...(processLines.length > 0 ? processLines : ['- None found']),
          ``,
          `CONNECTIONS:`,
          connections,
        ].join('\n');
      }

      return `Unable to explore "${target}".`;
    },
    {
      name: 'explore',
      description:
        'Deep dive on a symbol, cluster, or process. Shows membership, participation, and connections.',
      schema: z.object({
        target: z.string().describe('Name or ID of a symbol, cluster, or process'),
        type: z
          .enum(['symbol', 'cluster', 'process'])
          .optional()
          .nullable()
          .describe('Optional target type (auto-detected if omitted)'),
      }),
    },
  );

  // ============================================================================
  // TOOL 7: IMPACT (Impact analysis)
  // ============================================================================

  // One query per level; deeper levels are not walked.
  const MAX_IMPACT_DEPTH = 3;

  const impactTool = tool(
    async ({
      target,
      direction,
      maxDepth,
      relationTypes,
      includeTests,
      minConfidence,
    }: {
      target: string;
      direction: 'upstream' | 'downstream';
      maxDepth?: number;
      relationTypes?: string[];
      includeTests?: boolean;
      minConfidence?: number;
    }) => {
      if (backend.isDisconnected?.()) return disconnected;
      const depth = Math.min(maxDepth ?? MAX_IMPACT_DEPTH, MAX_IMPACT_DEPTH);
      const showTests = includeTests ?? false; // Default: exclude test files
      const minConf = minConfidence ?? 0.7; // Default: exclude fuzzy matches (<70% confidence)

      // Test file patterns
      const isTestFile = (path: string): boolean => {
        if (!path) return false;
        const p = path.toLowerCase();
        return (
          p.includes('.test.') ||
          p.includes('.spec.') ||
          p.includes('__tests__') ||
          p.includes('__mocks__')
        );
      };

      // Default to usage-based relation types (exclude CONTAINS, DEFINES for impact analysis)
      const defaultRelTypes = ['CALLS', 'IMPORTS', 'EXTENDS', 'IMPLEMENTS'];
      const activeRelTypes =
        relationTypes && relationTypes.length > 0
          ? relationTypes.filter((t) => validRelType(t))
          : defaultRelTypes;
      if (activeRelTypes.length === 0) {
        return `No valid relation types provided. Valid types: ${(REL_TYPES as readonly string[]).join(', ')}`;
      }
      const relTypeFilter = activeRelTypes.map((t) => `'${escapeCypherString(t)}'`).join(', ');

      const directionLabel =
        direction === 'upstream'
          ? 'Files that DEPEND ON this (breakage risk)'
          : 'Dependencies this RELIES ON';

      // Try to find the target node first
      // An ID, as the other tools print it, names one node. Otherwise a target
      // with '/' is searched by filePath and any other by name.
      const isIdQuery = target.includes(':') && validLabel(target.split(':')[0]);
      const isPathQuery = !isIdQuery && target.includes('/');
      const escapedTarget = escapeCypherString(target);

      const findTargetQuery = isPathQuery
        ? `
          MATCH (n) 
          WHERE n.filePath IS NOT NULL AND n.filePath CONTAINS '${escapedTarget}'
          RETURN n.id AS id, label(n) AS nodeType, n.filePath AS filePath
          LIMIT 10
        `
        : `
          MATCH (n) 
          WHERE ${isIdQuery ? 'n.id' : 'n.name'} = '${escapedTarget}'
          RETURN n.id AS id, label(n) AS nodeType, n.filePath AS filePath, n.name AS name
          ORDER BY id
          LIMIT 10
        `;

      let targetResults;
      try {
        targetResults = await executeQuery(findTargetQuery);
      } catch (error) {
        return rateLimitMessage(error, 'Query') ?? `Error finding target "${target}": ${error}`;
      }

      if (!targetResults || targetResults.length === 0) {
        return `Could not find "${target}" in the codebase. Try using the search tool first to find the exact name.`;
      }

      // Handle multiple matches - require disambiguation
      const allPaths = targetResults
        .map((r: any) => (Array.isArray(r) ? r[2] : r.filePath))
        .filter(Boolean);

      // If multiple matches and target doesn't look like a specific path, ask for clarification
      if (targetResults.length > 1 && !target.includes('/')) {
        const ids = targetResults.map((r: any) => (Array.isArray(r) ? r[0] : r.id));
        const limitNote = ids.length >= 10 ? ' There can be more than these 10.' : '';
        return `⚠️ AMBIGUOUS TARGET: Multiple matches for "${target}" found:\n\n${ids.map((id: string, i: number) => `${i + 1}. ${id}`).join('\n')}\n\nPlease use the ID of the one you mean, e.g. impact("${ids[0]}").${limitNote}`;
      }

      // If target contains a path, pick the File node for that path. The
      // lookup above matched on `filePath CONTAINS target`, so every symbol
      // DEFINED in the file (functions, classes, ...) is also in the result
      // set and shares the same filePath — a plain "first row" pick could
      // silently analyze one arbitrary symbol while reporting a file impact.
      let targetNode = targetResults[0];
      if (target.includes('/') && targetResults.length > 1) {
        const rowType = (r: any) => (Array.isArray(r) ? r[1] : r.nodeType);
        const rowPath = (r: any): string | undefined => (Array.isArray(r) ? r[2] : r.filePath);
        const targetLower = target.toLowerCase();
        const fileRows = targetResults.filter((r: any) => rowType(r) === 'File');
        // Exact path first; suffix match only when unique among File rows.
        const exactFile = fileRows.find((r: any) => rowPath(r)?.toLowerCase() === targetLower);
        const suffixFiles = exactFile
          ? []
          : fileRows.filter((r: any) => rowPath(r)?.toLowerCase()?.endsWith(`/${targetLower}`));
        const fileMatch = exactFile ?? (suffixFiles.length === 1 ? suffixFiles[0] : undefined);
        if (suffixFiles.length > 1) {
          const paths = suffixFiles.map((r: any) => rowPath(r)).filter(Boolean) as string[];
          return `⚠️ AMBIGUOUS TARGET: Multiple files match "${target}":\n\n${paths.map((p, i) => `${i + 1}. ${p}`).join('\n')}\n\nPlease use a more specific path.`;
        }
        // LIMIT 10 is a cap. A single suffix-matching File in that page can
        // still hide another File past the limit — only exact path is safe.
        if (!exactFile && fileMatch && targetResults.length >= 10) {
          const distinctPaths = [...new Set<string>(allPaths)];
          return `⚠️ AMBIGUOUS TARGET: Could not uniquely match "${target}". Found:\n\n${distinctPaths.map((p: string, i: number) => `${i + 1}. ${p}`).join('\n')}\n\nPlease use a more specific path.`;
        }
        if (fileMatch) {
          targetNode = fileMatch;
        } else {
          const distinctPaths = [...new Set<string>(allPaths)];
          const uniquePath = distinctPaths.length === 1 ? distinctPaths[0] : undefined;
          const uniqueLower = uniquePath?.toLowerCase();
          const uniqueIsBounded =
            uniqueLower === targetLower || uniqueLower?.endsWith(`/${targetLower}`) === true;
          // LIMIT 10 is a cap, not a complete result set. One CONTAINS hit
          // that is only a filename substring (src/mylib/foo.ts vs lib/foo.ts)
          // must not be rebound as a unique File.
          if (!uniqueIsBounded || targetResults.length >= 10 || !uniquePath) {
            return `⚠️ AMBIGUOUS TARGET: Could not uniquely match "${target}". Found:\n\n${distinctPaths.map((p: string, i: number) => `${i + 1}. ${p}`).join('\n')}\n\nPlease use a more specific path.`;
          }
          targetNode = { id: `file:${uniquePath}`, nodeType: 'File', filePath: uniquePath };
        }
      }

      const targetId = Array.isArray(targetNode) ? targetNode[0] : targetNode.id;
      const targetType = Array.isArray(targetNode) ? targetNode[1] : targetNode.nodeType;
      const targetFilePath = Array.isArray(targetNode) ? targetNode[2] : targetNode.filePath;
      const targetName = Array.isArray(targetNode) ? targetNode[3] : targetNode.name;

      debugLog(
        'impact',
        `found target "${target}" -> id=${targetId}, type=${targetType}, filePath=${targetFilePath}`,
      );

      // No more multipleMatchWarning needed - we either disambiguated or returned early
      const multipleMatchWarning = '';

      // For File targets, find what calls code INSIDE the file (by filePath)
      // For code elements (Function, Class, etc.), use the direct id
      const isFileTarget = targetType === 'File';

      // Query each depth level separately (LadybugDB doesn't support list comprehensions on paths)
      // For depth 1: direct connections only
      // For depth 2+: chain multiple single-hop queries
      // Fetch one extra raw row so an exactly full page remains a complete result.
      const depthRowLimits = [300, 200, 100];
      const depthQueries: Promise<any[]>[] = [];
      const edgeConfidence = (edge: string) =>
        `(${edge}.confidence IS NULL OR ${edge}.confidence >= ${minConf})`;
      const edgeEvidence = (edge: 'r1' | 'r2') =>
        `${impactEdgePredicate(edge)} AND ${edgeConfidence(edge)}`;

      // Deeper walks start at every symbol in a target file, as the first hop does.
      // The other nodes stay outside the file: its direct neighbours are depth 1.
      const targetPattern = isFileTarget
        ? '(target)'
        : `(target {id: '${escapeCypherString(targetId)}'})`;
      const targetFile = `'${escapeCypherString(targetFilePath || target)}'`;
      // Communities and processes have no filePath, and NULL <> 'x' is not true.
      const outsideTargetFile = (node: string) =>
        `(${node}.filePath IS NULL OR ${node}.filePath <> ${targetFile})`;
      const targetScope = (others: string[]) =>
        isFileTarget
          ? [`target.filePath = ${targetFile}`, ...others.map(outsideTargetFile)].join(' AND ')
          : 'affected.id <> target.id';

      // Depth 1 query - direct connections with edge metadata
      // For File targets: find callers of any code element with matching filePath
      const d1Query =
        direction === 'upstream'
          ? isFileTarget
            ? `
            MATCH (affected)-[r:CodeRelation]->(callee)
            WHERE callee.filePath = ${targetFile}
              AND r.type IN [${relTypeFilter}]
              AND ${outsideTargetFile('affected')}
              AND ${edgeConfidence('r')}
            RETURN DISTINCT 
              affected.id AS id, 
              coalesce(affected.name, affected.label) AS name,
              label(affected) AS nodeType, 
              affected.filePath AS filePath,
              affected.startLine AS startLine,
              1 AS depth,
              r.type AS edgeType,
              r.confidence AS confidence,
              r.reason AS reason
            LIMIT ${depthRowLimits[0] + 1}
          `
            : `
            MATCH (target {id: '${escapeCypherString(targetId)}'})
            MATCH (affected)-[r:CodeRelation]->(target)
            WHERE r.type IN [${relTypeFilter}]
              AND ${edgeConfidence('r')}
            RETURN DISTINCT 
              affected.id AS id, 
              coalesce(affected.name, affected.label) AS name,
              label(affected) AS nodeType, 
              affected.filePath AS filePath,
              affected.startLine AS startLine,
              1 AS depth,
              r.type AS edgeType,
              r.confidence AS confidence,
              r.reason AS reason
            LIMIT ${depthRowLimits[0] + 1}
          `
          : isFileTarget
            ? `
            MATCH (caller)-[r:CodeRelation]->(affected)
            WHERE caller.filePath = ${targetFile}
              AND r.type IN [${relTypeFilter}]
              AND ${outsideTargetFile('affected')}
              AND ${edgeConfidence('r')}
            RETURN DISTINCT 
              affected.id AS id, 
              coalesce(affected.name, affected.label) AS name,
              label(affected) AS nodeType, 
              affected.filePath AS filePath,
              affected.startLine AS startLine,
              1 AS depth,
              r.type AS edgeType,
              r.confidence AS confidence,
              r.reason AS reason
            LIMIT ${depthRowLimits[0] + 1}
          `
            : `
            MATCH (target {id: '${escapeCypherString(targetId)}'})
            MATCH (target)-[r:CodeRelation]->(affected)
            WHERE r.type IN [${relTypeFilter}]
              AND ${edgeConfidence('r')}
            RETURN DISTINCT 
              affected.id AS id, 
              coalesce(affected.name, affected.label) AS name,
              label(affected) AS nodeType, 
              affected.filePath AS filePath,
              affected.startLine AS startLine,
              1 AS depth,
              r.type AS edgeType,
              r.confidence AS confidence,
              r.reason AS reason
            LIMIT ${depthRowLimits[0] + 1}
          `;
      debugLog('impact', `d=1 query:\n${d1Query}`);
      depthQueries.push(executeQuery(d1Query));

      // Depth 2 query - 2 hops
      if (depth >= 2) {
        const d2Query =
          direction === 'upstream'
            ? `
            MATCH ${targetPattern}
            MATCH (a)-[r1:CodeRelation]->(target)
            MATCH (affected)-[r2:CodeRelation]->(a)
            WHERE r1.type IN [${relTypeFilter}] AND r2.type IN [${relTypeFilter}]
              AND ${targetScope(['a', 'affected'])}
              AND ${edgeEvidence('r1')}
              AND ${edgeConfidence('r2')}
            RETURN DISTINCT 
              affected.id AS id, 
              coalesce(affected.name, affected.label) AS name,
              label(affected) AS nodeType, 
              affected.filePath AS filePath,
              affected.startLine AS startLine,
              2 AS depth,
              r2.type AS edgeType,
              r2.confidence AS confidence,
              r2.reason AS reason
            LIMIT ${depthRowLimits[1] + 1}
          `
            : `
            MATCH ${targetPattern}
            MATCH (target)-[r1:CodeRelation]->(a)
            MATCH (a)-[r2:CodeRelation]->(affected)
            WHERE r1.type IN [${relTypeFilter}] AND r2.type IN [${relTypeFilter}]
              AND ${targetScope(['a', 'affected'])}
              AND ${edgeEvidence('r1')}
              AND ${edgeConfidence('r2')}
            RETURN DISTINCT 
              affected.id AS id, 
              coalesce(affected.name, affected.label) AS name,
              label(affected) AS nodeType, 
              affected.filePath AS filePath,
              affected.startLine AS startLine,
              2 AS depth,
              r2.type AS edgeType,
              r2.confidence AS confidence,
              r2.reason AS reason
            LIMIT ${depthRowLimits[1] + 1}
          `;
        depthQueries.push(executeQuery(d2Query));
      }

      // Depth 3 query - 3 hops
      if (depth >= 3) {
        const d3Query =
          direction === 'upstream'
            ? `
            MATCH ${targetPattern}
            MATCH (a)-[r1:CodeRelation]->(target)
            MATCH (b)-[r2:CodeRelation]->(a)
            MATCH (affected)-[r3:CodeRelation]->(b)
            WHERE r1.type IN [${relTypeFilter}] AND r2.type IN [${relTypeFilter}] AND r3.type IN [${relTypeFilter}]
              AND ${targetScope(['a', 'b', 'affected'])} AND affected.id <> a.id
              AND ${edgeEvidence('r1')}
              AND ${edgeEvidence('r2')}
              AND ${edgeConfidence('r3')}
            RETURN DISTINCT 
              affected.id AS id, 
              coalesce(affected.name, affected.label) AS name,
              label(affected) AS nodeType, 
              affected.filePath AS filePath,
              affected.startLine AS startLine,
              3 AS depth,
              r3.type AS edgeType,
              r3.confidence AS confidence,
              r3.reason AS reason
            LIMIT ${depthRowLimits[2] + 1}
          `
            : `
            MATCH ${targetPattern}
            MATCH (target)-[r1:CodeRelation]->(a)
            MATCH (a)-[r2:CodeRelation]->(b)
            MATCH (b)-[r3:CodeRelation]->(affected)
            WHERE r1.type IN [${relTypeFilter}] AND r2.type IN [${relTypeFilter}] AND r3.type IN [${relTypeFilter}]
              AND ${targetScope(['a', 'b', 'affected'])} AND affected.id <> a.id
              AND ${edgeEvidence('r1')}
              AND ${edgeEvidence('r2')}
              AND ${edgeConfidence('r3')}
            RETURN DISTINCT 
              affected.id AS id, 
              coalesce(affected.name, affected.label) AS name,
              label(affected) AS nodeType, 
              affected.filePath AS filePath,
              affected.startLine AS startLine,
              3 AS depth,
              r3.type AS edgeType,
              r3.confidence AS confidence,
              r3.reason AS reason
            LIMIT ${depthRowLimits[2] + 1}
          `;
        depthQueries.push(executeQuery(d3Query));
      }

      // Wait for all depth queries
      const depthResults = await Promise.allSettled(depthQueries);
      const failedDepths: number[] = [];
      const cappedDepths: number[] = [];
      let omittedNameOnlyCalls = 0;
      // Counts hidden and repeated rows too: their own callers are not checked either.
      let deepestLevel = 0;

      // Combine results by depth
      interface NodeInfo {
        id: string;
        name: string;
        nodeType: string;
        filePath: string;
        startLine?: number;
        edgeType: string;
        confidence: number;
        reason: string;
      }
      const byDepth: Map<number, NodeInfo[]> = new Map();
      const seenIds = new Set<string>();

      depthResults.forEach((result, idx) => {
        const d = idx + 1;
        if (result.status === 'rejected') {
          failedDepths.push(d);
          if (import.meta.env.DEV) console.warn(`Impact d=${d} query failed:`, result.reason);
          return;
        }
        let rows = result.value;
        if (rows.length > 0) deepestLevel = d;
        const limit = depthRowLimits[idx];
        if (rows.length > limit) {
          cappedDepths.push(d);
          rows = rows.slice(0, limit);
        }
        rows.forEach((row: any) => {
          const nodeId = Array.isArray(row) ? row[0] : row.id;
          const filePath = Array.isArray(row) ? row[3] : row.filePath;

          // Skip test files if includeTests is false
          if (!showTests && isTestFile(filePath)) return;
          const edgeType = Array.isArray(row) ? row[6] : row.edgeType;
          const reason = Array.isArray(row) ? row[8] : row.reason;
          if (edgeType === 'CALLS' && reason === GLOBAL_NAME_FALLBACK_REASON) {
            omittedNameOnlyCalls++;
            return;
          }

          // Avoid duplicates (a node might appear at multiple depths)
          if (nodeId && !seenIds.has(nodeId)) {
            seenIds.add(nodeId);
            if (!byDepth.has(d)) byDepth.set(d, []);

            const info: NodeInfo = {
              id: nodeId,
              name: Array.isArray(row) ? row[1] : row.name,
              nodeType: Array.isArray(row) ? row[2] : row.nodeType,
              filePath: filePath,
              startLine: Array.isArray(row) ? row[4] : row.startLine,
              edgeType: edgeType || 'CALLS',
              confidence: (Array.isArray(row) ? row[7] : row.confidence) ?? 1.0,
              reason: reason || '',
            };
            byDepth.get(d)!.push(info);
          }
        });
      });

      const totalAffected = seenIds.size;

      const traversalNotes: string[] = [];
      if (omittedNameOnlyCalls)
        traversalNotes.push(
          `Calls omitted because only the name matched: ${omittedNameOnlyCalls}. Counts are lower bounds.`,
        );
      if (failedDepths.length)
        traversalNotes.push(
          `Failed depth queries: ${failedDepths.join(', ')}. Retry before editing.`,
        );
      if (cappedDepths.length)
        traversalNotes.push(
          `Row limit exceeded at ${cappedDepths.map((d) => 'd=' + d).join(', ')}. Counts are lower bounds.`,
        );
      if ((maxDepth ?? 0) > MAX_IMPACT_DEPTH && deepestLevel === MAX_IMPACT_DEPTH)
        traversalNotes.push(
          `Only ${MAX_IMPACT_DEPTH} levels are checked, not the requested ${maxDepth}. Counts are lower bounds.`,
        );
      const incompleteWalk = traversalNotes.length > 0;
      const traversalNote = `Incomplete traversal. ${traversalNotes.join(' ')}`;
      if (totalAffected === 0) {
        if (incompleteWalk) return `RISK: UNKNOWN\n${traversalNote}`;
        if (isFileTarget) {
          const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const targetFileName = (targetFilePath || target).split('/').pop() || target;
          const baseName = targetFileName.replace(/\.[^/.]+$/, '');
          try {
            const { results: hints } = await backendGrep(`\\b${escapeRegex(baseName)}\\b`, 15);
            const filtered = hints.filter((h) => h.filePath !== targetFilePath);

            if (filtered.length > 0) {
              const formatted = filtered
                .map((h) => `${h.filePath}:${h.line}: ${h.text}`)
                .join('\n');
              return `No ${direction} dependencies found for "${target}" (types: ${activeRelTypes.join(', ')}), but textual references were detected (graph may be incomplete):\n\n${formatted}${multipleMatchWarning}`;
            }
          } catch {
            // Grep fallback failed — continue to default message
          }
        }

        // An empty UPSTREAM walk is not evidence of disuse — it is the absence
        // of evidence. The symbol may be reached only through a reference class
        // the index does not record (a property access on a plain object, a
        // dynamic dispatch, a call from a language whose resolver is weaker
        // here). The Node/MCP path reports `risk: UNKNOWN` with a `riskNote`
        // for exactly this case; this surface answers in prose rather than an
        // enum, so it carries the same MEANING rather than the same field —
        // saying "appears to be unused" here is the identical false certainty.
        //
        // Downstream keeps its wording: no outgoing dependencies really does
        // describe the symbol itself, not a claim about the rest of the repo.
        return direction === 'upstream'
          ? `No ${direction} dependencies found for "${target}" (types: ${activeRelTypes.join(', ')}). This does NOT establish the symbol is unused — an empty caller set can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). Confirm with a text search before treating it as dead code.${multipleMatchWarning}`
          : `No ${direction} dependencies found for "${target}" (types: ${activeRelTypes.join(', ')}). This code appears to be self-contained (no outgoing dependencies).${multipleMatchWarning}`;
      }

      const depth1 = byDepth.get(1) || [];
      const depth2 = byDepth.get(2) || [];
      const depth3 = byDepth.get(3) || [];

      // Confidence buckets
      const confidenceBuckets = { high: 0, medium: 0, low: 0 };
      for (const nodes of byDepth.values()) {
        for (const n of nodes) {
          const conf = n.confidence ?? 1;
          if (conf >= 0.9) confidenceBuckets.high += 1;
          else if (conf >= 0.8) confidenceBuckets.medium += 1;
          else confidenceBuckets.low += 1;
        }
      }

      // A walk can reach a process or community itself. Enrich only the other
      // nodes and replace a matching entry by ID when we learn its symbol hits.
      const affectedProcesses = new Map<string, string>();
      const affectedClusters = new Map<string, { label: string; hits?: number }>();
      const directClusterIds = new Set<string>();
      const symbolIds: string[] = [];
      const directSymbolIds: string[] = [];
      for (const [d, nodes] of byDepth) {
        for (const n of nodes) {
          if (n.nodeType === 'Process') {
            affectedProcesses.set(n.id, `- ${n.name} (d=${d})`);
          } else if (n.nodeType === 'Community') {
            affectedClusters.set(n.id, { label: n.name });
            if (d === 1) directClusterIds.add(n.id);
          } else {
            symbolIds.push(n.id);
            if (d === 1) directSymbolIds.push(n.id);
          }
        }
      }

      const maxIdsForContext = 500;
      const trimmedIds = symbolIds.slice(0, maxIdsForContext);
      const idList = trimmedIds.map((id) => `'${escapeCypherString(id)}'`).join(', ');
      const maxMembershipRows = 20;
      let processesAtLimit = false;
      let clustersAtLimit = false;
      let processQueryFailed = false;
      let clusterQueryFailed = false;
      let clusterClassificationFailed = false;

      if (trimmedIds.length > 0) {
        const processQuery = `
          MATCH (s)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
          WHERE s.id IN [${idList}]
          RETURN p.id AS id, p.label AS label, COUNT(DISTINCT s.id) AS hits,
                 MIN(r.step) AS minStep, p.stepCount AS stepCount
          ORDER BY hits DESC
          LIMIT ${maxMembershipRows}
        `;
        const clusterQuery = `
          MATCH (s)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
          WHERE s.id IN [${idList}]
          RETURN c.id AS id, c.label AS label, COUNT(DISTINCT s.id) AS hits
          ORDER BY hits DESC
          LIMIT ${maxMembershipRows}
        `;
        const directIdList = directSymbolIds.map((id) => `'${escapeCypherString(id)}'`).join(', ');
        const directClusterQuery =
          directSymbolIds.length > 0
            ? `
          MATCH (s)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
          WHERE s.id IN [${directIdList}]
          RETURN DISTINCT c.id AS id
        `
            : '';

        const [processRes, clusterRes, directClusterRes] = await Promise.all([
          executeQuery(processQuery).catch((err) => {
            processQueryFailed = true;
            if (import.meta.env.DEV) console.warn('Impact process enrichment failed:', err);
            return [];
          }),
          executeQuery(clusterQuery).catch((err) => {
            clusterQueryFailed = true;
            if (import.meta.env.DEV) console.warn('Impact cluster enrichment failed:', err);
            return [];
          }),
          directClusterQuery
            ? executeQuery(directClusterQuery).catch((err) => {
                clusterClassificationFailed = true;
                if (import.meta.env.DEV) console.warn('Impact cluster enrichment failed:', err);
                return [];
              })
            : Promise.resolve([]),
        ]);

        directClusterRes.forEach((row: any) => {
          directClusterIds.add(Array.isArray(row) ? row[0] : row.id);
        });

        // At the query limit we can only report a lower bound, even after
        // deduplicating memberships against nodes reached by the walk.
        processesAtLimit = processRes.length >= maxMembershipRows;
        clustersAtLimit = clusterRes.length >= maxMembershipRows;
        processRes.forEach((row: any) => {
          const [id, label, hits, minStep, stepCount] = Array.isArray(row)
            ? row
            : [row.id, row.label, row.hits, row.minStep, row.stepCount];
          affectedProcesses.set(
            id,
            `- ${label} - BROKEN at step ${minStep ?? '?'} (${hits} symbols, ${stepCount ?? '?'} steps)`,
          );
        });

        clusterRes.forEach((row: any) => {
          const [id, label, hits] = Array.isArray(row) ? row : [row.id, row.label, row.hits];
          affectedClusters.set(id, { label: affectedClusters.get(id)?.label ?? label, hits });
        });
      }

      const directCount = depth1.length;
      const observedDirect = cappedDepths.includes(1) ? 'at least ' + directCount : directCount;
      const processCount = affectedProcesses.size;
      const clusterCount = affectedClusters.size;
      const enrichmentCapped = symbolIds.length > maxIdsForContext;
      const unusedAxes = unusedAxesForImpactWalk({
        isFileTarget: false,
        skipEnrichment: false,
        maxChunks: 10,
        processQueryFailed,
        moduleQueryFailed: clusterQueryFailed,
        impactedCount: totalAffected,
        enrichmentTruncated: enrichmentCapped,
      });
      const { risk, riskSharedAxes, riskScale } = scoreImpactRisk({
        direction,
        directCount,
        processCount,
        moduleCount: clusterCount,
        impactedCount: totalAffected,
        incompleteWalk,
        unusedAxes,
      });

      // ===== COMPACT TABULAR OUTPUT =====
      // The direct membership lookup can cover clusters missing from the top 20.
      const fallbackImpact = clusterClassificationFailed
        ? 'classification-unavailable'
        : 'indirect';
      const clusterLines = Array.from(affectedClusters, ([id, { label, hits }]) => {
        const impact = directClusterIds.has(id) ? 'direct' : fallbackImpact;
        const hitSummary = hits === undefined ? '' : `, ${hits} symbols`;
        return `- ${label} (${impact}${hitSummary})`;
      });
      const enrichmentLines = (rows: string[], failed: boolean) => {
        if (failed) return [...rows, '- Unavailable (enrichment query failed)'];
        return rows.length ? rows : ['- None found'];
      };
      const enrichmentCount = (count: number, failed: boolean, atLimit: boolean) => {
        if (failed && !count) return 'unavailable';
        return failed || atLimit || enrichmentCapped || incompleteWalk
          ? `at least ${count}`
          : count;
      };
      const lines: string[] = [
        `🔴 IMPACT: ${target} | ${direction} | ${incompleteWalk ? 'at least ' : ''}${totalAffected} affected`,
        `Confidence: High ${confidenceBuckets.high} | Medium ${confidenceBuckets.medium} | Low ${confidenceBuckets.low}`,
        ``,
        `AFFECTED PROCESSES:`,
        ...enrichmentLines([...affectedProcesses.values()], processQueryFailed),
        ``,
        `AFFECTED CLUSTERS:`,
        ...enrichmentLines(clusterLines, clusterQueryFailed),
        ``,
        `RISK: ${risk} (edit gate — warn on HIGH/CRITICAL)`,
        `Shared-axes: ${riskSharedAxes} (File vs symbol compare only; do not waive a HIGH risk warning)`,
        `Note: this Graph-RAG surface expands File targets to in-file symbols before enrichment, so process/cluster axes are comparable here when enrichment succeeds. MCP File impact does not.`,
        ...(riskScale.comparableAcrossKinds
          ? []
          : [
              `Note: process/module axes were unused (${riskScale.unusedAxes.map((a) => a.reason).join(', ')}).`,
            ]),
        ...(risk === 'UNKNOWN' && (processQueryFailed || clusterQueryFailed)
          ? ['Note: risk is unresolved because enrichment failed; retry before editing.']
          : []),
        ...(enrichmentCapped
          ? [`Note: process/cluster enrichment is partial (first ${maxIdsForContext} symbols).`]
          : []),
        ...(clusterClassificationFailed
          ? ['Note: direct/indirect cluster classification is unavailable.']
          : []),
        ...(incompleteWalk ? [traversalNote] : []),
        `- Direct callers: ${failedDepths.includes(1) ? 'unavailable' : observedDirect}`,
        `- Processes affected: ${enrichmentCount(processCount, processQueryFailed, processesAtLimit)}`,
        `- Clusters affected: ${enrichmentCount(clusterCount, clusterQueryFailed, clustersAtLimit)}`,
        ``,
      ];

      // Format helper: Type|Name|File:Line|EdgeType|Confidence
      const formatNode = (n: NodeInfo): string => {
        const fileName = n.filePath?.split('/').pop() || '';
        const loc = isGraphLine(n.startLine)
          ? `${fileName}:${toDisplayLine(n.startLine)}`
          : fileName;
        const confPct = Math.round((n.confidence ?? 1) * 100);
        const fuzzyMarker = confPct < 80 ? '[fuzzy]' : '';
        return `  ${n.nodeType}|${n.name}|${loc}|${n.edgeType}|${confPct}%${fuzzyMarker}`;
      };

      // Helper to get code snippet for a node (call site context)
      const getCallSiteSnippet = async (n: NodeInfo): Promise<string | null> => {
        if (!n.filePath || !isGraphLine(n.startLine)) return null;

        try {
          const content = await readFile(n.filePath);
          const lines = content.split('\n');
          if (n.startLine >= lines.length) return null;

          let snippet = lines[n.startLine].trim();
          if (snippet.length > 80) snippet = snippet.slice(0, 77) + '...';
          return snippet;
        } catch {
          return null;
        }
      };

      // Depth 1 - Critical (with call site snippets)
      if (depth1.length > 0) {
        const header =
          direction === 'upstream'
            ? `d=1 (Directly DEPEND ON ${target}):`
            : `d=1 (${target} USES these):`;
        lines.push(header);
        for (const n of depth1.slice(0, 15)) {
          lines.push(formatNode(n));
          // Add call site snippet for d=1 results
          const snippet = await getCallSiteSnippet(n);
          if (snippet) {
            lines.push(`    ↳ "${snippet}"`);
          }
        }
        if (depth1.length > 15) lines.push(`  ... +${depth1.length - 15} more`);
        lines.push(``);
      }

      // Depth 2 - High impact
      if (depth2.length > 0) {
        const header =
          direction === 'upstream'
            ? `d=2 (Indirectly DEPEND ON ${target}):`
            : `d=2 (${target} USES these indirectly):`;
        lines.push(header);
        depth2.slice(0, 15).forEach((n) => lines.push(formatNode(n)));
        if (depth2.length > 15) lines.push(`  ... +${depth2.length - 15} more`);
        lines.push(``);
      }

      // Depth 3 - Transitive
      if (depth3.length > 0) {
        lines.push(`d=3 (Deep impact/dependency):`);
        depth3.slice(0, 5).forEach((n) => lines.push(formatNode(n)));
        if (depth3.length > 5) lines.push(`  ... +${depth3.length - 5} more`);
        lines.push(``);
      }

      // Compact footer
      if (
        !incompleteWalk &&
        !enrichmentCapped &&
        !processQueryFailed &&
        !clusterQueryFailed &&
        !clusterClassificationFailed
      ) {
        lines.push(`✅ GRAPH ANALYSIS COMPLETE (trusted)`);
      }
      lines.push(
        `⚠️ Optional: grep("${(isIdQuery && targetName) || target}") for dynamic patterns`,
      );
      if (multipleMatchWarning) {
        lines.push(multipleMatchWarning);
      }
      lines.push(``);

      return lines.join('\n');
    },
    {
      name: 'impact',
      description: `Analyze the impact of changing a function, class, or file.

Use when users ask:
- "What would break if I changed X?"
- "What depends on X?"
- "Impact analysis for X"

Direction:
- upstream: Find what CALLS/IMPORTS/EXTENDS this target (what would break)
- downstream: Find what this target CALLS/IMPORTS/EXTENDS (dependencies)

Output format (compact tabular):
  Type|Name|File:Line|EdgeType|Confidence%
  
EdgeType: CALLS, IMPORTS, EXTENDS, IMPLEMENTS
Confidence: 100% = certain, <80% = fuzzy match (may be false positive)

relationTypes filter (optional):
- Default: CALLS, IMPORTS, EXTENDS, IMPLEMENTS (usage-based)
- Can add CONTAINS, DEFINES for structural analysis

Additional output sections:
- Affected processes (with step impact)
- Affected clusters (direct/indirect)
- RISK is the edit gate: warn before edits on HIGH/CRITICAL; UNKNOWN requires retry or corroboration
- Shared-axes risk compares File and symbol targets using direct/total counts only; it never waives the RISK gate
- riskScale notes unavailable process/module axes. This Graph-RAG tool expands File targets to in-file symbols; MCP File impact does not`,
      schema: z.object({
        target: z.string().describe('Name or ID of the function, class, or file to analyze'),
        direction: z
          .enum(['upstream', 'downstream'])
          .describe('upstream = what depends on this; downstream = what this depends on'),
        maxDepth: z
          .number()
          .optional()
          .nullable()
          .describe(`Max traversal depth (default: ${MAX_IMPACT_DEPTH}, max: ${MAX_IMPACT_DEPTH})`),
        relationTypes: z
          .array(z.string())
          .optional()
          .nullable()
          .describe(
            'Filter by relation types: CALLS, IMPORTS, EXTENDS, IMPLEMENTS, CONTAINS, DEFINES (default: usage-based)',
          ),
        includeTests: z
          .boolean()
          .optional()
          .nullable()
          .describe(
            'Include test files in results (default: false, excludes .test.ts, .spec.ts, __tests__)',
          ),
        minConfidence: z
          .number()
          .optional()
          .nullable()
          .describe('Minimum edge confidence 0-1 (default: 0.7, excludes fuzzy/inferred matches)'),
      }),
    },
  );

  // ============================================================================
  // RETURN ALL TOOLS
  // ============================================================================

  return [searchTool, cypherTool, grepTool, readTool, overviewTool, exploreTool, impactTool];
};
