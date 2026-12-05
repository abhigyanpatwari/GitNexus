// Centralized UI and provider defaults to reduce magic numbers and duplicated URLs.
export const ERROR_RESET_DELAY_MS = 3000;
export const BACKEND_URL_DEBOUNCE_MS = 500;
/** Re-check delays after a failed query-readiness probe while connected: 3 s doubling to 30 s, about 5 min in total. */
export const QUERY_READINESS_RETRY_DELAYS_MS: readonly number[] = [
  3_000,
  6_000,
  12_000,
  24_000,
  ...new Array<number>(9).fill(30_000),
];

/**
 * A root-relative injected backend (`/`, or `/prefix`) resolved against the
 * page's own origin, so the API is reached on whichever hostname served the UI
 * (#3593); undefined when nothing was injected or an absolute URL was.
 * `//host` and `/\host` (the URL parser reads a backslash as a slash) are
 * origin changes, not paths, and are left to the URL validation to reject.
 */
function sameOriginBackendUrl(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const configured = window.__GITNEXUS_CONFIG__?.backendUrl;
  if (!configured || !/^\/(?![/\\])/.test(configured)) return undefined;
  return new URL(configured, window.location.origin).href.replace(/\/+$/, '');
}

/**
 * The backend base a same-origin deployment mounted the API under, kept as
 * configured by normalizeServerUrl: a prefix such as `/proxy/api` names a
 * mount point, not a pasted endpoint. Undefined for an absolute injected URL,
 * which is normalized like any other.
 */
export const SAME_ORIGIN_BACKEND_URL = sameOriginBackendUrl();

export const DEFAULT_BACKEND_URL =
  SAME_ORIGIN_BACKEND_URL ||
  (typeof window !== 'undefined' && window.__GITNEXUS_CONFIG__?.backendUrl) ||
  'http://localhost:4747';
export const DEFAULT_OLLAMA_BASE_URL = 'http://localhost:11434';
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_ORCAROUTER_BASE_URL = 'https://api.orcarouter.ai/v1';
export const DEFAULT_ORCAROUTER_MODEL = 'orcarouter/auto';

/**
 * sessionStorage key for the deploy access token sent as
 * `Authorization: Bearer <token>` on every `/api/*` request.
 *
 * sessionStorage, not localStorage: `core/llm/settings-service.ts` already
 * migrated provider API keys off localStorage and deletes the legacy copy. A
 * deploy token is the same class of secret, so it gets the same one-session
 * lifetime.
 *
 * Never a cookie: the browser attaches cookies to cross-site requests and
 * forwards them blind, and the public edge strips `Origin` before proxying, so
 * no CSRF backstop is left to catch it. A header is not sent automatically.
 */
export const AUTH_TOKEN_STORAGE_KEY = 'gitnexus-auth-token';

/** localStorage key holding the version whose update banner the user dismissed. */
export const UPDATE_DISMISSED_VERSION_KEY = 'gitnexus.updateDismissedVersion';

/** How often the exploring view re-reads /api/info so server-side update discoveries surface. */
export const UPDATE_INFO_REFETCH_MS = 5 * 60 * 1000;

/**
 * Default node-count above which the WebUI connects in chat-only mode (skips
 * the full graph download). Grounded in sigma.js/graphology prior art: ~10K
 * nodes render smoothly, complex-styled rendering struggles past ~5K, and the
 * force-layout degrades beyond ~50K edges. GitNexus renders labeled nodes with
 * force layout and has ~1.7x more edges than nodes, so the edge cliff is crossed
 * around ~25-30K nodes. Override at deploy time via
 * window.__GITNEXUS_CONFIG__.largeGraphNodeThreshold. See issue #2178.
 */
const DEFAULT_LARGE_GRAPH_NODE_THRESHOLD = 25_000;

/**
 * Default edge-count above which the WebUI connects in chat-only mode. The
 * browser force-layout cliff is edge-driven (degrades beyond ~50K edges), and
 * GitNexus graphs carry more edges than nodes, so an edge-heavy but node-light
 * repo can still hang even when under the node threshold. Override via
 * window.__GITNEXUS_CONFIG__.largeGraphEdgeThreshold. See issue #2178.
 */
const DEFAULT_LARGE_GRAPH_EDGE_THRESHOLD = 50_000;

const resolveThreshold = (override: number | undefined, fallback: number): number =>
  // Ignore non-finite, NaN, or non-positive overrides — fall back to the default.
  typeof override === 'number' && Number.isFinite(override) && override > 0 ? override : fallback;

export const LARGE_GRAPH_NODE_THRESHOLD = resolveThreshold(
  typeof window !== 'undefined' ? window.__GITNEXUS_CONFIG__?.largeGraphNodeThreshold : undefined,
  DEFAULT_LARGE_GRAPH_NODE_THRESHOLD,
);

export const LARGE_GRAPH_EDGE_THRESHOLD = resolveThreshold(
  typeof window !== 'undefined' ? window.__GITNEXUS_CONFIG__?.largeGraphEdgeThreshold : undefined,
  DEFAULT_LARGE_GRAPH_EDGE_THRESHOLD,
);

/** Minimum Node.js version required by the gitnexus CLI (injected by Vite from package.json engines). */
declare const __REQUIRED_NODE_VERSION__: string;
export const REQUIRED_NODE_VERSION = __REQUIRED_NODE_VERSION__;
