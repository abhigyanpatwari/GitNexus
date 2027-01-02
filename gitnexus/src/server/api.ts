/**
 * HTTP API Server
 *
 * REST API for browser-based clients to query the local .gitnexus/ index.
 * Also hosts the MCP server over StreamableHTTP for remote AI tool access.
 *
 * Security: binds to localhost by default (use --host to override).
 * CORS is restricted to localhost, private/LAN networks, and the deployed site.
 */

import {
  IndexLockTimeoutError,
  requireExclusiveIndexLock,
  sweepStagingArtifacts,
  type IndexLockHandle,
} from '../storage/index-lock.js';
import { acquireAnalysisSlotLock } from '../storage/analysis-slot-lock.js';
import { registerServeListener } from '../core/analysis-publication.js';
import { ensurePrivateSharedGraph } from '../core/shared-store-analyze.js';
import { resolveGraphPath, storeRootOfCheckoutSlot } from '../storage/shared-store.js';
import { readEmbeddingJobProgress } from '../storage/embedding-job-progress.js';
import {
  deferredFailure,
  metadataMatchesGraph,
  selectVectorGeneration,
} from '../storage/vector-generation.js';
import { getExactScanLimit } from '../core/platform/capabilities.js';
import { readIndexCapabilities } from '../storage/index-capabilities.js';
import {
  reclaimAfterSlotRemoval,
  removeCheckoutStorage,
} from '../storage/shared-store-lifecycle.js';
import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs/promises';
import { createHash } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import {
  canonicalizePath,
  cloneDirBelongsToEntry,
  moveRegisteredCheckout,
  loadMeta,
  listRegisteredRepos,
  registryPathEquals,
  type RegistryEntry,
} from '../storage/repo-manager.js';
import {
  inspectRegisteredStorage,
  requireDeletableStoragePath,
  requireRegisteredStoragePath,
  STATUS_STORAGE_REQUIREMENTS,
  StorageDeletionError,
  StorageRequirementError,
} from '../storage/storage-resolver.js';
import { INDEX_METADATA_FILE, LBUG_DIRECTORY } from '../storage/storage-constants.js';
import {
  executeQuery,
  executePrepared,
  streamQuery,
  closeLbug,
  closeReaderAfterAnalysis,
  drainAnalysisNativeResources,
  retainedSwapForRecovery,
  withLbugDb,
  withRetainedReader,
  withRepositoryRemoval,
  readerMatchesPublication,
  type ReaderOwner,
  isReadOnlyDbError,
} from '../core/lbug/lbug-adapter.js';
import { assertReadOnlyFtsCrashSafe } from '../core/lbug/sidecar-recovery.js';
import { isValidQueryParams } from '../core/lbug/query-params.js';
import { NODE_TABLES, type GraphNode, type GraphRelationship } from 'gitnexus-shared';
import { searchFTSFromLbug } from '../core/search/bm25-index.js';
import { hybridSearch } from '../core/search/hybrid-search.js';
import {
  SEMANTIC_METADATA_WARNING,
  type SemanticSearchDiagnostics,
} from '../core/search/search-errors.js';
import { ftsDegradedWarning, redactPaths } from '../core/search/fts-indexes.js';
import {
  checkoutIsDirectory,
  contentRetentionFromMeta,
  isFullSourceAvailable,
} from '../core/content-retention.js';
import { getFtsDisabledReason, type FtsDisabledReason } from '../core/search/fts-policy.js';
import { BranchNotIndexedError, LocalBackend } from '../mcp/local/local-backend.js';
import { installServeMcpAuth, mountMCPEndpoints } from './mcp-http.js';
import { fileURLToPath } from 'url';
import { isTerminalJobStatus, JobManager } from './analyze-job.js';
import { mountSSEProgress } from './sse-progress.js';
import { projectAnalysisPhaseProgress } from '../core/analysis-progress.js';
import type { AnalysisEmbeddingPhaseOptions } from '../core/analysis-embedding-phase.js';
import { assertString, BadRequestError, createRouteLimiter } from './validation.js';
import { parseGrepQuery, GREP_TIME_BUDGET_MS } from './grep-params.js';
import { runGrepScanInWorker } from './grep-scan.js';
import {
  analyzeCloneOptions,
  extractWebRepoName,
  getCloneDir,
  cloneOrPull,
  warnIfInsecureAzureConfig,
  GITHUB_TOKEN_HOSTS,
} from '../core/git-clone.js';
import { createAnalyzeUploadHandler } from './analyze-upload.js';
import { checkStalenessAsync } from '../core/git-staleness.js';
import { projectRepoDetail, projectRepoListEntry, resolveLastCommit } from './repo-projection.js';
// Shared with the CLI's `--branch` (via the analyze-config wrapper) so both
// entry points accept the same refs. Imported from core — not cli/ — so
// createServer does not close a cycle with cli/serve.ts.
import { InvalidBranchError, validateBranchName } from '../core/git-ref.js';
import {
  assertServeAuthForPublicOrigin,
  createPublicOriginMatcher,
  createWriteOriginGuard,
  logOriginPolicy,
  PUBLIC_ORIGIN_ENV,
  resolveTrustProxy,
  TRUST_PROXY_ENV,
  warnIfRateLimitKeysCollapse,
} from './middleware.js';
import { createLaunchAnalysisWorker } from './analyze-launch.js';
import { UPLOAD_ROOT } from './upload-paths.js';
import { sweepStaleUploads } from './upload-sweep.js';
import { isRfc1918PrivateIpv4 } from './private-ip.js';
import { logger, flushLoggerSync } from '../core/logger.js';
import {
  bindServeUpdateControllerLifecycle,
  buildServerInfo,
  createServeUpdateController,
} from './update-controller.js';
import { buildOpsSnapshot, isGitNexusVercelOrigin, serializeOpsJob } from './ops-snapshot.js';

export {
  bindServeUpdateControllerLifecycle,
  buildServerInfo,
  createServeUpdateController,
  type ServerInfoResponse,
  type ServeUpdateController,
} from './update-controller.js';

/**
 * Response headers cross-origin browser clients may read. The query
 * readiness probe honors Retry-After before re-probing a rate-limited
 * route, and RateLimit(-Policy) describes the budget; without
 * exposedHeaders the browser hides all three (#4612). Exported so tests
 * exercise the production value instead of a hard-coded copy.
 */
export const CORS_EXPOSED_HEADERS = ['Retry-After', 'RateLimit', 'RateLimit-Policy'];

/**
 * Determine whether an HTTP Origin header value is allowed by CORS policy.
 *
 * Permitted origins:
 * - No origin (non-browser requests such as curl or server-to-server calls)
 * - http://localhost:<port> — local development
 * - http://127.0.0.1:<port> — loopback alias
 * - RFC 1918 private/LAN networks (any port):
 *     10.0.0.0/8      → 10.x.x.x
 *     172.16.0.0/12   → 172.16.x.x – 172.31.x.x
 *     192.168.0.0/16  → 192.168.x.x
 * - https://gitnexus.vercel.app and https://gitnexus-web.vercel.app —
 *   first-party GitNexus web UI production hosts (ops dashboard included).
 *   Preview hosts cannot set GITNEXUS_PUBLIC_ORIGIN until serve auth exists
 *   (`assertServeAuthForPublicOrigin` refuses to start). Reach them through a
 *   proxy that authenticates, or bind loopback.
 * - the origin named by GITNEXUS_PUBLIC_ORIGIN, when set — matched on hostname
 *   always, and on scheme and port when the configured value carries them
 *
 * @param origin - The value of the HTTP `Origin` request header, or `undefined`
 *                 when the header is absent (non-browser request).
 * @returns `true` if the origin is allowed, `false` otherwise.
 */
export const isAllowedOrigin = (origin: string | undefined): boolean => {
  if (origin === undefined) {
    // Non-browser requests (curl, server-to-server) have no Origin header
    return true;
  }

  if (
    origin.startsWith('http://localhost:') ||
    origin === 'http://localhost' ||
    origin.startsWith('http://127.0.0.1:') ||
    origin === 'http://127.0.0.1' ||
    origin.startsWith('http://[::1]:') ||
    origin === 'http://[::1]' ||
    isGitNexusVercelOrigin(origin)
  ) {
    return true;
  }

  // RFC 1918 private network ranges — allow any port on these hosts.
  // We parse the hostname out of the origin URL and check against each range.
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    // Malformed origin — reject
    return false;
  }

  // Only allow HTTP(S) origins — reject ftp://, file://, etc.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  // The matcher is rebuilt per call, so changing the env var takes effect
  // without a restart. The write guard in middleware.ts snapshots it instead.
  if (createPublicOriginMatcher(process.env[PUBLIC_ORIGIN_ENV])?.matches(parsed)) return true;

  return isRfc1918PrivateIpv4(parsed.hostname);
};

type GraphStreamRecord =
  | { type: 'node'; data: GraphNode }
  | { type: 'relationship'; data: GraphRelationship }
  | { type: 'error'; error: string };

export class ClientDisconnectedError extends Error {
  constructor() {
    super('Client disconnected during graph stream');
    this.name = 'ClientDisconnectedError';
  }
}

export const isIgnorableGraphQueryError = (err: unknown): boolean => {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.includes('does not exist') ||
    message.includes('not found') ||
    message.includes('No table named')
  );
};

export const SPA_FALLBACK_REGEX = /^(?!\/api(?:\/|$))(?!.*\.\w{1,10}$).*/;

export const resolveWebDistDir = async (
  primaryDir: string,
  fallbackDir: string,
): Promise<string | null> => {
  const envDir = process.env.GITNEXUS_WEB_DIST;
  const dirs = envDir ? [envDir, primaryDir, fallbackDir] : [primaryDir, fallbackDir];
  for (const dir of dirs) {
    try {
      await fs.access(path.join(dir, 'index.html'));
      return dir;
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        logger.warn({ err: err.message }, `[serve] could not access web UI dir ${dir}:`);
      }
    }
  }
  return null;
};

