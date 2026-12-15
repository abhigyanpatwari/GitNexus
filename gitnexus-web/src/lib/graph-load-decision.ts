/**
 * Pure decision logic for the WebUI's chat-only / skip-graph connection mode
 * (issue #2178). Kept free of React and network concerns so it can be unit
 * tested directly and reused at every connect entry point.
 *
 * The WebUI hangs on very large projects because the connect flow downloads the
 * entire knowledge graph into memory. The AI chat does not need that graph (it
 * calls the backend HTTP API directly), so we skip the download when the user
 * asked for chat-only mode or when the project is large enough to auto-detect.
 */

export interface SkipGraphDecisionInput {
  /**
   * Explicit user/URL choice, if any. `true` forces chat-only, `false` forces a
   * full graph download, `undefined` defers to auto-detection by size.
   */
  explicit: boolean | undefined;
  /** Node count reported by the backend (`repoInfo.stats.nodes`), if known. */
  nodeCount: number | null | undefined;
  /** Node auto-detect threshold (LARGE_GRAPH_NODE_THRESHOLD). */
  threshold: number;
  /** Edge count reported by the backend (`repoInfo.stats.edges`), if known. */
  edgeCount?: number | null | undefined;
  /** Edge auto-detect threshold (LARGE_GRAPH_EDGE_THRESHOLD). */
  edgeThreshold?: number;
}

const isOver = (count: number | null | undefined, threshold: number | undefined): count is number =>
  typeof threshold === 'number' &&
  typeof count === 'number' &&
  Number.isFinite(count) &&
  count > threshold;

/**
 * Decide whether to skip the graph download.
 *
 * - An explicit boolean choice always wins (override in both directions).
 * - Otherwise auto-detect: skip when EITHER the node count OR the edge count is
 *   known and strictly greater than its threshold. Edges matter because the
 *   browser force-layout cliff is edge-driven and GitNexus graphs carry more
 *   edges than nodes — an edge-heavy but node-light repo can still hang.
 * - Missing/unknown counts fail open to a full download (we never skip purely
 *   because we couldn't read the size).
 */
export function decideSkipGraph({
  explicit,
  nodeCount,
  threshold,
  edgeCount,
  edgeThreshold,
}: SkipGraphDecisionInput): boolean {
  if (typeof explicit === 'boolean') return explicit;
  return isOver(nodeCount, threshold) || isOver(edgeCount, edgeThreshold);
}

/**
 * "Load graph anyway" needs confirmation unless both counts are known and
 * within the same thresholds used for automatic chat-only mode.
 */
export function getGraphLoadWarning({
  nodeCount,
  threshold,
  edgeCount,
  edgeThreshold,
}: Required<Omit<SkipGraphDecisionInput, 'explicit'>>):
  | { kind: 'nodes' | 'edges'; count: number }
  | { kind: 'unknown' }
  | null {
  if (isOver(nodeCount, threshold)) return { kind: 'nodes', count: nodeCount };
  if (isOver(edgeCount, edgeThreshold)) return { kind: 'edges', count: edgeCount };
  if (!Number.isFinite(nodeCount) || !Number.isFinite(edgeCount)) return { kind: 'unknown' };
  return null;
}

/**
 * Parse the `?skipGraph` URL parameter into the tri-state used by
 * {@link decideSkipGraph}. Accepts `1`/`true` (chat-only) and `0`/`false`
 * (full graph), case-insensitively. Anything else — including a missing
 * parameter — yields `undefined` (auto-detect).
 */
export function parseSkipGraphParam(value: string | null | undefined): boolean | undefined {
  if (value == null) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (normalized === '0' || normalized === 'false') return false;
  return undefined;
}