export const landingPageHtml = (): string => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>GitNexus</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:Outfit,system-ui,-apple-system,sans-serif;background:#06060a;color:#e4e4ed;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1.5rem}
.card{background:#101018;border:1px solid #2a2a3a;border-radius:0.75rem;padding:2rem;max-width:480px;width:100%}
.logo{font-size:1.5rem;font-weight:700;color:#e4e4ed;letter-spacing:-0.02em;margin-bottom:0.25rem}
.subtitle{font-size:0.875rem;color:#8888a0;margin-bottom:1.5rem}
.section-title{font-size:0.75rem;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;color:#5a5a70;margin-bottom:0.75rem}
.endpoint{margin:0.25rem 0;font-size:0.875rem}
.endpoint a{color:#7c3aed;text-decoration:none}
.endpoint a:hover{text-decoration:underline}
.endpoint code{background:#16161f;padding:0.15em 0.4em;border-radius:0.25rem;font-size:0.8rem;color:#8888a0}
.divider{height:1px;background:#1e1e2a;margin:1.25rem 0}
.terminal{background:#0a0a10;border:1px solid #1e1e2a;border-radius:0.5rem;padding:0.75rem 1rem;font-family:'SF Mono',SFMono-Regular,Consolas,'Liberation Mono',Menlo,monospace;font-size:0.8rem;color:#8888a0;margin-bottom:1rem;overflow-x:auto}
.terminal .prompt{color:#7c3aed;user-select:none}
.terminal .cmd{color:#e4e4ed}
.link-row{display:flex;align-items:center;gap:0.5rem;font-size:0.875rem;margin-top:0.5rem}
.link-row svg{flex-shrink:0}
a.ext{color:#7c3aed;text-decoration:none;display:inline-flex;align-items:center;gap:0.25rem}
a.ext:hover{text-decoration:underline}
</style>
</head>
<body>
<div class="card">
  <div class="logo">GitNexus</div>
  <div class="subtitle">API server is running</div>
  <div class="section-title">Endpoints</div>
  <p class="endpoint"><a href="/api/info">/api/info</a> <span style="color:#5a5a70">— Server version &amp; context</span></p>
  <p class="endpoint"><a href="/api/repos">/api/repos</a> <span style="color:#5a5a70">— Indexed repositories</span></p>
  <p class="endpoint"><code>/api/health</code> <span style="color:#5a5a70">— Docker/orchestrator healthcheck</span></p>
  <p class="endpoint"><code>/api/heartbeat</code> <span style="color:#5a5a70">— SSE heartbeat</span></p>
  <p class="endpoint"><code>/api/graph</code> <code>/api/query</code> <code>/api/search</code> <span style="color:#5a5a70">— Data</span></p>
  <p class="endpoint"><code>/api/mcp</code> <span style="color:#5a5a70">— MCP over StreamableHTTP</span></p>
  <div class="divider"></div>
  <div class="section-title">Web UI not found</div>
  <div class="terminal"><span class="prompt">$ </span><span class="cmd">cd gitnexus-web &amp;&amp; npm run build</span></div>
  <div class="link-row">
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#7c3aed" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
    <a class="ext" href="https://gitnexus.vercel.app" target="_blank" rel="noopener noreferrer">gitnexus.vercel.app</a>
    <span style="color:#5a5a70">— connects to this server</span>
  </div>
</div>
</body>
</html>`;

export const staticCacheControlSetHeaders = (res: express.Response, filePath: string): void => {
  if (filePath.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-cache');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  }
};

export const registerWebUI = (app: express.Express, staticDir: string | null): void => {
  if (staticDir) {
    app.use(
      express.static(staticDir, {
        setHeaders: staticCacheControlSetHeaders,
      }),
    );
    // ⚠ This must remain the LAST route before the global error handler.
    // The regex excludes /api paths AND paths with file extensions (.js, .css, etc.)
    // so missing assets get real 404s instead of the SPA HTML.
    // Adding routes below this will be unreachable for non-API, non-asset paths.
    // Rate-limited (CodeQL js/missing-rate-limiting): the SPA fallback
    // serves a constant index.html, but the FS access from a route handler
    // is enough to trip the analyzer. The limit is generous (300 rpm/IP =
    // 5 req/s sustained) so that multi-tab browser navigation, prefetch,
    // and service-worker revalidation do not produce 429s for legitimate
    // SPA users. At this rate, real browser navigation is extremely
    // unlikely to hit the limit in practice, so the cosmetic issue of
    // JSON-on-429 to a browser is a low-likelihood path. Content
    // negotiation on the 429 (returning the SPA shell to HTML clients
    // instead of `{ error: '...' }`) would require swapping
    // express-rate-limit's `message` for a `handler` function and is
    // deferred to keep this PR focused on closing the CodeQL alert.
    app.get(SPA_FALLBACK_REGEX, createRouteLimiter({ limit: 300 }), (_req, res) => {
      res.sendFile(path.join(staticDir, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.type('html').send(landingPageHtml());
    });
  }
};

const ensureStreamIsWritable = (res: express.Response, signal?: AbortSignal): void => {
  if (signal?.aborted || res.destroyed || res.writableEnded) {
    throw new ClientDisconnectedError();
  }
};

const waitForDrain = async (res: express.Response, signal?: AbortSignal): Promise<void> => {
  ensureStreamIsWritable(res, signal);

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };

    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new ClientDisconnectedError());
    };
    const onAbort = () => {
      cleanup();
      reject(new ClientDisconnectedError());
    };

    res.once('drain', onDrain);
    res.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });

    if (signal?.aborted || res.destroyed || res.writableEnded) {
      onAbort();
    }
  });

  ensureStreamIsWritable(res, signal);
};

const isClientDisconnectWriteError = (err: unknown): boolean => {
  if (!(err instanceof Error)) return false;
  return (
    (err as NodeJS.ErrnoException).code === 'ERR_STREAM_DESTROYED' ||
    (err as NodeJS.ErrnoException).code === 'EPIPE' ||
    (err as NodeJS.ErrnoException).code === 'ECONNRESET' ||
    err.message.includes('write after end')
  );
};

export const writeNdjsonRecord = async (
  res: express.Response,
  record: GraphStreamRecord,
  signal?: AbortSignal,
): Promise<void> => {
  ensureStreamIsWritable(res, signal);

  try {
    const canContinue = res.write(JSON.stringify(record) + '\n');
    if (!canContinue) {
      await waitForDrain(res, signal);
    }
  } catch (err) {
    if (isClientDisconnectWriteError(err)) {
      throw new ClientDisconnectedError();
    }
    throw err;
  }
};

const ROUTE_NODE_CORE_PROJECTION =
  'n.id AS id, n.name AS name, n.filePath AS filePath, ' +
  'n.responseKeys AS responseKeys, n.errorKeys AS errorKeys, n.middleware AS middleware';

const LEGACY_ROUTE_NODE_QUERY = `MATCH (n:\`Route\`) RETURN ${ROUTE_NODE_CORE_PROJECTION}`;

const isMissingRouteRuntimePropertyError = (err: unknown): boolean => {
  const message = err instanceof Error ? err.message : String(err);
  const mentionsRuntimeProperty = ['runtimeConfirmed', 'runtimeSource', 'runtimeStatus'].some(
    (property) => message.includes(property),
  );

  return (
    mentionsRuntimeProperty &&
    (/cannot find property/i.test(message) ||
      /property .* does not exist/i.test(message) ||
      /property .* not found/i.test(message))
  );
};

export const buildGraph = async (
  includeContent = false,
): Promise<{ nodes: GraphNode[]; relationships: GraphRelationship[] }> => {
  const nodes: GraphNode[] = [];
  for (const table of NODE_TABLES) {
    try {
      const rows = await executeQuery(getNodeQuery(table, includeContent));
      for (const row of rows) {
        nodes.push(mapGraphNodeRow(table, row, includeContent));
      }
    } catch (err) {
      if (table === 'Route' && isMissingRouteRuntimePropertyError(err)) {
        const rows = await executeQuery(LEGACY_ROUTE_NODE_QUERY);
        for (const row of rows) {
          nodes.push(mapGraphNodeRow(table, row, includeContent));
        }
        continue;
      }
      if (!isIgnorableGraphQueryError(err)) {
        throw err;
      }
    }
  }

  const relationships: GraphRelationship[] = [];
  const relRows = await executeQuery(GRAPH_RELATIONSHIP_QUERY);
  for (const row of relRows) {
    relationships.push(mapGraphRelationshipRow(row));
  }

  return { nodes, relationships };
};

const GRAPH_RELATIONSHIP_QUERY =
  `MATCH (a)-[r:CodeRelation]->(b) RETURN a.id AS sourceId, b.id AS targetId, ` +
  `r.type AS type, r.confidence AS confidence, r.reason AS reason, r.step AS step`;

const quoteNodeTable = (table: string): string => `\`${table.replace(/`/g, '``')}\``;

interface SearchHitDetails {
  symbol: { label: string; name?: string; startLine?: number; endLine?: number };
  connections?: { outgoing: unknown[]; incoming: unknown[] };
  cluster?: string;
  processes?: { id: string; label: string; step?: number; stepCount?: number }[];
}

/**
 * What the graph knows about the nodes on one page of search results.
 *
 * All queries wait for the same connection lock, so the nodes are read in one set of
 * queries per label and not one per node. A query that fails leaves out its part only.
 */
export const loadSearchHitDetails = async (
  nodeIds: readonly string[],
): Promise<Map<string, SearchHitDetails>> => {
  const details = new Map<string, SearchHitDetails>();
  const idsByLabel = new Map<string, string[]>();
  for (const nodeId of nodeIds) {
    const label = nodeId.split(':')[0];
    // The label goes into the query text, so it must be a known table.
    if (details.has(nodeId) || !(NODE_TABLES as readonly string[]).includes(label)) continue;
    details.set(nodeId, { symbol: { label } });
    idsByLabel.set(label, [...(idsByLabel.get(label) ?? []), nodeId]);
  }

  const loadLabel = async ([label, nids]: [string, string[]]): Promise<void> => {
    const read = async (query: string) => {
      const cypher = `MATCH (n:${quoteNodeTable(label)}) WHERE n.id IN $nids ${query}`;
      const rows = await executePrepared(cypher, { nids }).catch(() => []);
      return rows.filter(({ nid }) => details.has(nid));
    };
    // The File and Route tables have no line columns.
    const lines = ['File', 'Route'].includes(label)
      ? ''
      : ', n.startLine AS startLine, n.endLine AS endLine';
    // A route is the entry point of its processes and not one of their steps.
    const processEdge = label === 'Route' ? 'ENTRY_POINT_OF' : 'STEP_IN_PROCESS';

    const [symbols, connections, clusters, processes] = await Promise.all([
      read(`RETURN n.id AS nid, n.name AS name${lines}`),
      read(`
        OPTIONAL MATCH (n)-[r1:CodeRelation]->(dst)
        WITH n, collect(DISTINCT {name: dst.name, type: r1.type, confidence: r1.confidence}) AS outgoing
        OPTIONAL MATCH (src)-[r2:CodeRelation]->(n)
        RETURN n.id AS nid, outgoing,
          collect(DISTINCT {name: src.name, type: r2.type, confidence: r2.confidence}) AS incoming
      `),
      read(`
        MATCH (n)-[:CodeRelation {type: 'MEMBER_OF'}]->(c:Community)
        RETURN n.id AS nid, c.label AS label
        ORDER BY c.id
      `),
      read(`
        MATCH (n)-[rel:CodeRelation {type: '${processEdge}'}]->(p:Process)
        RETURN n.id AS nid, p.id AS id, p.label AS label, rel.step AS step, p.stepCount AS stepCount
        ORDER BY step, id
      `),
    ]);

    for (const { nid, ...symbol } of symbols) Object.assign(details.get(nid)!.symbol, symbol);
    for (const { nid, outgoing, incoming } of connections) {
      const firstNamed = (refs: { name?: string }[]) => refs.filter((ref) => ref?.name).slice(0, 5);
      details.get(nid)!.connections = {
        outgoing: firstNamed(outgoing),
        incoming: firstNamed(incoming),
      };
    }
    for (const { nid, label: cluster } of clusters) details.get(nid)!.cluster ??= cluster;
    for (const { nid, ...process } of processes) {
      if (!process.id || !process.label) continue;
      const hit = details.get(nid)!;
      hit.processes ??= [];
      hit.processes.push(process);
    }
  };
  await Promise.all([...idsByLabel].map(loadLabel));
  return details;
};

export const getNodeQuery = (table: string, includeContent: boolean): string => {
  const tableLabel = quoteNodeTable(table);

  if (table === 'BasicBlock') {
    // Taint/PDG substrate (issue #2080) — BasicBlock has no name/content
    // columns. Project only its declared columns: a default `n.name`
    // projection raises a Ladybug "Cannot find property name" binder error
    // (not matched by isIgnorableGraphQueryError), which would 500 the graph
    // endpoint the moment BasicBlock joins NODE_TABLES, even on an empty table.
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine, n.text AS text`;
  }
  if (table === 'File') {
    return includeContent
      ? `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.content AS content`
      : `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath`;
  }
  if (table === 'Folder') {
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath`;
  }
  if (table === 'Community') {
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.label AS label, n.heuristicLabel AS heuristicLabel, n.cohesion AS cohesion, n.symbolCount AS symbolCount`;
  }
  if (table === 'Process') {
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.label AS label, n.heuristicLabel AS heuristicLabel, n.processType AS processType, n.stepCount AS stepCount, n.communities AS communities, n.entryPointId AS entryPointId, n.terminalId AS terminalId`;
  }
  if (table === 'Route') {
    return `MATCH (n:${tableLabel}) RETURN ${ROUTE_NODE_CORE_PROJECTION}, n.runtimeConfirmed AS runtimeConfirmed, n.runtimeSource AS runtimeSource, n.runtimeStatus AS runtimeStatus`;
  }
  if (table === 'Tool') {
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.description AS description`;
  }
  if (table === 'Destination') {
    return `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine, n.address AS address, n.broker AS broker, n.resolution AS resolution, n.configKey AS configKey, n.configDefault AS configDefault`;
  }
  return includeContent
    ? `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine, n.content AS content`
    : `MATCH (n:${tableLabel}) RETURN n.id AS id, n.name AS name, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine`;
};

const mapGraphNodeRow = (table: string, row: any, includeContent: boolean): GraphNode => ({
  id: row.id ?? row[0],
  label: table as GraphNode['label'],
  properties: {
    // `?? ''` keeps NodeProperties.name a `string` even for label rows that
    // project no name/label column (BasicBlock — taint/PDG substrate #2080).
    // Without it, BasicBlock rows carry name:undefined (masked by the cast
    // below) and the web layer (Header search, circles/tree layout) derefs
    // `.name` unguarded → TypeError once M1 emits blocks. `row.text` gives a
    // BasicBlock a sensible fallback name before the empty-string floor.
    name: row.name ?? row.label ?? row.text ?? row[1] ?? '',
    filePath: row.filePath ?? row[2],
    startLine: row.startLine,
    endLine: row.endLine,
    text: row.text,
    content: includeContent ? row.content : undefined,
    responseKeys: row.responseKeys,
    errorKeys: row.errorKeys,
    middleware: row.middleware,
    // Normalize legacy Route projections to the modern contract. Source is
    // provenance; only runtimeConfirmed === true is authoritative.
    runtimeConfirmed: table === 'Route' ? (row.runtimeConfirmed ?? false) : undefined,
    runtimeSource: table === 'Route' ? row.runtimeSource : undefined,
    runtimeStatus: table === 'Route' ? row.runtimeStatus : undefined,
    // The Destination overlay written by `pipeline-phases/spring-destinations.ts`.
    // Gated on the label for the same reason as the Route columns above: no
    // other node query projects them, so an ungated read would put a key on
    // every node in the graph.
    //
    // `?? undefined` is not decoration. LadybugDB returns NULL columns as
    // `null`, and `address` is the cross-repository JOIN KEY that a destination
    // carries ONLY when it resolved. Passing the `null` straight through would
    // serialize `"address": null` for every unresolved destination, turning an
    // ABSENT property — which cannot match anything — into a PRESENT one that
    // every other unresolved destination shares. That is the false connection
    // the keying rule exists to prevent, reintroduced at the API boundary, so
    // the null is normalized back to absent for all five columns alike.
    address: table === 'Destination' ? (row.address ?? undefined) : undefined,
    broker: table === 'Destination' ? (row.broker ?? undefined) : undefined,
    resolution: table === 'Destination' ? (row.resolution ?? undefined) : undefined,
    configKey: table === 'Destination' ? (row.configKey ?? undefined) : undefined,
    configDefault: table === 'Destination' ? (row.configDefault ?? undefined) : undefined,
    heuristicLabel: row.heuristicLabel,
    cohesion: row.cohesion,
    symbolCount: row.symbolCount,
    description: row.description,
    processType: row.processType,
    stepCount: row.stepCount,
    communities: row.communities,
    entryPointId: row.entryPointId,
    terminalId: row.terminalId,
  } as GraphNode['properties'],
});

const mapGraphRelationshipRow = (row: any): GraphRelationship => ({
  id: `${row.sourceId}_${row.type}_${row.targetId}`,
  type: row.type,
  sourceId: row.sourceId,
  targetId: row.targetId,
  confidence: row.confidence,
  reason: row.reason ?? '',
  step: row.step,
});

export const streamGraphNdjson = async (
  res: express.Response,
  includeContent = false,
  signal?: AbortSignal,
): Promise<void> => {
  for (const table of NODE_TABLES) {
    try {
      await streamQuery(getNodeQuery(table, includeContent), async (row) => {
        await writeNdjsonRecord(
          res,
          {
            type: 'node',
            data: mapGraphNodeRow(table, row, includeContent),
          },
          signal,
        );
      });
    } catch (err) {
      if (table === 'Route' && isMissingRouteRuntimePropertyError(err)) {
        await streamQuery(LEGACY_ROUTE_NODE_QUERY, async (row) => {
          await writeNdjsonRecord(
            res,
            {
              type: 'node',
              data: mapGraphNodeRow(table, row, includeContent),
            },
            signal,
          );
        });
        continue;
      }
      if (!isIgnorableGraphQueryError(err)) {
        throw err;
      }
    }
  }

  await streamQuery(GRAPH_RELATIONSHIP_QUERY, async (row) => {
    await writeNdjsonRecord(
      res,
      {
        type: 'relationship',
        data: mapGraphRelationshipRow(row),
      },
      signal,
    );
  });
};

const httpErrorBody = (err: any, fallback: string): { error: string; code?: string } => {
  const body: { error: string; code?: string } = { error: err.message || fallback };
  if (typeof err?.code === 'string') body.code = err.code;
  return body;
};

const statusFromError = (err: any): number => {
  // Validation helpers throw BadRequestError / ForbiddenError with a typed
  // .status field — honor it before falling back to message-string matching.
  if (err instanceof BadRequestError) return err.status;
  const msg = String(err?.message ?? '');
  if (msg.includes('No indexed repositories') || msg.includes('not found')) return 404;
  if (msg.includes('Multiple repositories')) return 400;
  return 500;
};

// Same-named local repositories must never trigger cleanup of a managed clone.
const managedCheckoutPath = (entry: Pick<RegistryEntry, 'name' | 'path'>): string | undefined => {
  const resolved = path.resolve(entry.path);
  if (resolved.startsWith(UPLOAD_ROOT + path.sep)) return resolved;
  try {
    const clone = getCloneDir(entry.name);
    return cloneDirBelongsToEntry(clone, entry.path) ? clone : undefined;
  } catch {
    // A local registration can have a name that is invalid for clones.
    return undefined;
  }
};

const snapshotManagedCheckout = (directory: string) =>
  fs.lstat(directory, { bigint: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  });

// A partial retirement can leave just the old checkout's debris after
// external storage is gone. Only this registration's placeholder may be
// retried, never a newly populated checkout or a link to another location.
async function verifyPendingRetirement(directory: string, pendingName: string) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return entries.length === 1 && entries[0].name === pendingName && entries[0].isDirectory();
}

// Storage validation and reader shutdown can both yield to another deletion.
// A failed restore can leave the registration intact but a new checkout at its path.
const pinManagedCheckout = async (entry: RegistryEntry) => {
  const directory = managedCheckoutPath(entry);
  if (!directory) return undefined;
  // A failed restore can leave a successor at the original path before a
  // second request even samples it. Keep the retained tree discoverable for
  // this registration, including after a restart or from a second server.
  const key = createHash('sha256')
    .update(
      JSON.stringify([directory, entry.name, entry.storagePath, entry.indexedAt, entry.lastCommit]),
    )
    .digest('hex')
    .slice(0, 24);
  const retired = path.join(path.dirname(directory), '.gitnexus-remove-' + key, 'checkout');
  const pendingName = '.gitnexus-remove-pending-' + key;
  let externalRemoved = false;
  const original = await snapshotManagedCheckout(directory);
  const resumePendingExternal = async () => {
    if (!original?.isDirectory() || (await snapshotManagedCheckout(entry.storagePath)))
      return false;
    externalRemoved = await verifyPendingRetirement(directory, pendingName);
    return externalRemoved;
  };
  // On POSIX pin the inode until removal finishes. A directory rename or
  // reserving its index can change birthtime when it falls back to ctime.
  const pin =
    process.platform !== 'win32' && original?.isDirectory()
      ? await fs.open(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
      : undefined;
  const verify = async (location = directory) => {
    if (location === directory && (await snapshotManagedCheckout(retired))) {
      throw new Error(
        'Previous checkout removal needs recovery. Check the retained checkout at ' + retired + '.',
      );
    }
    const actual = await snapshotManagedCheckout(location);
    if (
      actual?.dev !== original?.dev ||
      actual?.ino !== original?.ino ||
      (externalRemoved && !(await verifyPendingRetirement(location, pendingName)))
    ) {
      throw new Error('Managed checkout changed during removal. Retry the delete.');
    }
  };
  return {
    directory,
    entry,
    present: !!original,
    resumePendingExternal,
    get externalRemoved() {
      return externalRemoved;
    },
    close: () => pin?.close(),
    verify,
    retire: (
      verifySlot: (location: string) => Promise<void>,
      removeExternal?: () => Promise<void>,
    ) =>
      retireManagedCheckout(
        entry,
        directory,
        retired,
        pendingName,
        async (location = directory) => {
          await verify(location);
          await verifySlot(location);
        },
        removeExternal,
      ),
  };
};

// Move the checkout while its index is reserved. A subsequent analysis at
// the original path must never be reached by the recursive removal.
const retireManagedCheckout = async (
  entry: RegistryEntry,
  directory: string,
  retired: string,
  pendingName: string,
  verify: (location?: string) => Promise<void>,
  removeExternal?: () => Promise<void>,
): Promise<void> => {
  const staging = path.dirname(retired);
  try {
    await fs.mkdir(staging, { mode: 0o700 });
  } catch (error) {
    // A previous process can stop after mkdir but before moving the checkout.
    // Never adopt a link or a directory containing recovery data.
    if (
      (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
      !(await fs.lstat(staging)).isDirectory() ||
      (await fs.readdir(staging)).length !== 0
    )
      throw error;
  }
  try {
    await moveRegisteredCheckout(entry, directory, retired, verify);
    // Check what was actually moved in case another process swapped paths
    // during the rename. Keep the move reversible while removing a flat index.
    try {
      await verify(retired);
      await removeExternal?.();
    } catch (error) {
      try {
        await moveRegisteredCheckout(entry, directory, retired, 'restore');
      } catch (restoreError) {
        throw new Error(`Could not restore the checkout retained at ${retired}.`, {
          cause: new AggregateError(
            [error, restoreError],
            'Checkout removal and restoration both failed.',
          ),
        });
      }
      throw error;
    }
    try {
      await fs.rm(retired, { recursive: true, force: true });
    } catch (error) {
      // A retry must find the debris without ever opening a partial index.
      // Do not place anything inside a replacement checkout.
      try {
        await fs.mkdir(directory, { mode: 0o700 });
        await fs.rename(retired, path.join(directory, pendingName));
      } catch {
        throw new Error(`Could not finish removing the retired checkout at ${retired}.`, {
          cause: error,
        });
      }
      throw new Error('Checkout cleanup was interrupted. Retry the delete.', { cause: error });
    }
  } finally {
    // Only an empty staging directory is ours to clear on failure.
    await fs.rmdir(staging).catch(() => {});
  }
};

const requestedRepo = (req: express.Request): string | undefined => {
  const fromQuery = typeof req.query.repo === 'string' ? req.query.repo : undefined;
  if (fromQuery) return fromQuery;

  if (req.body && typeof req.body === 'object' && typeof req.body.repo === 'string') {
    return req.body.repo;
  }

  return undefined;
};

/**
 * Hold-queue opt-out for process/cluster GETs. Default is wait (same as
 * `/api/repo`). `?awaitAnalysis=false` skips the 300s resolveRepo hold so a
 * caller can fail fast instead of parking a connection on an in-flight analyze.
 */
export const parseAwaitAnalysisQuery = (value: unknown): boolean => {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return true;
  return raw !== 'false' && raw !== '0';
};

const repoParamBasename = (repoName: string): string =>
  repoName.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? repoName;

/**
 * Resolve a `?repo=` request param against the registry in two tiers:
 *
 *   1. Path claim — any input containing a separator ('/' or '\\', which
 *      cover path.sep on every platform) is treated as a path claim and
 *      resolved by canonical registry path ONLY. A miss fails closed
 *      (null, never a basename fallback) so a stale or wrong path can
 *      never silently retarget a same-named sibling repo (#2419).
 *      Within this tier, only absolute or Windows-shaped ('\\') claims
 *      are worth canonicalizing; relative claims like 'org/name' or
 *      './repo' are rejected immediately WITHOUT touching the filesystem
 *      — canonicalizing them would run an attacker-influenced
 *      CWD-relative realpathSync probe on un-rate-limited GET routes,
 *      and no legitimate caller sends relative paths.
 *   2. Name fallback — bare names (no separators) keep the legacy
 *      basename/name match for older callers.
 */
export const resolveRegisteredRepoEntry = (
  repos: RegistryEntry[],
  repoName?: string,
): RegistryEntry | null => {
  if (!repoName) return repos[0] ?? null;

  const looksLikePath =
    path.isAbsolute(repoName) || repoName.includes('/') || repoName.includes('\\');

  if (looksLikePath) {
    // Relative path claims fail closed with zero filesystem probes.
    if (!path.isAbsolute(repoName) && !repoName.includes('\\')) return null;

    const requestedPath = canonicalizePath(repoName);
    const pathMatch = repos.find((r) =>
      registryPathEquals(canonicalizePath(r.path), requestedPath),
    );
    if (pathMatch) return pathMatch;
    return null;
  }

  const normalizedName = repoParamBasename(repoName);

  return (
    repos.find((r) => r.name === normalizedName) ||
    repos.find((r) => r.name.toLowerCase() === normalizedName.toLowerCase()) ||
    null
  );
};

/** HTTP omit-`?repo=` policy: MCP returns 400 when multiple repos are indexed. */
export const resolveOmittedRepoSelection = (
  repos: RegistryEntry[],
): { ok: true; entry: RegistryEntry } | { ok: false; status: 400 | 404; error: string } => {
  if (repos.length === 1) return { ok: true, entry: repos[0]! };
  if (repos.length === 0) return { ok: false, status: 404, error: 'Repository not found' };
  return {
    ok: false,
    status: 400,
    error: `Multiple repositories indexed. Specify which one with the "repo" parameter. Available: ${repos.map((r) => r.name).join(', ')}`,
  };
};

export interface SourceAvailability {
  available: boolean;
  reason?: 'content-retention' | 'checkout-missing';
  contentRetention?: ReturnType<typeof contentRetentionFromMeta>;
}

/** Map a failed storage probe to a catalog status. Missing/empty slots are 404; anything else is 503. */
export const storageRequirementToHttp = (
  err: StorageRequirementError,
): { status: 404 | 503; body: { error: string; code: 'index-unavailable'; state: string } } => {
  const notPresent = err.inspection.state === 'missing' || err.inspection.state === 'empty';
  return {
    status: notPresent ? 404 : 503,
    body: {
      error: err.message,
      code: 'index-unavailable',
      state: err.inspection.state,
    },
  };
};

const sendStorageRequirementHttp = (
  err: unknown,
  res: { status: (code: number) => { json: (body: unknown) => void } },
): boolean => {
  if (!(err instanceof StorageRequirementError)) return false;
  const mapped = storageRequirementToHttp(err);
  res.status(mapped.status).json(mapped.body);
  return true;
};

/** Full-file endpoints require a live checkout; normalized index text is not source-viewer data. */
export const getSourceAvailability = async (
  entry: Pick<RegistryEntry, 'path' | 'storagePath'>,
  loadedMeta?: Awaited<ReturnType<typeof loadMeta>>,
): Promise<SourceAvailability> => {
  const meta = loadedMeta === undefined ? await loadMeta(entry.storagePath) : loadedMeta;
  const contentRetention = contentRetentionFromMeta(meta);
  if (contentRetention !== 'full') {
    return { available: false, reason: 'content-retention', contentRetention };
  }
  return isFullSourceAvailable(contentRetention, await checkoutIsDirectory(entry.path))
    ? { available: true, contentRetention }
    : { available: false, reason: 'checkout-missing', contentRetention };
};

const sendSourceUnavailable = (
  res: { status: (code: number) => { json: (body: any) => void } },
  availability: SourceAvailability,
): void => {
  const reason =
    availability.reason === 'content-retention' ? 'content retention' : 'source checkout';
  res.status(410).json({
    error: `Full source is unavailable because the ${reason} is unavailable.`,
    code: 'source-unavailable',
    reason: availability.reason,
  });
};

/**
 * Parse an optional 0-based `/api/file` line bound. Absent means "not
 * given"; anything else must be a plain non-negative safe integer. `Number()`
 * alone let `-2` through, and `Array.prototype.slice` reads a negative end
 * as an offset from the end of the file. Digit strings past
 * `Number.MAX_SAFE_INTEGER` are rejected too: they would round, or become
 * `Infinity` and serialize as `null` in the response metadata.
 */
const parseLineParam = (value: unknown, name: 'startLine' | 'endLine'): number | undefined => {
  if (value === undefined) return undefined;
  const raw = assertString(value, name).trim();
  const parsed = /^(0|[1-9]\d*)$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw new BadRequestError(`Parameter "${name}" must be a non-negative integer`);
  }
  return parsed;
};

/**
 * Handle a GET /api/file request body. Extracted from createServer's route
 * registration so it can be unit-tested without spinning up an HTTP server
 * — calling app.get(...) inside a test triggers CodeQL's
 * js/missing-rate-limiting query, which is appropriate for production
 * route handlers but a false positive for tests of the handler logic.
 *
 * The function takes the express req and res (typed loosely so test code
 * can pass minimal mocks) plus the resolved repo path. All path-traversal
 * containment is done inline at the readFile sink with the canonical
 * path.relative idiom for CodeQL js/path-injection recognition.
 */
export const handleFileRequest = async (
  req: { query: any },
  res: {
    status: (code: number) => { json: (body: any) => void };
    json: (body: any) => void;
  },
  repoPath: string,
  availability: SourceAvailability = { available: true },
): Promise<void> => {
  try {
    // Type-confusion guard — req.query.path is `string | string[] | ParsedQs`.
    // Without this, an attacker could pass `?path=a&path=b` to bypass the
    // length-bound traversal check below (CodeQL js/type-confusion-through-
    // parameter-tampering, same class as the /api/grep critical fix).
    const rawFilePath = req.query.path;
    if (rawFilePath === undefined || rawFilePath === '') {
      res.status(400).json({ error: 'Missing path' });
      return;
    }
    const filePath = assertString(rawFilePath, 'path');

    if (!availability.available) {
      sendSourceUnavailable(res, availability);
      return;
    }

    // Path-injection containment — inline at the sink with the canonical
    // path.relative idiom that CodeQL's js/path-injection sanitizer
    // recognizes. assertSafePath in validation.ts performs the equivalent
    // check, but cross-module helpers are not followed by CodeQL's
    // interprocedural analysis for path-traversal sanitization in JS, so
    // the barrier must be visible inline at the readFile sink.
    const repoRoot = path.resolve(repoPath);
    const fullPath = path.resolve(repoRoot, filePath);
    const fullRel = path.relative(repoRoot, fullPath);
    if (fullRel.startsWith('..') || path.isAbsolute(fullRel)) {
      res.status(403).json({ error: 'Path traversal denied' });
      return;
    }

    // The lexical check above cannot see symlinks: a repo cloned from an
    // untrusted remote can contain `evil -> /etc/passwd` (or `-> ../../..`)
    // that passes `path.relative` and is then followed by readFile. Re-check
    // containment on the resolved (realpath) form of both sides. A missing
    // file throws ENOENT here and keeps its 404 below.
    const [realRoot, realFull] = await Promise.all([fs.realpath(repoRoot), fs.realpath(fullPath)]);
    const realRel = path.relative(realRoot, realFull);
    if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      res.status(403).json({ error: 'Path traversal denied' });
      return;
    }

    // Optional line-range support: ?startLine=10&endLine=50 (0-indexed,
    // inclusive). Validated after the path checks but before readFile, so a
    // bad range never reads the file's content.
    const startLine = parseLineParam(req.query.startLine, 'startLine');
    const endLine = parseLineParam(req.query.endLine, 'endLine');
    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      throw new BadRequestError('Parameter "endLine" must be greater than or equal to "startLine"');
    }

    const raw = await fs.readFile(realFull, 'utf-8');

    if (startLine !== undefined || endLine !== undefined) {
      const lines = raw.split('\n');
      const start = startLine ?? 0;
      const end = Math.min(lines.length, endLine === undefined ? lines.length : endLine + 1);
      // The returned [startLine, endLine] is the inclusive range actually
      // served, so an empty slice (start past the end of the file) reports
      // endLine = startLine - 1 instead of a contradictory range.
      const served = Math.max(start, end);
      res.json({
        content: lines.slice(start, served).join('\n'),
        startLine: start,
        endLine: served - 1,
        totalLines: lines.length,
      });
    } else {
      res.json({ content: raw, totalLines: raw.split('\n').length });
    }
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      res.status(404).json({ error: 'File not found' });
    } else {
      // statusFromError returns err.status for BadRequestError / ForbiddenError
      // (assertString → 400 on array-form ?path=a&path=b; ForbiddenError → 403
      // on traversal). Falls back to 500 for unrecognized failures.
      res.status(statusFromError(err)).json({ error: err.message || 'Failed to read file' });
    }
  }
};

async function loadFtsSession(storagePath: string): Promise<{
  meta: Awaited<ReturnType<typeof loadMeta>>;
  ftsDisabledReason: FtsDisabledReason | undefined;
  skipFts?: true;
}> {
  const meta = await loadMeta(storagePath);
  const ftsDisabledReason = getFtsDisabledReason(meta?.capabilities?.fts);
  return {
    meta,
    ftsDisabledReason,
    ...skipFtsOption(Boolean(ftsDisabledReason)),
  };
}

function skipFtsOption(skipFts?: boolean): { skipFts?: true } {
  return skipFts ? { skipFts: true } : {};
}

function readOnlyFtsOptions(skipFts?: true): { readOnly: true; skipFts?: true } {
  return skipFts ? { readOnly: true, skipFts: true } : { readOnly: true };
}

interface SearchGraph {
  lbugPath: string;
  metadataDirectory: string;
  sharedGraph: boolean;
  owner?: ReaderOwner;
}

async function prepareSemanticSearch(
  mode: string,
  { lbugPath, metadataDirectory, sharedGraph }: SearchGraph,
  diagnostics: SemanticSearchDiagnostics,
): Promise<{
  semanticLane?: Parameters<typeof hybridSearch>[3];
  semanticWarning?: string;
  vectorStatus?: 'pending' | 'failed' | 'skipped';
  vectorError?: string;
  vectorSkip?: unknown;
}> {
  if (mode === 'bm25') return {};

  // Recheck the receipt inside the DB session. An immutable graph may outlive
  // the checkout receipt that selected it, even when it has legacy vectors.
  const metadata = await loadMeta(metadataDirectory);
  if (sharedGraph && (!metadata || !metadataMatchesGraph(metadataDirectory, metadata, lbugPath))) {
    return {
      semanticWarning: 'Semantic search unavailable: the checkout vector receipt is unverified.',
    };
  }

  const selection = selectVectorGeneration(
    metadataDirectory,
    metadata,
    lbugPath,
    getExactScanLimit(),
  );
  if (selection.kind === 'unavailable') {
    const semanticWarning = `Semantic search unavailable (${selection.reason}).`;
    if (selection.reason === 'embedding-node-limit') {
      return { semanticWarning, vectorStatus: 'skipped', vectorSkip: metadata?.embeddingSkipped };
    }
    if (selection.reason === 'embedding-pending') {
      const vectorError = await deferredFailure(metadataDirectory, metadata);
      if (vectorError) {
        return {
          semanticWarning: 'Semantic search unavailable because the last embedding attempt failed.',
          vectorStatus: 'failed',
          vectorError,
        };
      }
      return { semanticWarning, vectorStatus: 'pending' };
    }
    return { semanticWarning };
  }

  if (!readerMatchesPublication(lbugPath, metadata)) {
    return {
      semanticWarning: 'Semantic search unavailable: the selected graph receipt is unverified.',
    };
  }

  if (!(await import('../core/embeddings/embedder.js')).isEmbedderReady()) {
    return { semanticWarning: 'Semantic search unavailable: the embedder is not ready.' };
  }

  // Legacy graphs also need the vector-space gate: omitting the
  // snapshot would let old unchecked GPU vectors bypass validation.
  const snapshot = { metadataDirectory, metadata, graphPath: lbugPath };
  const semanticLane = async (execute: typeof executeQuery, text: string, count = 10) => {
    const { semanticSearch } = await import('../core/embeddings/embedding-pipeline.js');
    return semanticSearch(
      execute,
      text,
      count,
      undefined,
      snapshot,
      async (input) => (await import('../mcp/core/embedder.js')).embedQuery(input),
      diagnostics,
    );
  };
  return { semanticLane };
}

function searchWarning(
  results: {
    ftsAvailable?: boolean;
    ftsQueryErrors: readonly string[];
    ftsMissingIndexes: readonly string[];
    semanticWarning?: string;
  },
  ftsDisabledReason?: FtsDisabledReason,
): string {
  const warnings: string[] = [];
  if (results.ftsQueryErrors.length && !ftsDisabledReason) {
    logger.warn(
      { errors: results.ftsQueryErrors.map(redactPaths) },
      'HTTP search keyword lane reported FTS query errors',
    );
    warnings.push(
      results.ftsAvailable
        ? 'FTS keyword search partially failed; some keyword matches may be missing. See server logs for details.'
        : 'FTS keyword search failed; results do not include keyword matches. See server logs for details.',
    );
  } else if (results.ftsAvailable === false) {
    warnings.push(ftsDegradedWarning(undefined, ftsDisabledReason));
  }
  if (
    !ftsDisabledReason &&
    results.ftsMissingIndexes.length &&
    (results.ftsAvailable || results.ftsQueryErrors.length)
  ) {
    warnings.push(
      'FTS keyword search is incomplete: missing configured indexes (' +
        results.ftsMissingIndexes.join(', ') +
        '). Results may be missing matches from those node types. Run `gitnexus analyze --repair-fts`.',
    );
  }
  if (results.semanticWarning) warnings.push(results.semanticWarning);
  return warnings.join(' ');
}

/**
 * The server's `resolveRepo` returns `{ __timedOut: true, repoName }` when it
 * waited the full hold-queue window for an in-flight analysis. Every route
 * that resolves a repo must handle that sentinel — treating it as a registry
 * entry crashes on `entry.storagePath` ("path argument must be of type
 * string", surfaced as a 500). Returns true when a 503 was sent and the
 * caller should return.
 */
export const respondIfAnalysisPending = (
  entry: unknown,
  res: { status: (code: number) => { json: (body: unknown) => void } },
): boolean => {
  const sentinel = entry as { __timedOut?: boolean; repoName?: string } | null | undefined;
  if (!sentinel?.__timedOut) return false;
  res.status(503).json({
    error: `Repository analysis for "${sentinel.repoName}" is taking longer than expected. Please try again in a moment.`,
  });
  return true;
};

type MissingReader = (name?: string, expected?: ReaderOwner) => Promise<boolean>;

const sameRegistration = (left: ReaderOwner, right: ReaderOwner) =>
  left.name === right.name && left.path === right.path && left.storagePath === right.storagePath;

/** Discovery can omit a checkout while an in-place rebuild replaces its
 * primary. Resolve an exact registration before considering its predecessor. */
const readInterruptedCheckout =
  (read: () => Promise<void>): MissingReader =>
  async (requested, expected) => {
    const registration = async () => {
      const entries = await listRegisteredRepos({ validate: false });
      const entry = resolveRegisteredRepoEntry(entries, requested);
      if (!entry || (expected && !sameRegistration(expected, entry))) return;
      // Preserve normal exact-name priority, but never guess between two
      // registrations for a missing primary or an omitted selector.
      const ambiguous = entries.some((other) => {
        if (other === entry) return false;
        if (requested === entry.name) return other.name === requested;
        return !!resolveRegisteredRepoEntry([other], requested);
      });
      if (!ambiguous) return entry;
    };
    const entry = await registration();
    if (!entry) return false;
    const storage = await inspectRegisteredStorage(entry);
    if (storage.state === 'owned' && !storage.hasCodeIndexDB) {
      const primary = path.join(entry.storagePath, LBUG_DIRECTORY);
      const { meta, skipFts } = await loadFtsSession(entry.storagePath);
      // The same verifier used by recovery proves the copy. Pass only the
      // logical primary to normal selection, which verifies it again under
      // the session lock and can follow a newly completed publication.
      if (
        meta?.incrementalInProgress?.stagedSwap &&
        (await retainedSwapForRecovery(primary, entry.path))?.inputs.startsWith('retained:')
      ) {
        await withLbugDb(primary, read, readOnlyFtsOptions(skipFts), entry);
        return true;
      }
    }
    return withRetainedReader(
      entry.name,
      async (owner) => {
        if (!sameRegistration(entry, owner)) return false;
        const current = await registration();
        if (!current || !sameRegistration(current, owner)) return false;
        // The validated registration stays exact. The storage resolver
        // determines whether metadata paths are accepted aliases.
        const meta = await loadMeta(owner.storagePath);
        const inspection = await inspectRegisteredStorage(owner);
        if (inspection.state === 'invalid_storage')
          return inspection.reason === `${INDEX_METADATA_FILE} is not valid JSON.`;
        return (
          inspection.state === 'owned' &&
          !inspection.hasCodeIndexDB &&
          !!meta?.incrementalInProgress
        );
      },
      read,
    );
  };

export const handleQueryRequest = async (
  req: express.Request,
  res: express.Response,
  resolveRepo: (
    repoName?: string,
    retry?: boolean,
    request?: express.Request,
    options?: { readMissing?: MissingReader },
  ) => Promise<({ storagePath: string } & Partial<ReaderOwner>) | undefined>,
): Promise<void> => {
  try {
    const cypher = req.body.cypher as string;
    if (!cypher) {
      res.status(400).json({ error: 'Missing "cypher" in request body' });
      return;
    }
    const queryParams = req.body.params;
    if (queryParams !== undefined && !isValidQueryParams(queryParams)) {
      res.status(400).json({
        error: '"params" must be a plain object with scalar values (string/number/boolean/null)',
      });
      return;
    }

    const query = () => executePrepared(cypher, queryParams ?? {});
    const entry = await resolveRepo(requestedRepo(req), false, undefined, {
      readMissing: readInterruptedCheckout(async () => {
        res.json({ result: await query() });
      }),
    });
    if (!entry) {
      if (!res.headersSent) res.status(404).json({ error: 'Repository not found' });
      return;
    }
    if (respondIfAnalysisPending(entry, res)) return;
    const lbugPath = resolveGraphPath(entry.storagePath);
    const { skipFts } = await loadFtsSession(entry.storagePath);
    const result = await withLbugDb(
      lbugPath,
      query,
      readOnlyFtsOptions(skipFts),
      entry.name && entry.path
        ? { name: entry.name, path: entry.path, storagePath: entry.storagePath }
        : undefined,
    );
    res.json({ result });
  } catch (err: any) {
    if (sendStorageRequirementHttp(err, res)) return;
    if (isReadOnlyDbError(err)) {
      res.status(403).json({ error: 'Write queries are not allowed via the HTTP API' });
      return;
    }
    res.status(500).json(httpErrorBody(err, 'Query failed'));
  }
};

/**
 * Validate the optional `token` field of POST /api/analyze. Returns an
 * { status, error } to send, or null when the token is absent or valid.
 *
 * The token is a GitHub PAT: charset-restricted (blocks CRLF header
 * smuggling), length-bounded (1–256), and bound to github.com using the SAME
 * GITHUB_TOKEN_HOSTS allowlist + hostname parse as resolveGitCredential, so a
 * token the API accepts is exactly the one buildGitEnv will inject — and one
 * it rejects is never sent off github.com.
 *
 * Exported for unit tests (the route validation is otherwise only reachable
 * by booting the server).
 */
export function validateAnalyzeToken(
  repoToken: unknown,
  repoUrl: unknown,
): { status: number; error: string } | null {
  if (repoToken === undefined) return null;
  if (typeof repoToken !== 'string') return { status: 400, error: '"token" must be a string' };
  if (repoToken.length === 0 || repoToken.length > 256)
    return { status: 400, error: '"token" length must be between 1 and 256' };
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(repoToken))
    return { status: 400, error: '"token" contains invalid characters' };
  if (!repoUrl || typeof repoUrl !== 'string')
    return { status: 400, error: '"token" requires "url"' };
  let tokenHost: string;
  try {
    tokenHost = new URL(repoUrl).hostname.toLowerCase();
  } catch {
    return { status: 400, error: '"url" must be a valid URL when "token" is provided' };
  }
  if (!GITHUB_TOKEN_HOSTS.has(tokenHost))
    return { status: 400, error: '"token" is only supported for github.com URLs' };
  return null;
}

export const createServer = async (port: number, host: string = '127.0.0.1') => {
  // Refuse a public-origin config before anything is opened or bound: `serve`
  // has no authentication yet, so the setting that makes a public bind usable
  // must not be usable either. Throws — `serve` reports it and exits non-zero.
  assertServeAuthForPublicOrigin();

  // Surface a cleartext Azure DevOps PAT config at boot (operators rarely
  // read per-request logs). Warn-only — http:// self-hosted stays supported.
  warnIfInsecureAzureConfig();

  const app = express();
  app.disable('x-powered-by');
  const serverStartedAt = Date.now();
  let shuttingDown = false;
  const activeEmbeddingRuns = new Set<Promise<void>>();

  // Which upstream hops may set X-Forwarded-*. Process-wide: every route's
  // req.ip, and so the per-IP rate limiter, resolves through this.
  app.set('trust proxy', resolveTrustProxy(process.env[TRUST_PROXY_ENV]));
  // resolveTrustProxy validates the value in isolation; only here do we know
  // what we bound, and so whether the default is about to collapse the per-IP
  // rate limit to one global limit behind a load balancer.
  warnIfRateLimitKeysCollapse(host);

  // Chromium Private Network Access (required since Chrome 130+). Must run before
  // cors: the cors middleware ends OPTIONS preflight responses, so this header
  // has to be set on res before cors writes the preflight reply.
  app.use((_req, res, next) => {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    next();
  });

  // CORS: allow localhost, private/LAN networks, and the deployed site.
  // Non-browser requests (curl, server-to-server) have no origin and are allowed.
  // Disallowed origins get the response without Access-Control-Allow-Origin,
  // so the browser blocks it. We pass `false` instead of throwing an Error to
  // avoid crashing into Express's default error handler (which returned 500).
  app.use(
    cors({
      origin: (origin, callback) => {
        callback(null, isAllowedOrigin(origin));
      },
      // Cross-origin clients (the deployed web UI) must be able to read
      // rate-limit timing: the query readiness probe honors Retry-After
      // before re-probing, and RateLimit(-Policy) describes the budget.
      // Without exposedHeaders the browser hides all three (#4612).
      exposedHeaders: CORS_EXPOSED_HEADERS,
    }),
  );
  // Optional protocol-layer auth for the MCP route. Keep this before the
  // global body parser so rejected requests do not consume the JSON budget.
  installServeMcpAuth(app);
  app.use(express.json({ limit: '10mb' }));
  // Express 5 leaves `req.body` undefined when no parser matched (e.g. a POST
  // without `Content-Type: application/json`). Route handlers read
  // `req.body.<field>` directly, so normalize to an empty object and let their
  // own "Missing X in request body" 400s fire instead of a TypeError 500.
  app.use((req, _res, next) => {
    if (req.body == null) req.body = {};
    next();
  });

  // Origin guard for write routes: loopback, the server's own bound host, and
  // any configured public origin — prevents CSRF from other devices.
  const requireTrustedOrigin = createWriteOriginGuard(host, port);
  logOriginPolicy(host);

  // No explicit OPTIONS route is registered. The Chromium Private Network
  // Access header is set by the global middleware above (pre-cors), and
  // `cors()` itself handles OPTIONS preflights for every path. Registering a
  // wildcard OPTIONS catchall here would throw under Express 5's stricter
  // path parser (the source of the original startup crash this branch fixed).

  // Initialize MCP backend (multi-repo, shared across all MCP sessions)
  const backend = new LocalBackend();
  await backend.init();
  const cleanupMcp = await mountMCPEndpoints(app, backend);
  const jobManager = new JobManager();
  const updateController = createServeUpdateController();

  // Backstop: remove any upload staging dirs orphaned by a previous crash.
  void sweepStaleUploads().catch(() => {});

  // Shared repo lock — prevents concurrent analyze + embed on the same repo path,
  // which would corrupt LadybugDB (analyze calls closeLbug + initLbug while embed has queries in flight).
  const activeRepoPaths = new Set<string>();

  const acquireRepoLock = (repoPath: string): string | null => {
    if (shuttingDown) return 'Server is shutting down';
    if (activeRepoPaths.has(repoPath)) {
      return `Another job is already active for this repository`;
    }
    activeRepoPaths.add(repoPath);
    return null;
  };

  const releaseRepoLock = (repoPath: string): void => {
    activeRepoPaths.delete(repoPath);
  };

  // Launch the analyze worker for an already-resolved repo directory. Shared by
  // the JSON /api/analyze route and the multipart /api/analyze/upload route.
  const launchAnalysisWorker = createLaunchAnalysisWorker({
    jobManager,
    backend,
    acquireRepoLock,
    releaseRepoLock,
    closeDbHandle: (published) => {
      if (!published) return closeReaderAfterAnalysis();
      return closeReaderAfterAnalysis(async () => {
        // Recheck the worker's slot after waiting for any active stream.
        const matches = (await listRegisteredRepos({ validate: true })).filter(
          (entry) => entry.path === published.path && entry.storagePath === published.storagePath,
        );
        const [entry] = matches;
        if (
          matches.length !== 1 ||
          !entry ||
          (published.branch && published.branch !== entry.branch)
        )
          return;
        await requireRegisteredStoragePath(entry, STATUS_STORAGE_REQUIREMENTS);
        const { meta, skipFts } = await loadFtsSession(entry.storagePath);
        if (!meta || meta.incrementalInProgress || meta.graphWriteCollapsed) return;
        return { owner: entry, skipFts };
      });
    },
  });

  /**
   * Maximum time the hold-queue will wait for an active analysis job to complete.
   * Must stay in sync with the frontend's `fetchRepoInfo({ awaitAnalysis: true })` timeout.
   */
  const HOLD_QUEUE_TIMEOUT_SECS = 300; // 5 minutes

  const validateResolvedRepoEntry = async (
    entry: RegistryEntry | null,
  ): Promise<RegistryEntry | null> => {
    if (!entry) return null;
    await requireRegisteredStoragePath(entry, STATUS_STORAGE_REQUIREMENTS);
    return entry;
  };

  // Helper: resolve a repo by name from the global registry, or default to first.
  // Pass `req` to enable early exit if the client disconnects during the hold-queue wait.
  // Deletion passes `validateStorage: false` because it has a separate policy that
  // intentionally permits a missing/empty local slot to be removed.
  const resolveRepo = async (
    repoName?: string,
    isRetry = false,
    req?: any,
    options: {
      validateStorage?: boolean;
      awaitAnalysis?: boolean;
      readMissing?: MissingReader;
    } = {},
  ): Promise<any> => {
    const repos = await listRegisteredRepos({
      validate: options.validateStorage !== false,
    });
    const found = resolveRegisteredRepoEntry(repos, repoName);
    if (!found && options.readMissing) {
      if (await options.readMissing(repoName)) return null;
      // Publication can complete between empty discovery and authorization.
      // Named requests retry below. Repeat normal default discovery once.
      if (!repoName && !isRetry) return resolveRepo(repoName, true, req, options);
    }
    const validate = async (entry: RegistryEntry | null): Promise<RegistryEntry | null> => {
      if (options.validateStorage === false) return entry;
      try {
        return await validateResolvedRepoEntry(entry);
      } catch (error) {
        // A published branch can keep the registration visible, or the
        // primary can disappear between discovery and validation.
        if (
          entry &&
          error instanceof StorageRequirementError &&
          error.inspection.state === 'owned' &&
          !error.inspection.hasCodeIndexDB &&
          options.readMissing
        ) {
          if (await options.readMissing(repoName, entry)) return null;
          // Publication may have completed while the fallback waited for a
          // running stream. Repeat validation once for this registration.
          const current = resolveRegisteredRepoEntry(
            await listRegisteredRepos({ validate: true }),
            repoName,
          );
          if (current && sameRegistration(entry, current))
            return validateResolvedRepoEntry(current);
        }
        throw error;
      }
    };

    const normalizedName = repoName ? repoParamBasename(repoName) : undefined;

    // If not yet in the registry, check whether a background job is actively cloning or
    // analyzing this repo. Hold the connection open (up to 5 minutes) until it completes.
    // We only wait for in-progress jobs ('queued'|'cloning'|'analyzing') — a 'complete' job
    // whose repo is still missing means the registry sync failed; the fallback below handles it.
    if (!found && normalizedName && options.awaitAnalysis !== false) {
      const lower = normalizedName.toLowerCase();

      // Track client disconnect to cancel the wait early
      let clientGone = false;
      req?.on('close', () => {
        clientGone = true;
      });

      for (const job of jobManager.listJobs()) {
        const isMatch =
          job.repoName?.toLowerCase() === lower ||
          (job.repoUrl && path.basename(job.repoUrl).replace('.git', '').toLowerCase() === lower) ||
          (job.repoPath && path.basename(job.repoPath).toLowerCase() === lower);

        if (isMatch && ['queued', 'cloning', 'analyzing'].includes(job.status)) {
          if (process.env.DEBUG) {
            // Sanitize user-controlled values to prevent log injection (CodeQL js/log-injection).
            logger.debug(
              {
                jobId: String(job.id).replace(/[\r\n]/g, ' '),
                repoName: String(normalizedName).replace(/[\r\n]/g, ' '),
              },
              '[debug] resolveRepo waiting for active job',
            );
          }
          for (let wait = 0; wait < HOLD_QUEUE_TIMEOUT_SECS; wait++) {
            if (clientGone) return null; // client disconnected — stop polling
            const currentJob = jobManager.getJob(job.id);
            if (
              currentJob?.progress.graphPhase === 'ready' ||
              currentJob?.status === 'complete' ||
              currentJob?.status === 'failed'
            ) {
              // A published graph is usable while embeddings are pending or
              // failed. Re-resolve its owned registry entry before returning.
              await backend.init();
              const freshRepos = await listRegisteredRepos({
                validate: options.validateStorage !== false,
              });
              const published = resolveRegisteredRepoEntry(freshRepos, repoName);
              if (published) return validate(published);
              if (currentJob.status === 'complete' || currentJob.status === 'failed') return null;
            }
            if (!currentJob) {
              // The job is over and produced no registry entry. This is a
              // plain "not found", not "still analyzing" — falling through to
              // the timed-out sentinel here told callers to keep waiting for
              // a job that had already failed.
              return null;
            }
            await new Promise((r) => setTimeout(r, 1000));
          }
          // Timed out — signal to the caller with a specific message
          return { __timedOut: true, repoName: normalizedName };
        }
      }
    }

    // Emergency fallback: re-sync the registry to handle Windows file-system race conditions
    // (e.g. registry file not yet flushed after clone completes).
    if (!found && normalizedName && !isRetry) {
      if (process.env.DEBUG) {
        // Sanitize user-controlled values to prevent log injection (CodeQL js/log-injection).
        logger.debug(
          { repoName: String(normalizedName).replace(/[\r\n]/g, ' ') },
          '[debug] resolveRepo 404, triggering deep init',
        );
      }
      await backend.init();
      return await resolveRepo(repoName, true, req, options);
    }

    return validate(found);
  };

  // Lightweight healthcheck for Docker/orchestrator probes (#1147).
  // Returns immediately so container managers do not confuse a long-lived
  // SSE stream with an unhealthy server.
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // SSE heartbeat — clients connect to detect server liveness instantly.
  // When the server shuts down, the TCP connection drops and the client's
  // EventSource fires onerror immediately (no polling delay).
  app.get('/api/heartbeat', (_req, res) => {
    // Use res.set() instead of res.writeHead() to preserve CORS headers from middleware
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    // Send initial ping so the client knows it connected
    res.write(':ok\n\n');

    // Keep-alive ping every 15s to prevent proxy/firewall timeout
    const interval = setInterval(() => res.write(':ping\n\n'), 15_000);

    _req.on('close', () => clearInterval(interval));
  });

  // Server info: version and launch context (npx / global / local dev)
  app.get('/api/info', (_req, res) => {
    res.json(buildServerInfo(updateController.snapshot()));
  });

  // List all registered repos
  // Rate-limited (CodeQL js/missing-rate-limiting) because this route now spawns
  // one `git rev-list` per registered repo to answer freshness: an unauthenticated
  // GET that costs N subprocesses is worth the same 60 rpm/IP ceiling `/api/repo`
  // already carries. Web callers hit this on connect/switch, never in a loop.
  app.get('/api/repos', createRouteLimiter(), async (_req, res) => {
    try {
      const repos = await listRegisteredRepos({ validate: true });
      // Checked in parallel, for the reason `list_repos` already does it that
      // way: each check spawns an async `git rev-list`, and the sequential
      // variant took ~50s across 200 repos (#1363). Projecting inside the map
      // keeps the entry and its own check together — an index-matched second
      // array is the shape that silently mispairs them if either is reordered.
      res.json(
        await Promise.all(
          repos.map(async (r) => {
            const [staleness, availability] = await Promise.all([
              checkStalenessAsync(r.path, r.lastCommit),
              getSourceAvailability(r),
            ]);
            return projectRepoListEntry(r, staleness, {
              contentRetention: availability.contentRetention ?? 'full',
              sourceAvailable: availability.available,
            });
          }),
        ),
      );
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to list repos' });
    }
  });

  // Get repo info
  // Rate-limited (CodeQL js/missing-rate-limiting): resolveRepo canonicalizes
  // the attacker-supplied ?repo= param (realpathSync probe for absolute /
  // Windows-shaped claims). Default 60 rpm/IP — web callers hit this route
  // only on connect/switch, never in a polling loop.
  app.get('/api/repo', createRouteLimiter(), async (req, res) => {
    try {
      const entry = await resolveRepo(requestedRepo(req), false, req);
      if (!entry) {
        res.status(404).json({ error: 'Repository not found. Run: gitnexus analyze' });
        return;
      }
      // Timed out waiting for an active analysis job
      if (respondIfAnalysisPending(entry, res)) return;
      const meta = await loadMeta(entry.storagePath);
      const [staleness, availability, embeddingProgress, capabilities] = await Promise.all([
        checkStalenessAsync(entry.path, resolveLastCommit(entry, meta)),
        getSourceAvailability(entry, meta),
        readEmbeddingJobProgress(entry.storagePath, meta),
        readIndexCapabilities(entry.storagePath, meta),
      ]);
      res.json(
        projectRepoDetail(
          entry,
          meta,
          staleness,
          {
            contentRetention: availability.contentRetention ?? contentRetentionFromMeta(meta),
            sourceAvailable: availability.available,
          },
          embeddingProgress,
          capabilities,
        ),
      );
    } catch (err: any) {
      if (sendStorageRequirementHttp(err, res)) return;
      res.status(500).json({ error: err.message || 'Failed to get repo info' });
    }
  });

  // Delete a repo — removes index, clone dir (if any), and unregisters it
  // Rate-limited (CodeQL js/missing-rate-limiting): destructive operation
  // doing fs.rm of clone + storage dirs. Default 60 rpm/IP is generous for
  // delete; tighten if abuse is observed.
  app.delete('/api/repo', createRouteLimiter(), requireTrustedOrigin, async (req, res) => {
    let retirement: Awaited<ReturnType<typeof pinManagedCheckout>>;
    try {
      const repoName = requestedRepo(req);
      if (!repoName) {
        res.status(400).json({ error: 'Missing repo name' });
        return;
      }
      const entry = await resolveRepo(repoName, false, undefined, { validateStorage: false });
      if (!entry) {
        res.status(404).json({ error: 'Repository not found' });
        return;
      }
      if (respondIfAnalysisPending(entry, res)) return;
      retirement = await pinManagedCheckout(entry);
      let storagePath: string;
      try {
        storagePath = await requireDeletableStoragePath(entry);
      } catch (err: any) {
        if (
          err instanceof StorageDeletionError &&
          err.inspection?.state === 'missing' &&
          (await retirement?.resumePendingExternal())
        ) {
          // The completion path locks this name but never deletes it again.
          storagePath = err.actualStoragePath;
        } else {
          res.status(400).json({ error: err.message || 'Unsafe index storage path' });
          return;
        }
      }

      // Acquire repo lock — prevents deleting while analyze/embed is in flight
      const lockKey = storagePath;
      const lockErr = acquireRepoLock(lockKey);
      if (lockErr) {
        res.status(409).json({ error: lockErr });
        return;
      }

      try {
        // 1. Delete the index storage and unregister, as `gitnexus remove`
        // does: for a shared-store slot the unregister and the checkout's
        // pointer removal run under the slot's index lock. An analyze holding
        // that lock is a conflict; any other failure propagates as a 500 with
        // the entry left registered, so the delete can be retried.
        const { unregisterRepo } = await import('../storage/repo-manager.js');
        try {
          await removeCheckoutStorage(
            storagePath,
            () => unregisterRepo(entry.path, storagePath),
            entry.path,
            (remove) => withRepositoryRemoval(entry, remove),
            retirement,
          );
        } catch (err) {
          if (!(err instanceof IndexLockTimeoutError)) throw err;
          res.status(409).json({
            error: `Repository "${entry.name}" is being analyzed; retry the delete when it finishes. ${err.message}`,
          });
          return;
        }
        await reclaimAfterSlotRemoval(storagePath);

        // 2. Reinitialize the backend after successful removal.
        await backend.init().catch(() => {});

        res.json({ deleted: entry.name });
      } finally {
        releaseRepoLock(lockKey);
      }
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to delete repo' });
    } finally {
      await retirement?.close();
    }
  });

  // Get full graph. Tightest budget of the data routes (#4612): one call
  // builds and serializes the entire graph, while the web UI loads it only
  // on demand (roughly once per repo switch). Streaming shares this budget
  // because its total work is likewise unbounded.
  app.get('/api/graph', createRouteLimiter({ limit: 10 }), async (req, res) => {
    const sendGraph = async (
      read: <T>(
        operation: () => Promise<T>,
        options: ReturnType<typeof readOnlyFtsOptions>,
      ) => Promise<T>,
      skipFts?: true,
    ) => {
      const includeContent = req.query.includeContent === 'true';
      const stream = req.query.stream === 'true';

      if (stream) {
        const abortController = new AbortController();
        let responseFinished = false;
        const markFinished = () => {
          responseFinished = true;
        };
        const abortStreaming = () => {
          if (!responseFinished) {
            abortController.abort();
          }
        };

        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.flushHeaders();

        req.once('aborted', abortStreaming);
        res.once('finish', markFinished);
        res.once('close', abortStreaming);

        try {
          // Read-only open: /api/graph never writes. Write-mode opens engage
          // LadybugDB's checkpoint machinery (`.shadow` sidecar), which on
          // Windows races with the OS file handle release and trips
          // "Cannot open file ... lbug.shadow - Error 2". See pool-adapter.ts
          // which already opens read-only for the same reason, and the
          // /api/query precedent in PR #1655.
          await read(
            async () => streamGraphNdjson(res, includeContent, abortController.signal),
            readOnlyFtsOptions(skipFts),
          );
          if (!abortController.signal.aborted && !res.writableEnded) {
            res.end();
          }
        } finally {
          req.off('aborted', abortStreaming);
          res.off('finish', markFinished);
          res.off('close', abortStreaming);
        }
        return;
      }

      const graph = await read(async () => buildGraph(includeContent), readOnlyFtsOptions(skipFts));
      res.json(graph);
    };

    try {
      const entry = await resolveRepo(requestedRepo(req), false, undefined, {
        readMissing: readInterruptedCheckout(() => sendGraph((operation) => operation())),
      });
      if (!entry) {
        if (!res.headersSent) res.status(404).json({ error: 'Repository not found' });
        return;
      }
      if (respondIfAnalysisPending(entry, res)) return;
      const lbugPath = resolveGraphPath(entry.storagePath);
      const { skipFts } = await loadFtsSession(entry.storagePath);
      await sendGraph(
        (operation, options) => withLbugDb(lbugPath, operation, options, entry),
        skipFts,
      );
    } catch (err: any) {
      if (sendStorageRequirementHttp(err, res)) return;
      if (err instanceof ClientDisconnectedError) {
        return;
      }
      const body = httpErrorBody(err, 'Failed to build graph');
      if (res.headersSent) {
        try {
          res.write(JSON.stringify({ type: 'error', ...body }) + '\n');
        } catch {
          // Best-effort only after streaming has started.
        }
        res.end();
        return;
      }
      res.status(500).json(body);
    }
  });

  // Execute Cypher query. Default 60 rpm budget (#4612): caller-supplied
  // Cypher has no cost ceiling, but interactive use stays well under it.
  app.post('/api/query', createRouteLimiter(), async (req, res) => {
    await handleQueryRequest(req, res, resolveRepo);
  });

  const resolveSearchGraph = async (
    req: express.Request,
    res: express.Response,
  ): Promise<SearchGraph | undefined> => {
    const rawBranch = req.query.branch ?? req.body.branch;
    const branch =
      rawBranch === undefined
        ? undefined
        : validateBranchName(assertString(rawBranch, 'branch'), 'branch');
    // A published branch can be the only index. Resolve the owner first and
    // let the backend validate the selected branch instead of the flat slot.
    const entry = await resolveRepo(requestedRepo(req), false, req, {
      validateStorage: branch === undefined,
    });
    if (!entry) {
      res.status(404).json({ error: 'Repository not found' });
      return;
    }
    if (respondIfAnalysisPending(entry, res)) return;
    const scoped = branch ? await backend.resolveRepo(entry.path, branch) : undefined;
    if (branch && !scoped) {
      res.status(404).json({ error: `Branch not indexed: ${branch}` });
      return;
    }
    const storagePath = scoped?.storagePath ?? entry.storagePath;
    const lbugPath = scoped?.lbugPath ?? resolveGraphPath(storagePath);
    const graphDirectory = path.dirname(lbugPath);
    const storeRoot = storeRootOfCheckoutSlot(storagePath);
    // A scoped handle may already reference an immutable graph while the
    // flat checkout moves. Identify shared graphs by their store layout,
    // not by comparing against a second resolution of the checkout pointer.
    const sharedGraph =
      !!storeRoot &&
      path.relative(path.join(storeRoot, 'commits'), path.dirname(graphDirectory)) === '';
    return {
      lbugPath,
      sharedGraph,
      metadataDirectory: sharedGraph ? storagePath : graphDirectory,
      // A branch-scoped backend handle can point at a different publication.
      owner: scoped ? undefined : entry,
    };
  };

  // Search (supports mode: 'hybrid' | 'semantic' | 'bm25', and optional enrichment)
  // Default 60 rpm budget (#4612): hybrid/semantic search does DB work plus
  // embedding calls, while repeated interactive searches stay under it.
  app.post('/api/search', createRouteLimiter(), async (req, res) => {
    try {
      const query = (req.body.query ?? '').trim();
      if (!query) {
        res.status(400).json({ error: 'Missing "query" in request body' });
        return;
      }

      const graph = await resolveSearchGraph(req, res);
      if (!graph) return;
      const parsedLimit = Number(req.body.limit ?? 10);
      const { ftsDisabledReason, skipFts } = await loadFtsSession(graph.metadataDirectory);
      const limit = Number.isFinite(parsedLimit)
        ? Math.max(1, Math.min(100, Math.trunc(parsedLimit)))
        : 10;
      const mode: string = req.body.mode ?? 'hybrid';
      const enrich: boolean = req.body.enrich !== false; // default true

      const results = await withLbugDb(
        graph.lbugPath,
        async () => {
          let searchResults: any[];
          let ftsAvailable: boolean | undefined;
          let ftsQueryErrors: readonly string[] = [];
          let ftsMissingIndexes: readonly string[] = [];
          const semanticDiagnostics: SemanticSearchDiagnostics = {};
          const { semanticLane, ...status } = await prepareSemanticSearch(
            mode,
            graph,
            semanticDiagnostics,
          );

          if (mode === 'semantic') {
            searchResults = semanticLane ? await semanticLane(executeQuery, query, limit) : [];
            // Normalize semantic results to HybridSearchResult shape
            searchResults = searchResults.map((r: any, i: number) => ({
              ...r,
              score: r.score ?? 1 - (r.distance ?? 0),
              rank: i + 1,
              sources: ['semantic'],
            }));
          } else if (!semanticLane) {
            // Both an explicit BM25 request and a hybrid fallback use only keyword search.
            const ftsResponse = await searchFTSFromLbug(query, limit, undefined, ftsDisabledReason);
            ftsAvailable = ftsResponse.ftsAvailable;
            ftsQueryErrors = ftsResponse.nonBenignErrors ?? [];
            ftsMissingIndexes = ftsResponse.missingIndexes ?? [];
            searchResults = ftsResponse.results.map((r: any, i: number) => ({
              ...r,
              rank: i + 1,
              sources: ['bm25'],
            }));
          } else {
            const hybrid = await hybridSearch(
              query,
              limit,
              executeQuery,
              semanticLane,
              ftsDisabledReason,
            );
            searchResults = hybrid.results;
            ftsAvailable = hybrid.ftsAvailable;
            ftsQueryErrors = hybrid.ftsQueryErrors;
            ftsMissingIndexes = hybrid.ftsMissingIndexes;
            if (hybrid.semanticErrorCategory) {
              logger.warn(
                { category: hybrid.semanticErrorCategory },
                'HTTP search semantic lane failed',
              );
              status.semanticWarning =
                'Semantic search failed. Results do not include semantic matches.';
            }
          }

          if (semanticDiagnostics.metadataErrorCategory) {
            logger.warn(
              { category: semanticDiagnostics.metadataErrorCategory },
              'HTTP search semantic metadata lookup failed',
            );
            status.semanticWarning = SEMANTIC_METADATA_WARNING;
          }
          const diagnostics = {
            ftsAvailable,
            ftsQueryErrors,
            ftsMissingIndexes,
            ...status,
          };
          if (!enrich) return { searchResults, ...diagnostics };

          // Server-side enrichment: add connections, cluster, processes per result.
          // A keyword hit is a file with the ids of its best matches.
          const hits = searchResults.slice(0, limit).map((result: any) => ({
            result,
            nodeId: String(result.nodeId || result.id || result.nodeIds?.[0] || ''),
          }));
          const detailsById = await loadSearchHitDetails(hits.map(({ nodeId }) => nodeId));
          const enriched = hits.map(({ result, nodeId }) => {
            const details = detailsById.get(nodeId);
            if (!details) return result;
            const { symbol, ...enrichment } = details;
            const isKeywordHit = !result.nodeId && !result.id;
            return { ...result, ...(isKeywordHit && { nodeId, ...symbol }), ...enrichment };
          });

          return { searchResults: enriched, ...diagnostics };
        },
        readOnlyFtsOptions(skipFts),
        ...(graph.owner ? [graph.owner] : []),
      );
      const response: any = { results: results.searchResults ?? results };
      if (results.vectorSkip) response.vectorSkip = results.vectorSkip;
      if (results.vectorStatus) response.vectorStatus = results.vectorStatus;
      if (results.vectorError) response.vectorError = results.vectorError;
      const warning = searchWarning(results, ftsDisabledReason);
      if (warning) response.warning = warning;
      res.json(response);
    } catch (err: any) {
      if (sendStorageRequirementHttp(err, res)) return;
      let status: number;
      if (err instanceof BranchNotIndexedError) {
        status = 404;
      } else if (err instanceof InvalidBranchError) {
        status = 400;
      } else {
        status = statusFromError(err);
      }
      res.status(status).json(httpErrorBody(err, 'Search failed'));
    }
  });

  // Read file — with path traversal guard
  // Rate-limited (CodeQL js/missing-rate-limiting): per-request fs.readFile.
  app.get('/api/file', createRouteLimiter(), async (req, res) => {
    try {
      const entry = await resolveRepo(requestedRepo(req));
      if (!entry) {
        res.status(404).json({ error: 'Repository not found' });
        return;
      }
      if (respondIfAnalysisPending(entry, res)) return;
      await handleFileRequest(req, res, entry.path, await getSourceAvailability(entry));
    } catch (err: any) {
      if (sendStorageRequirementHttp(err, res)) return;
      res.status(500).json({ error: err.message || 'Failed to read file' });
    }
  });

  // Grep — regex search across file contents in the indexed repo
  // Uses filesystem-based search for memory efficiency (never loads all files into memory)
  // Rate-limited (CodeQL js/missing-rate-limiting): scans every file in
  // the indexed repo per request — heaviest I/O endpoint. Same default 60
  // rpm/IP for now; consider tightening if real-world load shows abuse.
  app.get('/api/grep', createRouteLimiter(), async (req, res) => {
    try {
      const entry = await resolveRepo(requestedRepo(req));
      if (!entry) {
        res.status(404).json({ error: 'Repository not found' });
        return;
      }
      if (respondIfAnalysisPending(entry, res)) return;
      const sourceAvailability = await getSourceAvailability(entry);
      if (!sourceAvailability.available) {
        sendSourceUnavailable(res, sourceAvailability);
        return;
      }
      // Pattern parsing lives in grep-params.ts (unit-testable without
      // Express + LadybugDB). Matching runs in a worker so terminate() can
      // cut a stuck regex.test() when the wall-clock budget expires.
      const { regex, fileFilter, limit } = parseGrepQuery(req.query as Record<string, unknown>);
      const repoRoot = path.resolve(entry.path);
      const { skipFts } = await loadFtsSession(entry.storagePath);

      const lbugPath = resolveGraphPath(entry.storagePath);
      const fileRows = await withLbugDb(
        lbugPath,
        () =>
          executeQuery(`MATCH (n:File) WHERE n.content IS NOT NULL RETURN n.filePath AS filePath`),
        readOnlyFtsOptions(skipFts),
        entry,
      );

      const filePaths: string[] = [];
      for (const row of fileRows) {
        const filePath: string = row.filePath || '';
        if (fileFilter && !filePath.toLowerCase().includes(fileFilter)) continue;
        filePaths.push(filePath);
      }

      const { results, timedOut } = await runGrepScanInWorker({
        repoRoot,
        filePaths,
        pattern: regex.source,
        flags: regex.flags,
        limit,
        deadlineMs: Date.now() + GREP_TIME_BUDGET_MS,
      });

      res.json({ results, ...(timedOut ? { timedOut: true } : {}) });
    } catch (err: any) {
      if (sendStorageRequirementHttp(err, res)) return;
      res.status(statusFromError(err)).json(httpErrorBody(err, 'Grep failed'));
    }
  });

  // Process / cluster routes resolve `?repo=` through the HTTP resolver
  // (`resolveRepo` → `resolveRegisteredRepoEntry`) and hand the backend the
  // registered ABSOLUTE path. Passing the raw param straight to the MCP
  // resolver bypassed the policy documented on `resolveRegisteredRepoEntry`:
  // a bare-name miss ran a CWD-relative realpathSync probe on attacker input
  // and a full registry refresh, and a partial name (`?repo=core`) could
  // silently pick `my-core-lib`. Same 60 rpm/IP limiter as `/api/repo`.
  const resolveBackendRepoPath = async (
    req: express.Request,
    res: express.Response,
  ): Promise<string | null> => {
    // Pass `req` so resolveRepo can abort its hold-queue wait when the client
    // disconnects (close listener is only registered when `req` is supplied).
    const requested = requestedRepo(req);
    let entry;
    if (!requested) {
      const omitted = resolveOmittedRepoSelection(await listRegisteredRepos({ validate: true }));
      if (omitted.ok === false) {
        res.status(omitted.status).json({ error: omitted.error });
        return null;
      }
      // Keep this snapshot's sole entry. resolveRepo(undefined) would list
      // again and map an omitted name to repos[0] of a newer registry.
      entry = await validateResolvedRepoEntry(omitted.entry);
    } else {
      entry = await resolveRepo(requested, false, req, {
        awaitAnalysis: parseAwaitAnalysisQuery(req.query.awaitAnalysis),
      });
    }
    if (!entry) {
      res.status(404).json({ error: 'Repository not found' });
      return null;
    }
    if (respondIfAnalysisPending(entry, res)) return null;
    return entry.path as string;
  };

  // List all processes
  app.get('/api/processes', createRouteLimiter(), async (req, res) => {
    try {
      const repoPath = await resolveBackendRepoPath(req, res);
      if (repoPath === null) return;
      const result = await backend.queryProcesses(repoPath);
      res.json(result);
    } catch (err: any) {
      if (sendStorageRequirementHttp(err, res)) return;
      res.status(statusFromError(err)).json(httpErrorBody(err, 'Failed to query processes'));
    }
  });

  // Process detail
  app.get('/api/process', createRouteLimiter(), async (req, res) => {
    try {
      const name = String(req.query.name ?? '').trim();
      if (!name) {
        res.status(400).json({ error: 'Missing "name" query parameter' });
        return;
      }

      const repoPath = await resolveBackendRepoPath(req, res);
      if (repoPath === null) return;
      const result = await backend.queryProcessDetail(name, repoPath);
      if (result?.error) {
        res.status(404).json({ error: result.error });
        return;
      }
      res.json(result);
    } catch (err: any) {
      if (sendStorageRequirementHttp(err, res)) return;
      res.status(statusFromError(err)).json(httpErrorBody(err, 'Failed to query process detail'));
    }
  });

  // List all clusters
  app.get('/api/clusters', createRouteLimiter(), async (req, res) => {
    try {
      const repoPath = await resolveBackendRepoPath(req, res);
      if (repoPath === null) return;
      const result = await backend.queryClusters(repoPath);
      res.json(result);
    } catch (err: any) {
      if (sendStorageRequirementHttp(err, res)) return;
      res.status(statusFromError(err)).json(httpErrorBody(err, 'Failed to query clusters'));
    }
  });

  // Cluster detail
  app.get('/api/cluster', createRouteLimiter(), async (req, res) => {
    try {
      const name = String(req.query.name ?? '').trim();
      if (!name) {
        res.status(400).json({ error: 'Missing "name" query parameter' });
        return;
      }

      const repoPath = await resolveBackendRepoPath(req, res);
      if (repoPath === null) return;
      const result = await backend.queryClusterDetail(name, repoPath);
      if (result?.error) {
        res.status(404).json({ error: result.error });
        return;
      }
      res.json(result);
    } catch (err: any) {
      if (sendStorageRequirementHttp(err, res)) return;
      res.status(statusFromError(err)).json(httpErrorBody(err, 'Failed to query cluster detail'));
    }
  });

  // ── Analyze API ──────────────────────────────────────────────────────

  // POST /api/analyze — start a new analysis job
  app.post(
    '/api/analyze',
    createRouteLimiter({ limit: 10 }),
    requireTrustedOrigin,
    async (req, res) => {
      try {
        const {
          url: repoUrl,
          path: repoLocalPath,
          force,
          embeddings,
          dropEmbeddings,
          springActuatorPath,
          asyncApiSpecPath,
          token: repoToken,
          branch: repoBranch,
        } = req.body;

        // Input type validation
        if (repoUrl !== undefined && typeof repoUrl !== 'string') {
          res.status(400).json({ error: '"url" must be a string' });
          return;
        }
        if (repoLocalPath !== undefined && typeof repoLocalPath !== 'string') {
          res.status(400).json({ error: '"path" must be a string' });
          return;
        }
        if (
          springActuatorPath !== undefined &&
          (typeof springActuatorPath !== 'string' || springActuatorPath.trim().length === 0)
        ) {
          res.status(400).json({ error: '"springActuatorPath" must be a non-empty string' });
          return;
        }
        if (
          asyncApiSpecPath !== undefined &&
          (typeof asyncApiSpecPath !== 'string' || asyncApiSpecPath.trim().length === 0)
        ) {
          res.status(400).json({ error: '"asyncApiSpecPath" must be a non-empty string' });
          return;
        }

        if (!repoUrl && !repoLocalPath) {
          res.status(400).json({ error: 'Provide "url" (git URL) or "path" (local path)' });
          return;
        }

        // Branch: optional index-branch selector, validated with the same rules
        // as the CLI's `--branch` so both entry points accept the same refs.
        // Rejecting here (rather than letting the clone fail) keeps a malformed
        // ref from ever reaching `git`.
        if (repoBranch !== undefined && typeof repoBranch !== 'string') {
          res.status(400).json({ error: '"branch" must be a string' });
          return;
        }
        let analyzeBranch: string | undefined;
        if (repoBranch !== undefined) {
          try {
            analyzeBranch = validateBranchName(repoBranch, '"branch"');
          } catch (err) {
            if (err instanceof InvalidBranchError) {
              res.status(400).json({ error: err.message });
              return;
            }
            throw err;
          }
        }

        // Token: optional, restricted charset to prevent header smuggling
        // (CRLF), bound length, and bound to github.com (see validateAnalyzeToken).
        const tokenError = validateAnalyzeToken(repoToken, repoUrl);
        if (tokenError) {
          res.status(tokenError.status).json({ error: tokenError.error });
          return;
        }

        // Path validation. The previous `normalize !== resolve` guard was inert
        // (both collapse `..` identically) and only false-rejected trailing
        // slashes, so it is dropped. Analyzing a local path the operator names
        // is the tool's intended capability (same as the CLI); the dangerous
        // part was cross-origin reach, which is closed by requireTrustedOrigin
        // on this route (scoped to loopback, the server's own bound host, and a
        // configured GITNEXUS_PUBLIC_ORIGIN — other LAN devices are NOT
        // trusted). We only require an absolute path here and
        // let the analyze worker surface a clear error if it does not exist.
        // (We do NOT realpath/stat the path in-route: that would be a
        // user-controlled filesystem read — CodeQL js/path-injection — for no
        // security gain.)
        if (repoLocalPath && !path.isAbsolute(repoLocalPath)) {
          res.status(400).json({ error: '"path" must be an absolute path' });
          return;
        }

        const job = jobManager.createJob({
          repoUrl,
          repoPath: repoLocalPath,
          branch: analyzeBranch,
        });

        // If job was already running (dedup), just return its id. The token is
        // not part of the dedup identity and is never stored on the job, so a
        // token on THIS request had no effect — the existing job already
        // cloned (or is cloning) with whatever credentials its originating
        // request supplied. Surface `tokenIgnored` so an authenticated caller
        // isn't misled into thinking their PAT took effect on a reused job.
        if (job.status !== 'queued') {
          const body: { jobId: string; status: string; tokenIgnored?: boolean } = {
            jobId: job.id,
            status: job.status,
          };
          if (repoToken !== undefined) body.tokenIgnored = true;
          res.status(202).json(body);
          return;
        }

        // Mark as active synchronously to prevent race with concurrent requests
        jobManager.updateJob(job.id, { status: 'cloning' });

        // Start async work — don't await
        (async () => {
          let targetPath = repoLocalPath;
          try {
            // Clone if URL provided
            if (repoUrl && !repoLocalPath) {
              const repoName = extractWebRepoName(repoUrl);
              // Branch-pinned runs get their own clone dir, so they never share
              // a working tree with the unpinned one (see getCloneDir).
              targetPath = getCloneDir(repoName, analyzeBranch);

              jobManager.updateJob(job.id, {
                status: 'cloning',
                // url+branch: same value as registryName (dir basename), not
                // the extractWebRepoName stem used only as getCloneDir's first arg.
                repoName: analyzeBranch ? path.basename(targetPath) : repoName,
                // Never put repoUrl in progress — ops feed is unauthenticated
                // and may still serialize message (credentials via userinfo).
                progress: {
                  phase: 'cloning',
                  percent: 0,
                  message: `Cloning ${analyzeBranch ? path.basename(targetPath) : repoName}...`,
                },
              });

              await cloneOrPull(
                repoUrl,
                targetPath,
                (progress) => {
                  jobManager.updateJob(job.id, {
                    progress: { phase: progress.phase, percent: 5, message: progress.message },
                  });
                },
                analyzeCloneOptions(repoToken, analyzeBranch),
              );
            }

            if (!targetPath) {
              throw new Error('No target path resolved');
            }

            await launchAnalysisWorker(job, targetPath, {
              force,
              embeddings,
              dropEmbeddings,
              springActuatorPath,
              asyncApiSpecPath,
              branch: analyzeBranch,
              // Both clone dirs share an `origin`, so the name `registerRepo`
              // infers from the remote would be identical and the second one
              // would fail with RegistryNameCollisionError. Register the pinned
              // clone under its directory name instead: unique per branch, and
              // it re-derives through getCloneDir for DELETE /api/repo.
              //
              // Gated on the SAME condition as the clone above: when a caller
              // supplies both `url` and `path` nothing is cloned, and renaming
              // the operator's own local repo after its directory would be a
              // surprise unrelated to branch pinning.
              ...(analyzeBranch && repoUrl && !repoLocalPath
                ? { registryName: path.basename(targetPath) }
                : {}),
            });
          } catch (err: any) {
            jobManager.updateJob(job.id, {
              status: 'failed',
              error: err.message || 'Analysis failed',
            });
          }
        })();
        res.status(202).json({ jobId: job.id, status: job.status });
      } catch (err: any) {
        if (err.message?.includes('already in progress')) {
          res.status(409).json({ error: err.message });
        } else {
          res.status(500).json({ error: err.message || 'Failed to start analysis' });
        }
      }
    },
  );

  // POST /api/analyze/upload — analyze a browser folder upload.
  // Securely ingests the multipart upload into a sandbox, promotes it to a
  // persistent dir, and analyzes it via the shared job/worker machinery.
  // localhost-only (no cross-origin write reach) + conservative rate limit.
  app.post(
    '/api/analyze/upload',
    createRouteLimiter({ limit: 5 }),
    requireTrustedOrigin,
    createAnalyzeUploadHandler({
      createJob: (params) => jobManager.createJob(params),
      launch: (job, targetPath, opts) => launchAnalysisWorker(job, targetPath, opts),
      failJob: (jobId, error) => jobManager.updateJob(jobId, { status: 'failed', error }),
    }),
  );

  // GET /api/analyze/:jobId — poll job status
  app.get('/api/analyze/:jobId', (req, res) => {
    const job = jobManager.getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    // Same public serializer as `/api/ops` — job ids on the ops feed must not
    // unlock raw repoUrl/repoPath/userinfo through this pre-existing poll.
    res.json(serializeOpsJob(job, 'analyze'));
  });

  // GET /api/analyze/:jobId/progress — SSE stream (shared helper)
  mountSSEProgress(app, '/api/analyze/:jobId/progress', jobManager);

  // DELETE /api/analyze/:jobId — cancel a running analysis job
  app.delete('/api/analyze/:jobId', requireTrustedOrigin, (req, res) => {
    const jobId = req.params.jobId as string;
    const job = jobManager.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    if (isTerminalJobStatus(job.status)) {
      res.status(400).json({ error: `Job already ${job.status}` });
      return;
    }
    jobManager.cancelJob(jobId, 'Cancelled by user');
    // Live JobManager view: a registered child stays non-terminal until exit.
    // Hard-coding `failed` here made clients retry immediately and then 409.
    res.json(serializeOpsJob(jobManager.getJob(jobId) ?? job, 'analyze'));
  });

  // ── Embedding endpoints ────────────────────────────────────────────

  const embedJobManager = new JobManager();

  // POST /api/embed — trigger server-side embedding generation
  app.post(
    '/api/embed',
    createRouteLimiter({ limit: 20 }),
    requireTrustedOrigin,
    async (req, res) => {
      try {
        const rawBranch = req.query.branch ?? req.body.branch;
        const rawGeneration = req.query.generation ?? req.body.generation;
        if (rawBranch !== undefined || rawGeneration !== undefined) {
          res.status(400).json({
            error:
              'POST /api/embed does not support branch or generation targeting. Use `gitnexus embeddings sync <repo> --branch <branch> --generation <id>` for a specific graph.',
          });
          return;
        }
        const entry = await resolveRepo(requestedRepo(req));
        if (!entry) {
          res.status(404).json({ error: 'Repository not found' });
          return;
        }

        if (respondIfAnalysisPending(entry, res)) return;

        // Re-check the exact registered slot immediately before taking the lock.
        // The query resolver already validates it, but this closes the gap between
        // lookup and a long-running metadata-writing job.
        const storagePath = await requireRegisteredStoragePath(entry, STATUS_STORAGE_REQUIREMENTS);

        // This server cannot resize its running V8 heap. Admit its actual limit
        // before locking or touching the index, just like embeddings sync.
        const { resolveHostAnalysisResources } = await import('../core/analysis-host-resources.js');
        const resources = resolveHostAnalysisResources({
          mainHeapMb: Math.ceil(getHeapStatistics().heap_size_limit / 1024 ** 2),
          includeParsing: false,
          includeEmbeddings: true,
        });

        // Check shared repo lock — prevent concurrent analyze + embed on same repo
        const repoLockPath = storagePath;
        const lockErr = acquireRepoLock(repoLockPath);
        if (lockErr) {
          res.status(409).json({ error: lockErr });
          return;
        }

        let job;
        try {
          job = embedJobManager.createJob({ repoPath: storagePath });
        } catch (err) {
          releaseRepoLock(repoLockPath);
          throw err;
        }
        embedJobManager.updateJob(job.id, {
          repoName: entry.name,
          status: 'analyzing' as any,
          progress: { phase: 'analyzing', percent: 0, message: 'Starting embedding generation...' },
        });
        const embedController = new AbortController();
        embedJobManager.registerAbortController(job.id, embedController);

        // 30-minute timeout for embedding jobs (same as analyze jobs)
        const EMBED_TIMEOUT_MS = 30 * 60 * 1000;
        const embedTimeout = setTimeout(() => {
          const current = embedJobManager.getJob(job.id);
          if (current && !isTerminalJobStatus(current.status)) {
            embedJobManager.cancelJob(job.id, 'Embedding timed out (30 minute limit)');
          }
        }, EMBED_TIMEOUT_MS);

        // Run embedding pipeline asynchronously
        const run = (async () => {
          // Both server writers and other CLI processes serialize on this slot.
          let slotLock: IndexLockHandle | undefined;
          try {
            slotLock = await acquireAnalysisSlotLock(storagePath, { sweep: false });
            requireExclusiveIndexLock(
              slotLock,
              `Cannot acquire the index lock at ${storagePath}; refusing an unlocked embedding run.`,
            );
            embedController.signal.throwIfAborted();
            const metadata = await loadMeta(storagePath);
            if (metadata?.embeddingSkipped) {
              const { nodeCount, nodeLimit } = metadata.embeddingSkipped;
              throw new Error(
                `Embeddings skipped: ${nodeCount} graph nodes exceed the ${nodeLimit}-node limit. Re-run analyze with a higher limit or --embeddings 0.`,
              );
            }
            if (
              metadata?.embeddingCheckpoint &&
              Object.hasOwn(metadata.embeddingCheckpoint, 'recovery')
            )
              throw new Error(
                'Cannot generate embeddings: the index checkpoint references staged embeddings. Run `gitnexus analyze` to recover them first.',
              );
            const { readPreparedAnalysis } = await import('../core/analysis-publication.js');
            if (await readPreparedAnalysis(storagePath))
              throw new Error('A prepared graph awaits publication. Run gitnexus analyze first.');
            sweepStagingArtifacts(storagePath);
            if (!(await ensurePrivateSharedGraph(storagePath, () => {})))
              throw new Error('The shared graph this repository reads is gone. Re-run analyze.');
            const lbugPath = resolveGraphPath(storagePath);
            await assertReadOnlyFtsCrashSafe(lbugPath);
            await requireRegisteredStoragePath(entry, STATUS_STORAGE_REQUIREMENTS);
            const { runAnalysisEmbeddingPhase } =
              await import('../core/analysis-embedding-phase.js');
            const phaseOptions: Omit<
              AnalysisEmbeddingPhaseOptions,
              'metadataDirectory' | 'graphPath'
            > = {
              resources,
              nodeLimit: 0,
              expectedGeneration: metadata?.graphGeneration?.id,
              signal: embedController.signal,
              callbacks: {
                onGraphPublished: async () => {
                  await drainAnalysisNativeResources();
                  await backend.init();
                },
                onProgress: (phase, percent, message, details) => {
                  embedJobManager.updateJob(job.id, {
                    progress: {
                      ...projectAnalysisPhaseProgress(details),
                      phase:
                        phase === 'embeddings'
                          ? details?.embeddingProgress?.phase === 'indexing'
                            ? 'indexing'
                            : 'embedding'
                          : phase,
                      percent,
                      message,
                    },
                  });
                },
                onLog: (message) => logger.info({ repo: entry.name }, message),
              },
            };
            if (metadata?.embeddingDeferred) {
              // Use the same generation-owned snapshot, lease and journal as
              // CLI sync. The online graph stays queryable during paid work.
              const currentMeta = await loadMeta(storagePath);
              if (
                !currentMeta?.graphGeneration ||
                currentMeta.graphGeneration?.id !== metadata.graphGeneration?.id ||
                !currentMeta.embeddingDeferred ||
                currentMeta.incrementalInProgress ||
                currentMeta.graphWriteCollapsed
              )
                throw new Error(
                  'Deferred embedding graph is no longer available; run gitnexus analyze first.',
                );
              const { syncDeferredVectors } =
                await import('../core/embeddings/deferred-vector-publication.js');
              await syncDeferredVectors(
                storagePath,
                currentMeta,
                lbugPath,
                slotLock,
                (metadataDirectory, graphPath, beforeProviderBatch) =>
                  runAnalysisEmbeddingPhase({
                    ...phaseOptions,
                    metadataDirectory,
                    graphPath,
                    beforeProviderBatch,
                    // The public graph is already published; refresh only
                    // after the private vectors have been sealed and adopted.
                    callbacks: { ...phaseOptions.callbacks, onGraphPublished: undefined },
                  }),
                { signal: embedController.signal },
              );
            } else {
              await runAnalysisEmbeddingPhase({
                ...phaseOptions,
                metadataDirectory: storagePath,
                graphPath: lbugPath,
              });
            }
            await backend.init();
            const current = embedJobManager.getJob(job.id);
            if (current && !isTerminalJobStatus(current.status))
              embedJobManager.updateJob(job.id, {
                status: 'complete',
                progress: { phase: 'complete', percent: 100, message: 'Embeddings complete' },
              });
          } catch (err: any) {
            const current = embedJobManager.getJob(job.id);
            // Provider causes may contain response text. Log only the public
            // message, as the CLI does, without pino's recursive Error serializer.
            logger.error(
              { reason: err.message || 'Embedding generation failed', repo: entry.name },
              'Embedding generation failed',
            );
            if (!current || current.status !== 'failed') {
              embedJobManager.updateJob(job.id, {
                status: 'failed',
                error: err.message || 'Embedding generation failed',
              });
            }
          } finally {
            slotLock?.release();
            clearTimeout(embedTimeout);
            releaseRepoLock(repoLockPath);
          }
        })();
        activeEmbeddingRuns.add(run);
        // Observe both outcomes without creating an unhandled finally promise.
        void run.then(
          () => activeEmbeddingRuns.delete(run),
          () => activeEmbeddingRuns.delete(run),
        );

        res.status(202).json({ jobId: job.id, status: 'analyzing' });
      } catch (err: any) {
        if (sendStorageRequirementHttp(err, res)) return;
        if (err.message?.includes('already in progress')) {
          res.status(409).json({ error: err.message });
        } else {
          res.status(500).json({ error: err.message || 'Failed to start embedding generation' });
        }
      }
    },
  );

  // GET /api/embed/:jobId — poll embedding job status
  app.get('/api/embed/:jobId', (req, res) => {
    const job = embedJobManager.getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    res.json(serializeOpsJob(job, 'embed'));
  });

  // GET /api/embed/:jobId/progress — SSE stream (shared helper)
  mountSSEProgress(app, '/api/embed/:jobId/progress', embedJobManager);

  // DELETE /api/embed/:jobId — cancel embedding job
  app.delete('/api/embed/:jobId', requireTrustedOrigin, (req, res) => {
    const jobId = req.params.jobId as string;
    const job = embedJobManager.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    if (isTerminalJobStatus(job.status)) {
      res.status(400).json({ error: `Job already ${job.status}` });
      return;
    }
    embedJobManager.cancelJob(jobId, 'Cancelled by user');
    // Same live serialize as analyze DELETE / GET poll — do not invent `failed`.
    res.json(serializeOpsJob(embedJobManager.getJob(jobId) ?? job, 'embed'));
  });

  const currentOpsSnapshot = () =>
    buildOpsSnapshot({
      analyzeJobs: jobManager.listJobs(),
      embedJobs: embedJobManager.listJobs(),
      serverStartedAt,
      server: buildServerInfo(updateController.snapshot()),
    });

  // GET /api/ops — realtime execution snapshot for the ops dashboard.
  // In-memory only (analyze + embed JobManagers); no git/fs work, safe to poll.
  // Rate-limited: snapshot serialization is cheap per call but unbounded
  // polling from many clients is not.
  app.get('/api/ops', createRouteLimiter({ limit: 60 }), (_req, res) => {
    res.json(currentOpsSnapshot());
  });

  // Cap concurrent ops SSE streams — each holds two intervals and serializes
  // the full job list every second for as long as the client stays connected.
  let opsStreamConnections = 0;
  const MAX_OPS_STREAM_CONNECTIONS = 8;

  // GET /api/ops/stream — SSE push of the same snapshot every second.
  app.get('/api/ops/stream', createRouteLimiter({ limit: 30 }), (req, res) => {
    if (opsStreamConnections >= MAX_OPS_STREAM_CONNECTIONS) {
      res.status(429).json({ error: 'Too many ops stream connections' });
      return;
    }
    opsStreamConnections += 1;

    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();

    const push = () => {
      res.write(`data: ${JSON.stringify(currentOpsSnapshot())}\n\n`);
    };

    push();
    const interval = setInterval(push, 1_000);
    const keepAlive = setInterval(() => res.write(':ping\n\n'), 15_000);
    const release = () => {
      clearInterval(interval);
      clearInterval(keepAlive);
      opsStreamConnections = Math.max(0, opsStreamConnections - 1);
    };
    req.on('close', release);
  });

  // ── Web UI (served at root) ───────────────────────────────────────

  // Resolve the gitnexus-web dist directory relative to this file's location.
  // In the published package: <pkg>/dist/server/api.js → <pkg>/web/
  // In dev (tsx):            gitnexus/src/server/api.ts → gitnexus-web/dist/
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const webDistDir = path.resolve(__dirname, '..', '..', 'web');
  const devWebDistDir = path.resolve(__dirname, '..', '..', '..', 'gitnexus-web', 'dist');
  const staticDir = await resolveWebDistDir(webDistDir, devWebDistDir);
  registerWebUI(app, staticDir);

  // Global error handler — catch anything the route handlers miss.
  // body-parser rejections (malformed JSON → 400, > limit → 413, wrong
  // charset → 415) arrive here as http-errors with a 4xx `status`/`statusCode`
  // and `expose: true`; report them as the client errors they are instead of
  // logging them at error level as a 500.
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = Number(err?.status ?? err?.statusCode);
    if (Number.isInteger(status) && status >= 400 && status < 500) {
      const message =
        err?.expose && typeof err.message === 'string' && err.message ? err.message : 'Bad request';
      res.status(status).json({ error: message });
      return;
    }
    logger.error({ err }, 'Unhandled error:');
    res.status(500).json({ error: 'Internal server error' });
  });

  // Wrap listen in a promise so errors (EADDRINUSE, EACCES, etc.) propagate
  // to the caller instead of crashing with an unhandled 'error' event.
  await new Promise<void>((resolve, reject) => {
    let presence: ReturnType<typeof registerServeListener> | undefined;
    const releasePresence = async () => (await presence)?.();
    const server = app.listen(port, host, async () => {
      if (server.listening) {
        presence = registerServeListener();
        await presence;
      }
      const displayHost = host === '::' || host === '0.0.0.0' ? 'localhost' : host;
      console.log(`GitNexus server running on http://${displayHost}:${port}`);
      resolve();
    });
    server.on('error', (err) => reject(err));
    server.once('close', () => void releasePresence());
    // `listening` is the successful startup boundary for notifier work.
    bindServeUpdateControllerLifecycle(server, updateController);

    // Graceful shutdown — close Express + LadybugDB cleanly. Pino's default
    // destination is `sync: false` (buffered); `flushLoggerSync()` before
    // `process.exit` so records emitted during cleanup reach stderr.
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log('\nShutting down...');
      updateController.stop();
      server.close();
      jobManager.dispose();
      embedJobManager.dispose();
      // Abort requests are cooperative. Keep the ordinary writer locks and
      // native handles alive until each in-process embedding run has settled.
      await Promise.allSettled(activeEmbeddingRuns);
      await jobManager.waitForChildren();
      await cleanupMcp();
      await closeLbug();
      await backend.disconnect();
      await releasePresence();
      const { flushLoggerSync } = await import('../core/logger.js');
      flushLoggerSync();
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);

    // Catch-all crash guards (mirrors startMCPServer in mcp/server.ts).
    // Pino v10's default destination is buffered (`sync: false`) — call
    // `flushLoggerSync()` after logging and before triggering shutdown
    // so the crash record reaches stderr regardless of how cleanup goes.
    // Worker-thread transports (pino-pretty under TTY) handle their own
    // flush on process exit in v10. `pino.final` was removed in v10
    // because the new transport architecture made it unnecessary.
    process.on('uncaughtException', (err) => {
      logger.error({ err }, 'GitNexus uncaughtException');
      flushLoggerSync();
      if (!shuttingDown) {
        shutdown().catch(() => {});
      }
    });
    process.on('unhandledRejection', (reason: unknown) => {
      // Availability-first: log the rejection without exiting.
      const err = reason instanceof Error ? reason : new Error(String(reason));
      logger.error({ err }, 'GitNexus unhandledRejection');
    });
  });
};
