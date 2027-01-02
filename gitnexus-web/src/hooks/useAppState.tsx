import {
  createContext,
  useContext,
  useState,
  useCallback,
  useRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  ReactNode,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { GraphNode, NodeLabel, PipelineProgress } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../core/graph/types';
import { buildGraphFromConnectResult } from '../lib/apply-connect-result';
import { replaceRepoBookmark, sameRepoPath } from '../lib/repo-bookmark';
import type {
  LLMSettings,
  AgentStreamChunk,
  ChatMessage,
  ToolCallInfo,
  MessageStep,
} from '../core/llm/types';
import {
  loadSettings,
  getActiveProviderConfig,
  getProviderCapabilities,
  saveSettings,
} from '../core/llm/settings-service';
import type { AgentMessage, createGraphRAGAgent } from '../core/llm/agent';
import { chatHistoryKey, createChatHistorySession } from '../core/llm/chat-history-store';
import { type EdgeType } from '../lib/constants';
import {
  BackendError,
  backendCooldownKey,
  connectToServer,
  getBackendUrl,
  runQuery as backendRunQuery,
  search as backendSearch,
  searchWithMetadata as backendSearchWithMetadata,
  grep as backendGrep,
  readFile as backendReadFile,
  startEmbeddings as backendStartEmbeddings,
  streamEmbeddingProgress,
  probeBackendStatus,
  probeQueryService,
  // Aliased: switchRepo declares a local `let repoIdentity` that would shadow
  // a plain named import of this helper.
  repoIdentity as repoIdentityOf,
  type BackendRepo,
  type ConnectResult,
  type GrepOptions,
  type JobProgress,
  type RateLimitObserver,
  type SearchOptions,
} from '../services/backend-client';
import { ERROR_RESET_DELAY_MS, QUERY_READINESS_RETRY_DELAYS_MS } from '../config/ui-constants';
import i18n from '../i18n';
import { normalizePath, resolveUniqueIndexedPath } from '../lib/path-resolution';
import { FILE_REF_REGEX, NODE_REF_REGEX } from '../lib/grounding-patterns';
import { debugLog } from '../lib/debug';
import { GraphStateProvider, useGraphState, type GraphMode } from './app-state/graph';

export const AUTO_START_EMBEDDINGS_STORAGE_KEY = 'gitnexus.autoStartEmbeddings';

export const shouldAutoStartEmbeddings = (): boolean => {
  if (typeof window === 'undefined' || !window.localStorage) return false;
  return window.localStorage.getItem(AUTO_START_EMBEDDINGS_STORAGE_KEY) === 'true';
};

// Resolve a human-readable name for a repo path identity: the registry entry's
// display name first, then the path's basename, then the raw identity. State
// keeps holding the path identity (#2419) — user-facing labels and the agent
// prompt must never show an absolute filesystem path.
const displayNameForIdentity = (repos: BackendRepo[], identity: string): string =>
  repos.find((r) => repoIdentityOf(r) === identity)?.name ??
  identity.split(/[/\\]/).filter(Boolean).at(-1) ??
  identity;

function persistPickerBookmark(pNameStr: string, connectedRepo?: BackendRepo) {
  if (pNameStr) {
    // Persist the selected project in the URL so a refresh re-opens it.
    // `repo` carries the server-resolved path identity (never the
    // request-side string) so the refresh restores this exact repo even
    // when duplicate display names exist (#2419); `project` stays as the
    // readable display name.
    // Drop any `?skipGraph` override: a deliberate repo switch should make a
    // fresh per-repo decision (auto-detect) on the next refresh rather than
    // carry the previous repo's forced mode (#2178).
    const urlObj = new URL(window.location.href);
    urlObj.searchParams.set('project', pNameStr);
    const resolvedRepoPath = connectedRepo?.repoPath ?? connectedRepo?.path;
    if (resolvedRepoPath) {
      urlObj.searchParams.set('repo', resolvedRepoPath);
    }
    urlObj.searchParams.delete('skipGraph');
    replaceRepoBookmark(urlObj);
  }
}

export type ViewMode = 'onboarding' | 'loading' | 'exploring';
export interface RepoSwitchOptions {
  afterDeletion?: boolean;
  signal?: AbortSignal;
  analysis?: Promise<'complete' | 'failed'>;
  /** Only a committed picker graph supersedes earlier publications. */
  onInstalled?: () => void;
  /** A successful publication may supersede the response before its delivery. */
  isReplaced?: (error?: unknown, repoInfo?: BackendRepo) => Promise<boolean>;
}
export type RightPanelTab = 'code' | 'chat';
export type EmbeddingStatus = 'idle' | 'loading' | 'embedding' | 'indexing' | 'ready' | 'error';

/**
 * POST /api/embed 409 "Another job is already active for this repository"
 * is the shared analyze/embed lock, not proof this repo is embedding.
 */
export const embeddingStatusForStartFailure = (_error: unknown): EmbeddingStatus => 'error';

export interface QueryResult {
  rows: Record<string, any>[];
  nodeIds: string[];
  executionTime: number;
}

// Animation types for graph nodes
export type AnimationType = 'pulse' | 'ripple' | 'glow';

export interface NodeAnimation {
  type: AnimationType;
  startTime: number;
  duration: number;
}

// Code reference from AI grounding or user selection
export interface CodeReference {
  id: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  nodeId?: string; // Associated graph node ID
  label?: string; // File, Function, Class, etc.
  name?: string; // Display name
  source: 'ai' | 'user'; // How it was added
}

export interface CodeReferenceFocus {
  filePath: string;
  startLine?: number;
  endLine?: number;
  ts: number;
}

interface AppState {
  // View state
  viewMode: ViewMode;
  setViewMode: (mode: ViewMode) => void;

  // Graph data
  graph: KnowledgeGraph | null;
  setGraph: (graph: KnowledgeGraph | null) => void;

  // Selection
  selectedNode: GraphNode | null;
  setSelectedNode: (node: GraphNode | null) => void;

  // Right Panel (unified Code + Chat)
  isRightPanelOpen: boolean;
  setRightPanelOpen: (open: boolean) => void;
  rightPanelTab: RightPanelTab;
  setRightPanelTab: (tab: RightPanelTab) => void;
  openCodePanel: () => void;
  openChatPanel: () => void;
  helpDialogBoxOpen: boolean;
  setHelpDialogBoxOpen: (open: boolean) => void;

  // Filters
  visibleLabels: NodeLabel[];
  toggleLabelVisibility: (label: NodeLabel) => void;
  visibleEdgeTypes: EdgeType[];
  toggleEdgeVisibility: (edgeType: EdgeType) => void;

  // Depth filter (N hops from selection)
  depthFilter: number | null;
  setDepthFilter: (depth: number | null) => void;

  // Graph view mode
  graphViewMode: 'force' | 'tree' | 'circles';
  setGraphViewMode: (mode: 'force' | 'tree' | 'circles') => void;

  // Graph load mode (full download vs chat-only / skipped graph)
  graphMode: GraphMode;
  setGraphMode: (mode: GraphMode) => void;
  // Connected repo's node count while in chat-only mode (null when unknown)
  chatOnlyNodeCount: number | null;
  setChatOnlyNodeCount: (count: number | null) => void;

  // Query state
  highlightedNodeIds: Set<string>;
  setHighlightedNodeIds: (ids: Set<string>) => void;
  // AI highlights (toggable)
  aiCitationHighlightedNodeIds: Set<string>;
  aiToolHighlightedNodeIds: Set<string>;
  blastRadiusNodeIds: Set<string>;
  isAIHighlightsEnabled: boolean;
  toggleAIHighlights: () => void;
  clearAIToolHighlights: () => void;
  clearAICitationHighlights: () => void;
  clearBlastRadius: () => void;
  queryResult: QueryResult | null;
  setQueryResult: (result: QueryResult | null) => void;
  clearQueryHighlights: () => void;

  // Node animations (for MCP tool visual feedback)
  animatedNodes: Map<string, NodeAnimation>;
  triggerNodeAnimation: (nodeIds: string[], type: AnimationType) => void;
  clearAnimations: () => void;

  // Progress
  progress: PipelineProgress | null;
  setProgress: (progress: PipelineProgress | null) => void;

  // Project info
  projectName: string;
  setProjectName: (name: string) => void;
  currentRepo: string | undefined;

  // Multi-repo switching
  serverBaseUrl: string | null;
  setServerBaseUrl: (url: string | null) => void;
  availableRepos: BackendRepo[];
  setAvailableRepos: Dispatch<SetStateAction<BackendRepo[]>>;
  switchRepo: (repoName: string, options?: RepoSwitchOptions) => Promise<void>;
  setCurrentRepo: (repoName: string | undefined, detail?: BackendRepo) => void;
  getInstalledRepo: () => BackendRepo | undefined;
  graphVerification: { current: Promise<void> | null };
  resetRepoState: () => void;
  getRepoSession: () => number;
  isCurrentRepo: (repo: string) => boolean;
  /** Download the full graph for the current repo after a chat-only connect (#2178). */
  loadGraphAnyway: () => Promise<void>;

  // Worker API (shared across app)
  runQuery: (cypher: string, onRateLimit?: () => void) => Promise<QueryResult['rows']>;
  captureConnection: () => () => boolean;
  isDatabaseReady: () => Promise<boolean>;
  queryReadiness: 'checking' | 'ready' | 'unavailable';
  serverDisconnected: boolean;
  setQueryServerConnected: (connected: boolean) => void;

  // Embedding state
  embeddingStatus: EmbeddingStatus;
  embeddingProgress: { phase: string; percent: number } | null;

  // Embedding methods
  startEmbeddings: () => Promise<void>;
  startEmbeddingsWithFallback: () => void;
  semanticSearch: (query: string, k?: number) => Promise<any[]>;
  semanticSearchWithContext: (query: string, k?: number, hops?: number) => Promise<any[]>;
  isEmbeddingReady: boolean;

  // LLM/Agent state
  llmSettings: LLMSettings;
  updateLLMSettings: (updates: Partial<LLMSettings>) => void;
  isSettingsPanelOpen: boolean;
  setSettingsPanelOpen: (open: boolean) => void;
  isAgentReady: boolean;
  isAgentInitializing: boolean;
  agentError: string | null;

  // Chat state
  chatMessages: ChatMessage[];
  isChatLoading: boolean;
  currentToolCalls: ToolCallInfo[];

  // LLM methods
  refreshLLMSettings: () => void;
  initializeAgent: (
    overrideProjectName?: string,
    opts?: { chatOnly?: boolean; repo?: string },
  ) => Promise<void>;
  sendChatMessage: (message: string) => Promise<void>;
  stopChatResponse: () => void;
  clearChat: () => void;
  /**
   * Show the history saved this session for one index: `repoIdentity` (the
   * repo's path, or its name when the server reports no path) at `branch`
   * (the connected entry's `BackendRepo.branch`) on the server at
   * `serverUrl`, and save the chat under that index from now on (#432). The
   * conversation being left is stopped and saved under its own key first.
   */
  restoreChatHistory: (serverUrl: string, repoIdentity: string, branch?: string) => void;

  // Code References Panel
  codeReferences: CodeReference[];
  isCodePanelOpen: boolean;
  setCodePanelOpen: (open: boolean) => void;
  addCodeReference: (ref: Omit<CodeReference, 'id'>) => void;
  /** Resolve a (possibly partial) file path cited by the agent to a real graph file path. */
  resolveFilePath: (requestedPath: string) => string | null;
  removeCodeReference: (id: string) => void;
  clearAICodeReferences: () => void;
  clearCodeReferences: () => void;
  codeReferenceFocus: CodeReferenceFocus | null;
}

// Manual runs may retry at the server deadline. Automatic readiness probes
// need a reset margin, including when Retry-After is explicitly zero.
function rememberProbeLimit(
  key: string,
  retryAfterMs: number | undefined,
  throttles: number,
  queryDeadlines: Map<string, number>,
  probeDeadlines: Map<string, number>,
): number | undefined {
  const backoff = QUERY_READINESS_RETRY_DELAYS_MS[throttles];
  const wait = retryAfterMs ?? backoff ?? QUERY_READINESS_RETRY_DELAYS_MS.at(-1);
  if (wait === undefined) return undefined;
  const deadline = Date.now() + wait;
  queryDeadlines.set(key, Math.max(queryDeadlines.get(key) ?? 0, deadline));
  if (retryAfterMs !== undefined) {
    const margin = wait === 0 ? 1_000 : 250;
    probeDeadlines.set(key, Math.max(probeDeadlines.get(key) ?? 0, deadline + margin));
    return throttles;
  }
  // Headerless throttles back off independently of availability failures.
  return backoff === undefined ? throttles : throttles + 1;
}

const AppStateContext = createContext<AppState | null>(null);

const markToolCallStopped = (tc: ToolCallInfo, stoppedLabel: string): ToolCallInfo =>
  tc.status === 'running' || tc.status === 'pending'
    ? { ...tc, status: 'stopped', result: stoppedLabel }
    : tc;

/**
 * `messages` with the tool calls the latest reply still has running or pending
 * marked stopped. Used by Stop, and for the copy of a conversation saved while
 * its reply streams: a reload never resumes that reply, so a restored tool
 * call must not show as running forever. Only `steps` is updated: every tool
 * call is a step, and the chat panel renders the deprecated `toolCalls` only
 * for a message without steps, which never has tool calls.
 */
const markReplyStopped = (messages: ChatMessage[], stoppedLabel: string): ChatMessage[] => {
  const lastAssistantIdx = messages.findLastIndex((m) => m.role === 'assistant');
  if (lastAssistantIdx === -1) return messages;
  const message = messages[lastAssistantIdx];
  const updated: ChatMessage = {
    ...message,
    steps: message.steps?.map((step) =>
      step.type === 'tool_call' && step.toolCall
        ? { ...step, toolCall: markToolCallStopped(step.toolCall, stoppedLabel) }
        : step,
    ),
  };
  return messages.map((m, i) => (i === lastAssistantIdx ? updated : m));
};

export const AppStateProvider = ({ children }: { children: ReactNode }) => (
  <GraphStateProvider>
    <AppStateProviderInner>{children}</AppStateProviderInner>
  </GraphStateProvider>
);

const AppStateProviderInner = ({ children }: { children: ReactNode }) => {
  // View state
  const [viewMode, setViewMode] = useState<ViewMode>('onboarding');

  const {
    graph,
    setGraph: setGraphState,
    selectedNode,
    setSelectedNode,
    visibleLabels,
    toggleLabelVisibility,
    visibleEdgeTypes,
    toggleEdgeVisibility,
    depthFilter,
    setDepthFilter,
    highlightedNodeIds,
    setHighlightedNodeIds,
    graphViewMode,
    setGraphViewMode,
    graphMode,
    setGraphMode,
    chatOnlyNodeCount,
    setChatOnlyNodeCount,
  } = useGraphState();

  // Right Panel
  const [isRightPanelOpen, setRightPanelOpen] = useState(false);
  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab>('code');
  const [helpDialogBoxOpen, setHelpDialogBoxOpen] = useState(false);

  const openCodePanel = useCallback(() => {
    // Legacy API: used by graph/tree selection.
    // Code is now shown in the Code References Panel (left of the graph),
    // so "openCodePanel" just ensures that panel becomes visible when needed.
    setCodePanelOpen(true);
  }, []);

  const openChatPanel = useCallback(() => {
    setRightPanelOpen(true);
    setRightPanelTab('chat');
  }, []);

  // Query state
  const [queryResult, setQueryResult] = useState<QueryResult | null>(null);

  // AI highlights (separate from user/query highlights)
  const [aiCitationHighlightedNodeIds, setAICitationHighlightedNodeIds] = useState<Set<string>>(
    new Set(),
  );
  const [aiToolHighlightedNodeIds, setAIToolHighlightedNodeIds] = useState<Set<string>>(new Set());
  const [blastRadiusNodeIds, setBlastRadiusNodeIds] = useState<Set<string>>(new Set());
  const [isAIHighlightsEnabled, setAIHighlightsEnabled] = useState(true);

  const toggleAIHighlights = useCallback(() => {
    setAIHighlightsEnabled((prev) => !prev);
  }, []);

  const clearAIToolHighlights = useCallback(() => {
    setAIToolHighlightedNodeIds(new Set());
  }, []);

  const clearAICitationHighlights = useCallback(() => {
    setAICitationHighlightedNodeIds(new Set());
  }, []);

  const clearBlastRadius = useCallback(() => {
    setBlastRadiusNodeIds(new Set());
  }, []);

  const clearQueryHighlights = useCallback(() => {
    setHighlightedNodeIds(new Set());
    setQueryResult(null);
  }, []);

  // Node animations (for MCP tool visual feedback)
  const [animatedNodes, setAnimatedNodes] = useState<Map<string, NodeAnimation>>(new Map());
  const animationTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const triggerNodeAnimation = useCallback((nodeIds: string[], type: AnimationType) => {
    const now = Date.now();
    const duration = type === 'pulse' ? 2000 : type === 'ripple' ? 3000 : 4000;

    setAnimatedNodes((prev) => {
      const next = new Map(prev);
      for (const id of nodeIds) {
        next.set(id, { type, startTime: now, duration });
      }
      return next;
    });

    // Auto-cleanup after duration
    setTimeout(() => {
      setAnimatedNodes((prev) => {
        const next = new Map(prev);
        for (const id of nodeIds) {
          const anim = next.get(id);
          if (anim && anim.startTime === now) {
            next.delete(id);
          }
        }
        return next;
      });
    }, duration + 100);
  }, []);

  const clearAnimations = useCallback(() => {
    setAnimatedNodes(new Map());
    if (animationTimerRef.current) {
      clearInterval(animationTimerRef.current);
      animationTimerRef.current = null;
    }
  }, []);

  // Progress
  const [progress, setProgress] = useState<PipelineProgress | null>(null);

  // Project info
  const [projectName, setProjectName] = useState<string>('');
  const [currentRepo, setCurrentRepoState] = useState<string | undefined>(undefined);

  // Multi-repo switching
  const [serverBaseUrl, setServerBaseUrl] = useState<string | null>(null);
  const [availableRepos, setAvailableRepos] = useState<BackendRepo[]>([]);

  // Embedding state
  const [embeddingStatus, setEmbeddingStatus] = useState<EmbeddingStatus>('idle');
  const [embeddingProgress, setEmbeddingProgress] = useState<{
    phase: string;
    percent: number;
  } | null>(null);

  // LLM/Agent state
  const [llmSettings, setLLMSettings] = useState<LLMSettings>(loadSettings);
  const [isSettingsPanelOpen, setSettingsPanelOpen] = useState(false);
  const [isAgentReady, setIsAgentReady] = useState(false);
  const [isAgentInitializing, setIsAgentInitializing] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);

  // A switch, a send and a stream update can happen before React renders.
  // Keep the storage key and its messages together for these callbacks.
  const [chatSnapshot, setChatSnapshot] = useState<{ key: string | null; messages: ChatMessage[] }>(
    {
      key: null,
      messages: [],
    },
  );
  const { key: chatStorageKey, messages: chatMessages } = chatSnapshot;
  const chatSnapshotRef = useRef(chatSnapshot);
  const setChatMessages = useCallback(
    (messages: ChatMessage[], key = chatSnapshotRef.current.key) => {
      const next = { key, messages };
      chatSnapshotRef.current = next;
      setChatSnapshot(next);
    },
    [],
  );
  const [isChatLoading, setIsChatLoading] = useState(false);
  const [currentToolCalls, setCurrentToolCalls] = useState<ToolCallInfo[]>([]);

  // Code References Panel state
  const [codeReferences, setCodeReferences] = useState<CodeReference[]>([]);
  const [isCodePanelOpen, setCodePanelOpen] = useState(false);
  const [codeReferenceFocus, setCodeReferenceFocus] = useState<CodeReferenceFocus | null>(null);

  // Map of normalized file path → node ID for graph-based lookups
  const fileNodeByPath = useMemo(() => {
    if (!graph) return new Map<string, string>();
    const map = new Map<string, string>();
    for (const n of graph.nodes) {
      if (n.label === 'File') {
        map.set(normalizePath(n.properties.filePath), n.id);
      }
    }
    return map;
  }, [graph]);

  // Map of normalized path → original path for resolving partial paths
  const filePathIndex = useMemo(() => {
    if (!graph) return new Map<string, string>();
    const map = new Map<string, string>();
    for (const n of graph.nodes) {
      if (n.label === 'File' && n.properties.filePath) {
        map.set(normalizePath(n.properties.filePath), n.properties.filePath);
      }
    }
    return map;
  }, [graph]);

  const resolveFilePath = useCallback(
    (requestedPath: string): string | null =>
      resolveUniqueIndexedPath(filePathIndex, requestedPath),
    [filePathIndex],
  );

  const findFileNodeId = useCallback(
    (filePath: string): string | undefined => {
      return fileNodeByPath.get(normalizePath(filePath));
    },
    [fileNodeByPath],
  );

  // Code References methods
  const addCodeReference = useCallback((ref: Omit<CodeReference, 'id'>) => {
    const id = `ref-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const newRef: CodeReference = { ...ref, id };

    setCodeReferences((prev) => {
      // Don't add duplicates (same file + line range)
      const isDuplicate = prev.some(
        (r) =>
          r.filePath === ref.filePath && r.startLine === ref.startLine && r.endLine === ref.endLine,
      );
      if (isDuplicate) return prev;
      return [...prev, newRef];
    });

    // Auto-open panel when references are added
    setCodePanelOpen(true);

    // Signal the Code Inspector to focus (scroll + glow) this reference.
    // This should happen even if the reference already exists (duplicates are ignored),
    // so it must be separate from the add-to-list behavior.
    setCodeReferenceFocus({
      filePath: ref.filePath,
      startLine: ref.startLine,
      endLine: ref.endLine,
      ts: Date.now(),
    });

    // Track AI highlights separately so they can be toggled off in the UI
    if (ref.nodeId && ref.source === 'ai') {
      setAICitationHighlightedNodeIds((prev) => new Set([...prev, ref.nodeId!]));
    }
  }, []);

  // Remove ONLY AI-provided refs so each new chat response refreshes the Code panel
  const clearAICodeReferences = useCallback(() => {
    setCodeReferences((prev) => {
      const removed = prev.filter((r) => r.source === 'ai');
      const kept = prev.filter((r) => r.source !== 'ai');

      // Remove citation-based AI highlights for removed refs
      const removedNodeIds = new Set(removed.map((r) => r.nodeId).filter(Boolean) as string[]);
      if (removedNodeIds.size > 0) {
        setAICitationHighlightedNodeIds((prevIds) => {
          const next = new Set(prevIds);
          for (const id of removedNodeIds) next.delete(id);
          return next;
        });
      }

      // Don't auto-close if the user has something selected (top viewer)
      if (kept.length === 0 && !selectedNode) {
        setCodePanelOpen(false);
      }
      return kept;
    });
  }, [selectedNode]);

  // Auto-add a code reference when the user selects a node in the graph/tree
  useEffect(() => {
    if (!selectedNode) return;
    // User selection should show in the top "Selected file" viewer,
    // not be appended to the AI citations list.
    setCodePanelOpen(true);
  }, [selectedNode]);

  // Backend client — direct HTTP calls (no Worker/Comlink)
  const repoRef = useRef<string | undefined>(undefined);
  const currentSelector = useRef<string | undefined>(undefined);
  // A list refresh can precede or outlive a graph download. Only the
  // connection that installed the graph knows its actual index version.
  const installedRepo = useRef<BackendRepo | undefined>(undefined);
  const getInstalledRepo = useCallback(() => installedRepo.current, []);
  const graphVerification = useRef<Promise<void> | null>(null);
  useLayoutEffect(() => {
    if (!graph) installedRepo.current = undefined;
  }, [graph]);

  const isCurrentRepo = useCallback(
    (repo: string) =>
      sameRepoPath(repo, repoRef.current) || sameRepoPath(repo, currentSelector.current),
    [],
  );

  const [queryReadiness, setQueryReadiness] = useState<AppState['queryReadiness']>('checking');
  const [serverDisconnected, setServerDisconnected] = useState(false);
  const serverDisconnectedRef = useRef(false);
  // A probe controls readiness only while its connection is active. A 429
  // belongs to the backend and route, even across repository switches.
  const connectionId = useRef(0);
  const queryProbeId = useRef<(() => void) | 'exhausted' | null>(null);
  const queryRetryAt = useRef(new Map<string, number>());
  const probeRetryAt = useRef(new Map<string, number>());
  const searchRetryAt = useRef(new Map<string, number>());

  const queryRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelQueryRetry = useCallback(() => {
    // Release the superseded Run even if its probe hasn't received headers.
    // The request can still report a later server-wide query deadline.
    if (typeof queryProbeId.current === 'function') queryProbeId.current();
    queryProbeId.current = null;
    if (queryRetryTimer.current === null) return;
    clearTimeout(queryRetryTimer.current);
    queryRetryTimer.current = null;
  }, []);

  const pendingChatInit = useRef<((ready: boolean) => void) | null>(null);
  const cancelPendingSend = useCallback(() => {
    pendingChatInit.current?.(false);
    pendingChatInit.current = null;
  }, []);

  // Losing the heartbeat retires requests, but the loaded graph is still valid.
  const cancelPendingRequests = useCallback(() => {
    ++connectionId.current;
    cancelQueryRetry();
    cancelPendingSend();
  }, [cancelQueryRetry, cancelPendingSend]);

  const graphRef = useRef(graph);
  const invalidateQueryProbe = useCallback(() => {
    cancelPendingRequests();
    if (graphRef.current) clearQueryHighlights();
  }, [cancelPendingRequests, clearQueryHighlights]);

  // As with a repository change, retire the old connection before the
  // first request on the new server, even when the path is identical.
  const serverRef = useRef<string | null>(null);
  const selectServer = useCallback(
    (url: string | null) => {
      if (url !== serverRef.current) invalidateQueryProbe();
      serverRef.current = url;
      setServerBaseUrl(url);
    },
    [invalidateQueryProbe],
  );

  const setCurrentRepo = useCallback(
    (repoName: string | undefined, detail?: BackendRepo) => {
      const resolvedPath = detail?.repoPath ?? detail?.path ?? repoName;
      if (repoRef.current !== resolvedPath) invalidateQueryProbe();
      if (detail || repoRef.current !== resolvedPath) {
        installedRepo.current = detail;
        // A successful path lookup proves both selectors for this connection.
        // A display name alone never proves a filesystem alias.
        currentSelector.current =
          detail && repoName && /[/\\]/.test(repoName) ? repoName : undefined;
      }
      repoRef.current = resolvedPath;
      setCurrentRepoState(resolvedPath);
    },
    [invalidateQueryProbe],
  );

  // Re-analysis can replace a graph without changing the server or repo.
  // Retire old requests before initialization starts on the replacement.
  const setGraph = useCallback(
    (next: KnowledgeGraph | null) => {
      if (next !== graphRef.current) invalidateQueryProbe();
      graphRef.current = next;
      setGraphState(next);
    },
    [invalidateQueryProbe, setGraphState],
  );

  const isDatabaseReady = useCallback((): Promise<boolean> => {
    const probe = async (
      attempt: number,
      throttles = 0,
      release?: () => void,
    ): Promise<boolean> => {
      cancelQueryRetry();
      if (serverDisconnectedRef.current) return false;
      const server = getBackendUrl();
      const key = backendCooldownKey(server);
      const repo = repoRef.current;
      const probeId = () => release?.();
      queryProbeId.current = probeId;
      const stale = () =>
        probeId !== queryProbeId.current || repo !== repoRef.current || server !== getBackendUrl();
      if (attempt === 0) setQueryReadiness('checking');
      const remaining =
        Math.max(queryRetryAt.current.get(key) ?? 0, probeRetryAt.current.get(key) ?? 0) -
        Date.now();
      const schedule = (nextAttempt: number, delay: number) => {
        // Browsers use signed 32-bit delays. Each wake reads the original deadline.
        queryRetryTimer.current = setTimeout(
          () => {
            if (!stale()) void probe(nextAttempt, throttles);
          },
          Math.min(delay, 2_147_483_647),
        );
      };
      if (remaining > 0) {
        schedule(attempt, remaining);
        return false;
      }

      const backendOk = (await probeBackendStatus()) === 'ok';
      if (stale()) return false;
      const result = backendOk
        ? await probeQueryService(repo)
        : ({ status: 'unavailable' } as const);
      const delay = QUERY_READINESS_RETRY_DELAYS_MS[attempt];
      const applyThrottle = (retryAfterMs?: number) => {
        const next = rememberProbeLimit(
          key,
          retryAfterMs,
          throttles,
          queryRetryAt.current,
          probeRetryAt.current,
        );
        if (next === undefined) return false;
        // A late 429 may extend the current repo's wait. Never revive an
        // abandoned check or apply its retry count to another repository.
        if (queryProbeId.current !== null && key === backendCooldownKey()) {
          setQueryReadiness('checking');
          if (stale()) void probe(0);
          else void probe(attempt, next);
        }
        return true;
      };
      if (result.status === 'rate-limited' && applyThrottle(result.retryAfterMs)) return false;
      if (stale()) return false;
      if (result.status === 'ready') {
        setQueryReadiness('ready');
        return true;
      }

      setQueryReadiness('unavailable');
      if (delay !== undefined) {
        schedule(attempt + 1, delay);
      } else {
        queryProbeId.current = 'exhausted';
      }
      return false;
    };
    return new Promise<boolean>((resolve, reject) => {
      probe(0, 0, () => resolve(false)).then(resolve, reject);
    });
  }, [cancelQueryRetry]);

  // A Run spans two requests. Its owner can change synchronously before
  // React commits the new graph or runs the previous view's cleanup.
  const captureConnection = useCallback(() => {
    const server = getBackendUrl();
    const repo = repoRef.current;
    const connection = connectionId.current;
    return () =>
      connection === connectionId.current && repo === repoRef.current && server === getBackendUrl();
  }, []);

  const withRouteCooldown = useCallback(
    async <T,>(
      route: 'Query' | 'Search',
      request: (onRateLimit: RateLimitObserver) => Promise<T>,
    ): Promise<T> => {
      if (serverDisconnectedRef.current) throw new Error('Server disconnected');
      const key = backendCooldownKey();
      const retryAt = route === 'Query' ? queryRetryAt.current : searchRetryAt.current;
      const remainingMs = () => Math.max(0, (retryAt.get(key) ?? 0) - Date.now());
      const remaining = remainingMs();
      if (remaining > 0) {
        throw new BackendError(`${route} rate limit reached`, 429, 'rate_limited', remaining);
      }
      const current = captureConnection();
      const fallback = QUERY_READINESS_RETRY_DELAYS_MS[0];
      let observed = false;
      const onRateLimit: RateLimitObserver = (delay) => {
        observed = true;
        const deadline = Date.now() + (delay ?? fallback);
        if ((retryAt.get(key) ?? 0) > deadline) return;
        retryAt.set(key, deadline);
        // Recheck the active repository only. Never replay the failed request.
        if (
          route === 'Query' &&
          key === backendCooldownKey() &&
          (current() || queryProbeId.current)
        ) {
          void isDatabaseReady();
        }
      };
      const throttleError = (error: BackendError) => {
        // A client can also fail without a response. Never restart a wait
        // already observed at the headers when the message finally arrives.
        if (!observed) onRateLimit(error.retryAfterMs);
        const left = remainingMs();
        if (error.retryAfterMs !== undefined || left > fallback) {
          return new BackendError(error.message, 429, 'rate_limited', left);
        }
        return error;
      };
      try {
        const result = await request(onRateLimit);
        if (current()) return result;
      } catch (error) {
        // Throttles belong to the backend. Other errors belong to the initiating connection.
        if (error instanceof BackendError && error.code === 'rate_limited') {
          throw throttleError(error);
        }
        if (current()) throw error;
      }
      throw new DOMException(
        'Connection changed. The previous result was discarded.',
        'AbortError',
      );
    },
    [captureConnection, isDatabaseReady],
  );

  const runQuery = useCallback(
    (cypher: string, onRateLimit?: () => void) =>
      withRouteCooldown('Query', (observe) =>
        backendRunQuery(cypher, repoRef.current, (delay) => {
          observe(delay);
          onRateLimit?.();
        }),
      ),
    [withRouteCooldown],
  );

  const setQueryServerConnected = useCallback(
    (connected: boolean) => {
      // A late initial heartbeat can restart an exhausted schedule. Leave
      // active probes, cooldowns and an already-ready connection alone.
      if (connected && !serverDisconnectedRef.current && queryProbeId.current !== 'exhausted')
        return;
      serverDisconnectedRef.current = !connected;
      setServerDisconnected(!connected);
      if (connected) {
        void isDatabaseReady();
      } else {
        cancelPendingRequests();
        // Context queries spanning the disconnect are stale, even if the
        // same backend reconnects. Let the next send start a fresh setup.
        if (agentInitId.current) {
          agentInitId.current = null;
          setIsAgentInitializing(false);
          setIsAgentReady(false);
        }
        setQueryReadiness('unavailable');
      }
    },
    [cancelPendingRequests, isDatabaseReady],
  );

  useEffect(() => {
    if (viewMode === 'exploring' && graph) void isDatabaseReady();
    return () => {
      if (
        graph === graphRef.current &&
        currentRepo === repoRef.current &&
        serverBaseUrl === serverRef.current
      )
        invalidateQueryProbe();
    };
  }, [viewMode, graph, currentRepo, serverBaseUrl, invalidateQueryProbe, isDatabaseReady]);

  // Embedding methods — now trigger server-side via /api/embed
  const embedAbortRef = useRef<AbortController | null>(null);
  // Embeddings belong to the installed graph. An attempted switch can fail
  // and leave that graph active, including its in-flight embedding job.
  const resetEmbeddings = useCallback(() => {
    embedAbortRef.current?.abort();
    embedAbortRef.current = null;
    setEmbeddingStatus('idle');
    setEmbeddingProgress(null);
  }, []);
  useLayoutEffect(() => () => embedAbortRef.current?.abort(), []);

  const startEmbeddings = useCallback(async (): Promise<void> => {
    const repo = repoRef.current;
    if (!repo) throw new Error('No repository loaded');
    embedAbortRef.current?.abort();
    const owner = new AbortController();
    embedAbortRef.current = owner;

    setEmbeddingStatus('loading');
    setEmbeddingProgress(null);

    try {
      const { jobId } = await backendStartEmbeddings(repo);
      if (owner.signal.aborted) return;

      // Stream progress via SSE
      await new Promise<void>((resolve, reject) => {
        const stream = streamEmbeddingProgress(
          jobId,
          (progress: JobProgress) => {
            if (owner.signal.aborted) return;
            setEmbeddingProgress({ phase: progress.phase as any, percent: progress.percent });
            if (progress.phase === 'loading-model' || progress.phase === 'loading') {
              setEmbeddingStatus('loading');
            } else if (progress.phase === 'embedding') {
              setEmbeddingStatus('embedding');
            } else if (progress.phase === 'indexing') {
              setEmbeddingStatus('indexing');
            }
          },
          () => {
            if (owner.signal.aborted) return;
            setEmbeddingStatus('ready');
            setEmbeddingProgress({ phase: 'ready' as any, percent: 100 });
            resolve();
          },
          (error: string) => reject(new Error(error)),
        );
        // Closing the local subscription leaves the server job running.
        owner.signal.addEventListener(
          'abort',
          () => {
            stream.abort();
            resolve();
          },
          { once: true },
        );
      });
    } catch (error: unknown) {
      if (owner.signal.aborted) return;
      // Shared acquireRepoLock 409 is used for both analyze-held and embed-held
      // locks. Never treat it as in-progress embedding — that hid an analyze
      // occupant as a successful embed start.
      setEmbeddingStatus(embeddingStatusForStartFailure(error));
      throw error;
    } finally {
      if (embedAbortRef.current === owner) embedAbortRef.current = null;
    }
  }, []);

  const startEmbeddingsWithFallback = useCallback(() => {
    const isPlaywright =
      (typeof navigator !== 'undefined' && navigator.webdriver) ||
      (typeof import.meta !== 'undefined' &&
        typeof import.meta.env !== 'undefined' &&
        import.meta.env.VITE_PLAYWRIGHT_TEST) ||
      (typeof process !== 'undefined' && process.env.PLAYWRIGHT_TEST);
    if (isPlaywright) {
      setEmbeddingStatus('idle');
      return;
    }
    if (!shouldAutoStartEmbeddings()) {
      setEmbeddingStatus('idle');
      return;
    }
    startEmbeddings().catch((err) => {
      console.warn('Embeddings auto-start failed:', err);
    });
  }, [startEmbeddings]);

  const semanticSearch = useCallback(
    (query: string, k = 10) =>
      withRouteCooldown('Search', (observe) =>
        backendSearch(query, { limit: k, mode: 'semantic', repo: repoRef.current }, observe),
      ),
    [withRouteCooldown],
  );

  const semanticSearchWithContext = useCallback(
    (query: string, k = 5, _hops = 2) =>
      withRouteCooldown('Search', (observe) =>
        backendSearch(
          query,
          { limit: k, mode: 'semantic', enrich: true, repo: repoRef.current },
          observe,
        ),
      ),
    [withRouteCooldown],
  );

  // LLM methods
  const updateLLMSettings = useCallback((updates: Partial<LLMSettings>) => {
    setLLMSettings((prev) => {
      const next = { ...prev, ...updates };
      saveSettings(next);
      return next;
    });
  }, []);

  const refreshLLMSettings = useCallback(() => {
    setLLMSettings(loadSettings());
  }, []);

  // Agent state — agent runs on main thread now (I/O-bound, not CPU-bound)
  const agentRef = useRef<{
    agent: ReturnType<typeof createGraphRAGAgent>;
    providerCapabilities: ReturnType<typeof getProviderCapabilities>;
  } | null>(null);
  const agentInitId = useRef<symbol | null>(null);
  const chatAbortRef = useRef<AbortController | null>(null);
  const flushChatFrameRef = useRef<(() => void) | null>(null);
  const chatStateRef = useRef<'idle' | 'streaming' | 'aborting'>('idle');

  // Mirror graphMode into a ref so initializeAgent's deferred callers (lazy chat
  // init, settings-driven re-init) can read the current mode without re-creating
  // the callback; connect-flow callers pass an explicit chatOnly flag. (#2178)
  const graphModeRef = useRef(graphMode);
  useEffect(() => {
    graphModeRef.current = graphMode;
  }, [graphMode]);
  // Same trick for the display name: initializeAgent is stable, so a plain
  // `projectName` read would be trapped at the initial '' for callers that pass
  // no override (settings-saved re-init, lazy init from sendChatMessage) and
  // the system prompt would label the codebase the literal 'project'.
  const projectNameRef = useRef(projectName);
  useEffect(() => {
    projectNameRef.current = projectName;
  }, [projectName]);

  const initializeAgent = useCallback(
    async (
      overrideProjectName?: string,
      opts?: { chatOnly?: boolean; repo?: string },
    ): Promise<void> => {
      // A settings save replaces the previous provider even if setup cannot
      // finish while disconnected. The next send must use the new settings.
      agentRef.current = null;
      setIsAgentReady(false);
      const initId = Symbol();
      agentInitId.current = initId;
      const finishInit = (ready: boolean) => {
        if (initId !== agentInitId.current) return;
        agentInitId.current = null;
        setIsAgentInitializing(false);
        pendingChatInit.current?.(ready);
        pendingChatInit.current = null;
      };
      const config = getActiveProviderConfig();
      if (!config) {
        finishInit(false);
        setAgentError('Please configure an LLM provider in settings');
        return;
      }
      // Explicit flag from connect-flow callers (race-safe); otherwise fall back
      // to live mode via the ref so deferred callers stay correct too. (#2178)
      const chatOnly = opts?.chatOnly ?? graphModeRef.current === 'chatOnly';

      setIsAgentInitializing(true);
      setAgentError(null);

      // Sync repoRef so all agent backend calls target the correct repo.
      // initializeAgent can be called from App.tsx (handleServerConnect) which
      // never sets repoRef.current directly — without this, queries default to repo[0].
      // Only opts.repo may write the identity: overrideProjectName is a display
      // name, and a name-only caller must never clobber the path identity with
      // an ambiguous name (#2419).
      if (opts?.repo) {
        setCurrentRepo(opts.repo);
      }
      const repo = repoRef.current;
      const server = getBackendUrl();
      const currentRepoAndServer = () => repo === repoRef.current && server === getBackendUrl();
      // Settings changes can also supersede initialization for the same repository.
      const currentInit = () =>
        initId === agentInitId.current && !serverDisconnectedRef.current && currentRepoAndServer();

      let initialized = false;
      try {
        const effectiveProjectName = overrideProjectName || projectNameRef.current || 'project';

        // Build backend interface for Graph RAG tools
        const { createGraphRAGAgent } = await import('../core/llm/agent');
        const { buildCodebaseContext } = await import('../core/llm/context-builder');
        if (!currentInit()) return;

        // Agent tools and Run spend the same query allowance. Keep this
        // callback bound to the repository the agent was initialized for.
        const executeQuery = (cypher: string) => {
          if (!currentRepoAndServer()) return Promise.reject(new Error('Repository changed'));
          return runQuery(cypher);
        };
        const codebaseContext = await buildCodebaseContext(async (cypher) => {
          if (!currentInit()) throw new Error('Agent initialization canceled');
          return executeQuery(cypher);
        }, effectiveProjectName);
        if (!currentInit()) return;

        // File tools have no query or search cooldown. Capture each call so the
        // agent can be reused on reconnect without forwarding old replies or errors.
        const withFileConnection = async <T,>(request: () => Promise<T>) => {
          if (serverDisconnectedRef.current) throw new Error('Server disconnected');
          if (!currentRepoAndServer()) throw new Error('Repository changed');
          const current = captureConnection();
          return request().finally(() => {
            if (!current()) {
              throw new Error('Connection changed. The previous result was discarded.');
            }
          });
        };

        const backend = {
          isDisconnected: () => serverDisconnectedRef.current,
          executeQuery,
          search: (query: string, opts?: SearchOptions) =>
            withRouteCooldown('Search', (observe) => {
              if (!currentRepoAndServer()) throw new Error('Repository changed');
              return backendSearchWithMetadata(query, { ...opts, repo }, observe);
            }),
          grep: (pattern: string, limit?: number, opts?: GrepOptions) =>
            withFileConnection(() => backendGrep(pattern, repo, limit, opts)),
          readFile: (filePath: string) =>
            withFileConnection(async () => (await backendReadFile(filePath, { repo })).content),
        };

        agentRef.current = {
          agent: createGraphRAGAgent(config, backend, codebaseContext, chatOnly),
          providerCapabilities: getProviderCapabilities(config.provider),
        };
        initialized = true;
        setIsAgentReady(true);
        setAgentError(null);
        debugLog('agent', 'agent initialized successfully');
      } catch (error) {
        if (!currentInit()) return;
        const message = error instanceof Error ? error.message : String(error);
        setAgentError(message);
        setIsAgentReady(false);
      } finally {
        finishInit(initialized);
      }
    },
    [captureConnection, runQuery, setCurrentRepo, withRouteCooldown],
  );

  const sendChatMessage = useCallback(
    async (message: string): Promise<void> => {
      // A stopped reply that is still unwinding ('aborting') does not block
      // a new message: Stop hands the Send button back at once, and that
      // reply's `finally` leaves the chat state alone once another has begun.
      if (chatStateRef.current === 'streaming') return;

      // Refresh Code panel for the new question: keep user-pinned refs, clear old AI citations
      clearAICodeReferences();
      // Also clear previous tool-driven AI highlights (highlight_in_graph)
      clearAIToolHighlights();

      if (!isAgentReady || agentInitId.current) {
        // A settings save can supersede lazy setup. Wait for the winning
        // initialization without starting another one or replaying a message.
        const startingChat = chatSnapshotRef.current;
        const connection = connectionId.current;
        const server = getBackendUrl();
        const ready = await new Promise<boolean>((resolve, reject) => {
          pendingChatInit.current?.(false);
          setIsChatLoading(true);
          pendingChatInit.current = (initialized) => {
            setIsChatLoading(false);
            resolve(initialized);
          };
          if (!agentInitId.current) initializeAgent().catch(reject);
        });
        while (graphVerification.current) await graphVerification.current;
        if (
          !ready ||
          connection !== connectionId.current ||
          server !== getBackendUrl() ||
          chatSnapshotRef.current !== startingChat
        ) {
          return;
        }
      }

      // Settings may have changed while a lazy send was suspended. History
      // and streaming must both use the provider that built the winning agent.
      if (!agentRef.current) return;
      const { agent, providerCapabilities } = agentRef.current;

      // Add user message
      const userMessage: ChatMessage = {
        id: `user-${Date.now()}`,
        role: 'user',
        content: message,
        timestamp: Date.now(),
      };
      const conversation = [...chatSnapshotRef.current.messages, userMessage];
      setChatMessages(conversation);

      // If embeddings are running and we're currently creating the vector index,
      // avoid a confusing "Embeddings not ready" error and give a clear wait message.
      if (embeddingStatus === 'indexing') {
        const assistantMessage: ChatMessage = {
          id: `assistant-${Date.now()}`,
          role: 'assistant',
          content: i18n.t('common:chat.waitForVectorIndex'),
          timestamp: Date.now(),
        };
        setChatMessages([...conversation, assistantMessage]);
        setAgentError(null);
        setIsChatLoading(false);
        setCurrentToolCalls([]);
        return;
      }

      setIsChatLoading(true);
      chatStateRef.current = 'streaming';
      setCurrentToolCalls([]);

      chatAbortRef.current?.abort();
      const chatAbortController = new AbortController();
      chatAbortRef.current = chatAbortController;

      // Prepare message history for agent (convert our format to AgentMessage format)
      const history: AgentMessage[] = conversation.flatMap<AgentMessage>((m) => {
        if (m.role === 'user') {
          return [{ role: 'user', content: m.content }];
        }
        if (m.role === 'tool') {
          return m.toolCallId
            ? [{ role: 'tool', content: m.content, toolCallId: m.toolCallId }]
            : [];
        }
        if (providerCapabilities.preserveAssistantTranscript && m.historyMessages?.length) {
          return m.historyMessages;
        }
        return [{ role: 'assistant', content: m.content }];
      });

      // Create placeholder for assistant response
      const replyTimestamp = Date.now();
      const assistantMessageId = `assistant-${replyTimestamp}`;
      // Use an ordered steps array to preserve execution order (reasoning → tool → reasoning → tool → answer)
      const stepsForMessage: MessageStep[] = [];
      // Keep toolCalls for backwards compat and currentToolCalls state
      const toolCallsForMessage: ToolCallInfo[] = [];
      let stepCounter = 0;
      let assistantHistoryMessages: ChatMessage['historyMessages'];

      // Helper to update the message with current steps
      const updateMessage = () => {
        // Once this reply is aborted (Stop, Clear, or a repo switch) its late
        // frames must not write into whatever conversation is showing now.
        if (chatAbortController.signal.aborted) return;
        // Build content from steps for backwards compatibility
        const contentParts = stepsForMessage
          .filter((s) => s.type === 'reasoning' || s.type === 'content')
          .map((s) => s.content)
          .filter(Boolean);
        const content = contentParts.join('\n\n');

        const messages: ChatMessage[] = [
          ...conversation,
          {
            id: assistantMessageId,
            role: 'assistant',
            content,
            historyMessages: assistantHistoryMessages,
            steps: [...stepsForMessage],
            toolCalls: [...toolCallsForMessage],
            timestamp: replyTimestamp,
          },
        ];
        setChatMessages(messages);
      };
      let rafHandle: number | null = null;
      const flushMessageUpdate = () => {
        if (rafHandle === null) return;
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
        updateMessage();
      };
      flushChatFrameRef.current = flushMessageUpdate;
      const scheduleMessageUpdate = () => {
        if (rafHandle !== null) return;
        rafHandle = requestAnimationFrame(() => {
          rafHandle = null;
          updateMessage();
        });
      };

      try {
        const onChunk = (chunk: AgentStreamChunk) => {
          switch (chunk.type) {
            case 'reasoning':
              // LLM's thinking/reasoning - accumulate contiguous reasoning
              if (chunk.reasoning) {
                const lastStep = stepsForMessage[stepsForMessage.length - 1];
                if (lastStep && lastStep.type === 'reasoning') {
                  // Append to existing reasoning step
                  stepsForMessage[stepsForMessage.length - 1] = {
                    ...lastStep,
                    content: (lastStep.content || '') + chunk.reasoning,
                  };
                } else {
                  // Create new reasoning step (after tool calls or at start)
                  stepsForMessage.push({
                    id: `step-${stepCounter++}`,
                    type: 'reasoning',
                    content: chunk.reasoning,
                  });
                }
                scheduleMessageUpdate();
              }
              break;

            case 'content':
              // Final answer content - accumulate into contiguous content step
              if (chunk.content) {
                // Only append if the LAST step is a content step (contiguous streaming)
                const lastStep = stepsForMessage[stepsForMessage.length - 1];
                if (lastStep && lastStep.type === 'content') {
                  // Append to existing content step
                  stepsForMessage[stepsForMessage.length - 1] = {
                    ...lastStep,
                    content: (lastStep.content || '') + chunk.content,
                  };
                } else {
                  // Create new content step (after tool calls or at start)
                  stepsForMessage.push({
                    id: `step-${stepCounter++}`,
                    type: 'content',
                    content: chunk.content,
                  });
                }
                scheduleMessageUpdate();

                // Parse inline grounding references and add them to the Code References panel.
                // Supports: [[file.ts:10-25]] (file refs) and [[Class:View]] (node refs)
                const currentContentStep = stepsForMessage[stepsForMessage.length - 1];
                const fullText =
                  currentContentStep && currentContentStep.type === 'content'
                    ? currentContentStep.content || ''
                    : '';

                // Pattern 1: File refs - [[path/file.ext]] or [[path/file.ext:line]] or [[path/file.ext:line-line]]
                // Line numbers are optional
                const fileRefRegex = new RegExp(FILE_REF_REGEX.source, FILE_REF_REGEX.flags);
                let fileMatch: RegExpExecArray | null;
                while ((fileMatch = fileRefRegex.exec(fullText)) !== null) {
                  const rawPath = fileMatch[1].trim();
                  const startLine1 = fileMatch[2] ? parseInt(fileMatch[2], 10) : undefined;
                  const endLine1 = fileMatch[3] ? parseInt(fileMatch[3], 10) : startLine1;

                  const resolvedPath = resolveFilePath(rawPath);
                  if (!resolvedPath) continue;

                  const startLine0 =
                    startLine1 !== undefined ? Math.max(0, startLine1 - 1) : undefined;
                  const endLine0 = endLine1 !== undefined ? Math.max(0, endLine1 - 1) : startLine0;
                  const nodeId = findFileNodeId(resolvedPath);

                  addCodeReference({
                    filePath: resolvedPath,
                    startLine: startLine0,
                    endLine: endLine0,
                    nodeId,
                    label: 'File',
                    name: resolvedPath.split('/').pop() ?? resolvedPath,
                    source: 'ai',
                  });
                }

                // Pattern 2: Node refs - [[Type:Name]] or [[graph:Type:Name]]
                const nodeRefRegex = new RegExp(NODE_REF_REGEX.source, NODE_REF_REGEX.flags);
                let nodeMatch: RegExpExecArray | null;
                while ((nodeMatch = nodeRefRegex.exec(fullText)) !== null) {
                  const nodeType = nodeMatch[1];
                  const nodeName = nodeMatch[2].trim();

                  // Find node in graph
                  if (!graph) continue;
                  const node = graph.nodes.find(
                    (n) => n.label === nodeType && n.properties.name === nodeName,
                  );
                  if (!node || !node.properties.filePath) continue;

                  const resolvedPath = resolveFilePath(node.properties.filePath);
                  if (!resolvedPath) continue;

                  addCodeReference({
                    filePath: resolvedPath,
                    startLine:
                      typeof node.properties.startLine === 'number'
                        ? node.properties.startLine
                        : undefined,
                    endLine:
                      typeof node.properties.endLine === 'number'
                        ? node.properties.endLine
                        : undefined,
                    nodeId: node.id,
                    label: node.label,
                    name: node.properties.name,
                    source: 'ai',
                  });
                }
              }
              break;

            case 'tool_call':
              if (chunk.toolCall) {
                const tc = chunk.toolCall;
                toolCallsForMessage.push(tc);
                // Add tool call as a step (in order with reasoning)
                stepsForMessage.push({
                  id: `step-${stepCounter++}`,
                  type: 'tool_call',
                  toolCall: tc,
                });
                setCurrentToolCalls((prev) => [...prev, tc]);
                scheduleMessageUpdate();
              }
              break;

            case 'tool_result':
              if (chunk.toolCall) {
                const tc = chunk.toolCall;
                // Update the tool call status in toolCallsForMessage
                let idx = toolCallsForMessage.findIndex((t) => t.id === tc.id);
                if (idx < 0) {
                  idx = toolCallsForMessage.findIndex(
                    (t) => t.name === tc.name && t.status === 'running',
                  );
                }
                if (idx < 0) {
                  idx = toolCallsForMessage.findIndex((t) => t.name === tc.name && !t.result);
                }
                if (idx >= 0 && toolCallsForMessage[idx].status !== 'stopped') {
                  toolCallsForMessage[idx] = {
                    ...toolCallsForMessage[idx],
                    result: tc.result,
                    status: 'completed',
                  };
                }

                // Also update the tool call in steps
                const stepIdx = stepsForMessage.findIndex(
                  (s) =>
                    s.type === 'tool_call' &&
                    s.toolCall &&
                    (s.toolCall.id === tc.id ||
                      (s.toolCall.name === tc.name && s.toolCall.status === 'running')),
                );
                if (
                  stepIdx >= 0 &&
                  stepsForMessage[stepIdx].toolCall &&
                  stepsForMessage[stepIdx].toolCall!.status !== 'stopped'
                ) {
                  stepsForMessage[stepIdx] = {
                    ...stepsForMessage[stepIdx],
                    toolCall: {
                      ...stepsForMessage[stepIdx].toolCall!,
                      result: tc.result,
                      status: 'completed',
                    },
                  };
                }

                // Update currentToolCalls
                setCurrentToolCalls((prev) => {
                  let targetIdx = prev.findIndex((t) => t.id === tc.id);
                  if (targetIdx < 0) {
                    targetIdx = prev.findIndex((t) => t.name === tc.name && t.status === 'running');
                  }
                  if (targetIdx < 0) {
                    targetIdx = prev.findIndex((t) => t.name === tc.name && !t.result);
                  }
                  if (targetIdx >= 0) {
                    const target = prev[targetIdx];
                    if (target.status === 'stopped') return prev;
                    return prev.map((t, i) =>
                      i === targetIdx ? { ...t, result: tc.result, status: 'completed' } : t,
                    );
                  }
                  return prev;
                });

                scheduleMessageUpdate();

                // Parse highlight marker from tool results
                if (tc.result) {
                  const highlightMatch = tc.result.match(/\[HIGHLIGHT_NODES:([^\]]+)\]/);
                  if (highlightMatch) {
                    const rawIds = highlightMatch[1]
                      .split(',')
                      .map((id: string) => id.trim())
                      .filter(Boolean);
                    if (rawIds.length > 0 && graph) {
                      const matchedIds = new Set<string>();
                      const graphNodeIdSet = new Set(graph.nodes.map((n) => n.id));

                      for (const rawId of rawIds) {
                        if (graphNodeIdSet.has(rawId)) {
                          matchedIds.add(rawId);
                        } else {
                          const found = graph.nodes.find(
                            (n) => n.id.endsWith(rawId) || n.id.endsWith(':' + rawId),
                          )?.id;
                          if (found) {
                            matchedIds.add(found);
                          }
                        }
                      }

                      if (matchedIds.size > 0) {
                        setAIToolHighlightedNodeIds(matchedIds);
                      }
                    } else if (rawIds.length > 0) {
                      setAIToolHighlightedNodeIds(new Set(rawIds));
                    }
                  }

                  // Parse impact marker from tool results
                  const impactMatch = tc.result.match(/\[IMPACT:([^\]]+)\]/);
                  if (impactMatch) {
                    const rawIds = impactMatch[1]
                      .split(',')
                      .map((id: string) => id.trim())
                      .filter(Boolean);
                    if (rawIds.length > 0 && graph) {
                      const matchedIds = new Set<string>();
                      const graphNodeIdSet = new Set(graph.nodes.map((n) => n.id));

                      for (const rawId of rawIds) {
                        if (graphNodeIdSet.has(rawId)) {
                          matchedIds.add(rawId);
                        } else {
                          const found = graph.nodes.find(
                            (n) => n.id.endsWith(rawId) || n.id.endsWith(':' + rawId),
                          )?.id;
                          if (found) {
                            matchedIds.add(found);
                          }
                        }
                      }

                      if (matchedIds.size > 0) {
                        setBlastRadiusNodeIds(matchedIds);
                      }
                    } else if (rawIds.length > 0) {
                      setBlastRadiusNodeIds(new Set(rawIds));
                    }
                  }
                }
              }
              break;

            case 'error':
              setAgentError(chunk.error ?? 'Unknown error');
              break;

            case 'done':
              assistantHistoryMessages = providerCapabilities.preserveAssistantTranscript
                ? chunk.historyMessages
                : undefined;
              // Finalize the assistant message - just call updateMessage one more time
              scheduleMessageUpdate();
              break;
          }
        };

        // Stream agent response using the full streaming generator
        // (handles reasoning, tool_call, tool_result, content, and done events)
        const { streamAgentResponse } = await import('../core/llm/agent');
        for await (const chunk of streamAgentResponse(agent, history, {
          captureHistory: providerCapabilities.preserveAssistantTranscript,
          signal: chatAbortController.signal,
        })) {
          // Let the generator wait instead of applying chunks from a graph
          // whose identity is still under verification.
          while (graphVerification.current) await graphVerification.current;
          // Once this reply is aborted (Stop, Clear, or a repo switch), none of
          // its late chunks may touch the UI: besides the message, they add
          // code references, highlight nodes and set errors, which would land
          // in whatever repo is showing now.
          if (chunk.type === 'cancelled' || chatAbortController.signal.aborted) {
            break;
          }
          onChunk(chunk);
        }
      } catch (error) {
        while (graphVerification.current) await graphVerification.current;
        if (!chatAbortController.signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          setAgentError(message);
        }
      } finally {
        flushMessageUpdate();
        if (flushChatFrameRef.current === flushMessageUpdate) flushChatFrameRef.current = null;
        // Only the current reply returns the chat to idle. One that was
        // stopped (Stop, Clear, or leaving the conversation) may still be
        // unwinding after a new message went out, and must not end that one.
        // Stop and Clear null the ref, and a new send replaces it.
        const current = chatAbortRef.current;
        if ((!current && !pendingChatInit.current) || current === chatAbortController) {
          chatStateRef.current = 'idle';
          setIsChatLoading(false);
          setCurrentToolCalls([]);
        }
      }
    },
    [
      setChatMessages,
      isAgentReady,
      initializeAgent,
      resolveFilePath,
      findFileNodeId,
      addCodeReference,
      clearAICodeReferences,
      clearAIToolHighlights,
      graph,
      embeddingStatus,
    ],
  );

  const stopChatResponse = useCallback(() => {
    if (pendingChatInit.current) return cancelPendingSend();
    if (!chatAbortRef.current) return;

    // Include chunks that arrived before Stop, then reject anything later.
    flushChatFrameRef.current?.();
    flushChatFrameRef.current = null;
    chatStateRef.current = 'aborting';
    chatAbortRef.current.abort();
    chatAbortRef.current = null;

    const stoppedLabel = i18n.t('chat:stopped');
    setCurrentToolCalls((prev) => prev.map((tc) => markToolCallStopped(tc, stoppedLabel)));
    setChatMessages(markReplyStopped(chatSnapshotRef.current.messages, stoppedLabel));
    setIsChatLoading(false);
  }, [setChatMessages, cancelPendingSend]);

  const clearChat = useCallback(() => {
    cancelPendingSend();
    flushChatFrameRef.current = null;
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    chatStateRef.current = 'idle';
    setChatMessages([]);
    setCurrentToolCalls([]);
    setAgentError(null);
    setIsChatLoading(false);
  }, [setChatMessages, cancelPendingSend]);

  const [chatHistory] = useState(createChatHistorySession);

  // The current conversation as it stands, saved under its own key, with a
  // reply still streaming saved as stopped. For leaving a conversation while
  // a reply streams: the save effects below would otherwise only write it
  // once that reply settles, under whatever key is current by then.
  const saveStreamingChat = useCallback(() => {
    if (chatStateRef.current !== 'streaming') return;
    flushChatFrameRef.current?.();
    const { key, messages } = chatSnapshotRef.current;
    if (key)
      chatHistory.saveSnapshot(
        key,
        markReplyStopped(messages, i18n.t('chat:stopped')),
        'streaming',
      );
  }, [chatHistory]);

  // Leaving the current conversation (a repo switch or a new connect) while a
  // reply streams: save its partial turn under its own key, then stop the
  // reply, or its late chunks land in whatever is shown next (messages, code
  // references, highlights). As with Stop, a message can go out right away:
  // the stopped reply's `finally` leaves a newer reply's state alone.
  const leaveStreamingChat = useCallback(() => {
    if (chatStateRef.current !== 'streaming') return cancelPendingSend();
    saveStreamingChat();
    stopChatResponse();
  }, [saveStreamingChat, stopChatResponse, cancelPendingSend]);

  const lastChatRepo = useRef<{ path: string; selector?: string } | undefined>(undefined);
  const restoreChatHistory = useCallback(
    (serverUrl: string, repoIdentity: string, branch?: string) => {
      leaveStreamingChat();
      const key = chatHistoryKey(serverUrl, repoIdentity, branch);
      const previous = lastChatRepo.current;
      // Retain both sides of the last successful path lookup. Either
      // connection can be the one which proved the alias.
      const selector = isCurrentRepo(repoIdentity) ? currentSelector.current : undefined;
      lastChatRepo.current = { path: repoIdentity, selector };
      // Re-analysis reconnects the same index. Its stored copy may be stale
      // or unavailable, so keep the live messages for a matching key.
      const previousKey = chatSnapshotRef.current.key;
      if (key && key === previousKey) return;
      // Carry live messages across verified aliases or Windows spelling
      // changes only on the same server and branch.
      if (
        key &&
        previous &&
        (sameRepoPath(repoIdentity, previous.path) ||
          sameRepoPath(repoIdentity, previous.selector) ||
          sameRepoPath(previous.path, selector)) &&
        chatHistoryKey(serverUrl, previous.path, branch) === previousKey
      ) {
        chatHistory.linkAliases(previousKey, key, chatSnapshotRef.current.messages);
        setChatMessages(chatSnapshotRef.current.messages, key);
        return;
      }
      setChatMessages(chatHistory.load(key), key);
    },
    [chatHistory, isCurrentRepo, leaveStreamingChat, setChatMessages],
  );

  // Save the conversation once each turn settles, so a long answer is
  // written once rather than on every token. Clearing the chat saves an
  // empty list, which removes the stored copy.
  useEffect(() => {
    if (!chatStorageKey || isChatLoading || chatStorageKey !== chatSnapshotRef.current.key) return;
    chatHistory.saveSnapshot(chatStorageKey, chatMessages, 'settled');
  }, [chatHistory, chatStorageKey, chatMessages, isChatLoading]);

  // While a reply streams, also save each time a message is added: the
  // question as soon as it is sent, then the reply as it starts. This is what
  // a reload mid-reply restores; the page-leave save below adds the reply's
  // latest text when the browser gives it the chance.
  const chatMessageCount = chatMessages.length;
  useEffect(() => {
    if (!chatStorageKey || !isChatLoading || chatStorageKey !== chatSnapshotRef.current.key) return;
    chatHistory.saveSnapshot(
      chatStorageKey,
      markReplyStopped(chatSnapshotRef.current.messages, i18n.t('chat:stopped')),
      'streaming',
    );
  }, [chatHistory, chatStorageKey, chatMessageCount, isChatLoading]);

  // A reload or tab close in the middle of a reply: save what it has so far.
  useEffect(() => {
    window.addEventListener('pagehide', saveStreamingChat);
    window.addEventListener('beforeunload', saveStreamingChat);
    return () => {
      window.removeEventListener('pagehide', saveStreamingChat);
      window.removeEventListener('beforeunload', saveStreamingChat);
    };
  }, [saveStreamingChat]);

  // Invalidate old requests synchronously, before React commits the new graph.
  const repoSession = useRef(0);
  const getRepoSession = useCallback(() => repoSession.current, []);
  const loadGraphAbortRef = useRef<AbortController | null>(null);
  const invalidateRepoSession = useCallback(() => {
    ++repoSession.current;
    agentInitId.current = null;
    cancelPendingRequests();
    loadGraphAbortRef.current?.abort();
    loadGraphAbortRef.current = null;
  }, [cancelPendingRequests]);
  useLayoutEffect(() => invalidateRepoSession, [invalidateRepoSession]);

  // End the old session before changing graph or repository identity.
  // restoreChatHistory selects the next conversation, retaining live messages
  // when re-analysis reconnects the same index.
  const resetRepoState = useCallback(
    (options?: { preserveEmbeddings?: boolean }) => {
      invalidateRepoSession();
      leaveStreamingChat();
      if (!options?.preserveEmbeddings) resetEmbeddings();
      agentRef.current = null;
      setIsAgentReady(false);
      setIsAgentInitializing(false);
      setAgentError(null);
      setCurrentToolCalls([]);
      setHighlightedNodeIds(new Set());
      clearAIToolHighlights();
      clearAICitationHighlights();
      clearBlastRadius();
      clearAnimations();
      setSelectedNode(null);
      setQueryResult(null);
      setCodeReferences([]);
      setCodePanelOpen(false);
      setCodeReferenceFocus(null);
    },
    [
      invalidateRepoSession,
      leaveStreamingChat,
      resetEmbeddings,
      setHighlightedNodeIds,
      clearAIToolHighlights,
      clearAICitationHighlights,
      clearBlastRadius,
      clearAnimations,
      setSelectedNode,
      setQueryResult,
      setCodeReferences,
      setCodePanelOpen,
      setCodeReferenceFocus,
    ],
  );

  // Switch to a different repo on the connected server
  const switchRepo = useCallback(
    async (repoName: string, options?: RepoSwitchOptions) => {
      if (!serverBaseUrl) return;

      // An ordinary switch can return to the original graph on failure.
      // A successful deletion has already removed that index from the server.
      resetRepoState({ preserveEmbeddings: !options?.afterDeletion });
      const session = repoSession.current;
      if (options?.afterDeletion) {
        setCurrentRepo(undefined);
        setProjectName('');
        setGraph(null);
        setGraphMode('full');
        setChatOnlyNodeCount(null);
      }

      setProgress({
        phase: 'extracting',
        percent: 0,
        message: i18n.t('common:progress.switchingRepository'),
        detail: i18n.t('common:progress.loadingRepository', {
          // `repoName` is a path identity — show the display name, not the path.
          repo: displayNameForIdentity(availableRepos, repoName),
        }),
      });
      setViewMode('loading');

      const failSwitch = (err: unknown) => {
        if (session !== repoSession.current) return;
        console.error('Repo switch failed:', err);
        setProgress({
          phase: 'error',
          percent: 0,
          message: i18n.t('common:progress.failedSwitchRepository'),
          detail: err instanceof Error ? err.message : i18n.t('common:progress.unknownError'),
        });
        setIsAgentReady(false);
        agentRef.current = null;
        setTimeout(() => {
          if (session !== repoSession.current) return;
          setViewMode(options?.afterDeletion ? 'onboarding' : 'exploring');
          setProgress(null);
        }, ERROR_RESET_DELAY_MS);
      };
      const installSelection = (result: ConnectResult | undefined, replaced: boolean) => {
        const connectedRepo =
          result?.repoInfo ?? availableRepos.find((repo) => repoIdentityOf(repo) === repoName);

        // Build graph for visualization
        const repoPath = connectedRepo?.repoPath ?? connectedRepo?.path;
        // Prefer the registry name, then normalize Windows \ and Unix / paths
        const pName =
          connectedRepo?.name ||
          (repoPath || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() ||
          repoName ||
          'server-project';
        const repoIdentity = repoPath || repoName || pName;
        setProjectName(pName);
        setCurrentRepo(repoName, connectedRepo);

        // In chat-only mode the graph download was skipped; the shared builder
        // keeps an empty (but non-null) graph so existing `graph?.` consumers
        // stay happy, and reports the mode + node count in lockstep.
        const built = !replaced && result ? buildGraphFromConnectResult(result) : null;
        resetEmbeddings();
        setGraph(built?.graph ?? null);
        setGraphMode(built?.graphMode ?? 'full');
        setChatOnlyNodeCount(built?.graphMode === 'chatOnly' ? built.nodeCount : null);
        return {
          connectedRepo,
          repoIdentity,
          pNameStr: pName,
          connectedChatOnly: built?.graphMode === 'chatOnly',
        };
      };

      let selection: ReturnType<typeof installSelection>;
      let replaced = false;
      try {
        const response = await connectToServer(
          serverBaseUrl,
          (phase, downloaded, total) => {
            if (session !== repoSession.current || options?.signal?.aborted) return;
            if (phase === 'validating') {
              setProgress({
                phase: 'extracting',
                percent: 5,
                message: i18n.t('common:progress.switchingRepository'),
                detail: i18n.t('common:progress.validating'),
              });
            } else if (phase === 'downloading') {
              const pct = total ? Math.round((downloaded / total) * 90) + 5 : 50;
              const mb = (downloaded / (1024 * 1024)).toFixed(1);
              setProgress({
                phase: 'extracting',
                percent: pct,
                message: i18n.t('common:progress.downloadingGraph'),
                detail: i18n.t('common:progress.downloadedMb', { mb }),
              });
            } else if (phase === 'extracting') {
              setProgress({
                phase: 'extracting',
                percent: 97,
                message: i18n.t('common:progress.processing'),
                detail: i18n.t('common:progress.extractingFileContents'),
              });
            }
          },
          options?.signal,
          repoName,
          { awaitAnalysis: true }, // enable backend hold-queue for repos still being analyzed
        ).then(
          (result) => ({ result, error: undefined, failed: false }),
          (error: unknown) => ({ result: undefined, error, failed: true }),
        );
        // A selection can outlive its original graph read. Resolve a pending
        // publication before acting on either a success or a stale failure.
        const { result, error } = response;
        if (options?.isReplaced) replaced = await options.isReplaced(error, result?.repoInfo);
        if (session !== repoSession.current || options?.signal?.aborted || result?.superseded)
          return;
        if (response.failed && !replaced) throw error;
        selection = installSelection(result, replaced);
      } catch (err: unknown) {
        failSwitch(err);
        return;
      }
      const { connectedRepo, repoIdentity, pNameStr, connectedChatOnly } = selection;
      persistPickerBookmark(pNameStr, connectedRepo);

      // Keep the explicit picker destination and bookmark. Its publication
      // owns the graph, chat and agent initialization.
      if (replaced) return;
      options?.onInstalled?.();

      // getBackendUrl() is the server connectToServer just loaded it from, and
      // `branch` tells apart two indexes of one repo path (#3199).
      restoreChatHistory(
        getBackendUrl(),
        (connectedRepo?.repoPath ?? connectedRepo?.path) || pNameStr,
        connectedRepo?.branch,
      );

      // Re-initialize agent with the new repo's graph context
      try {
        if (getActiveProviderConfig()) {
          await initializeAgent(pNameStr, { chatOnly: connectedChatOnly, repo: repoIdentity });
        }
        if (session !== repoSession.current) return;
        setViewMode('exploring');
        // A successful analysis starts embeddings with its refreshed graph.
        // On failure, the picker graph keeps that responsibility.
        if (options?.analysis) {
          // A failed picker attempt invalidates the session but keeps this
          // graph. Apply the same lifetime to deferred and running embeddings.
          const owner = new AbortController();
          embedAbortRef.current = owner;
          void options.analysis.then((status) => {
            if (owner.signal.aborted || embedAbortRef.current !== owner) return;
            embedAbortRef.current = null;
            if (status === 'failed') startEmbeddingsWithFallback();
          });
        } else {
          startEmbeddingsWithFallback();
        }
        setProgress(null);
      } catch (err) {
        if (session !== repoSession.current) return;
        console.warn('Failed to initialize agent:', err);
        setIsAgentReady(false);
        agentRef.current = null;
        setAgentError('Failed to initialize agent');
        setViewMode('exploring');
        setProgress(null);
      }
    },
    [
      serverBaseUrl,
      availableRepos,
      setProgress,
      setViewMode,
      setProjectName,
      setGraph,
      setGraphMode,
      setChatOnlyNodeCount,
      initializeAgent,
      startEmbeddingsWithFallback,
      resetEmbeddings,
      resetRepoState,
      restoreChatHistory,
      setCurrentRepo,
    ],
  );

  // Load the full graph for the current repo after a chat-only connection.
  // This is the escape hatch behind the chat-only empty state (#2178). It
  // forces `skipGraph: false` so the size-based auto-detect cannot re-skip it.
  // The override is session-scoped (deliberately NOT persisted to the URL): a
  // persisted `?skipGraph=0` would leak onto a different repo via the other
  // connect entry points and could silently re-trigger the hang on refresh.
  const loadGraphAnyway = useCallback(async (): Promise<void> => {
    if (!serverBaseUrl) return;
    // Guard against a double-trigger (rapid double-click or a racing
    // programmatic call) starting two concurrent full-graph downloads.
    if (loadGraphAbortRef.current) return;
    const repo = repoRef.current;
    const controller = new AbortController();
    loadGraphAbortRef.current = controller;

    setProgress({
      phase: 'extracting',
      percent: 0,
      message: i18n.t('common:progress.downloadingGraph'),
      detail: i18n.t('common:progress.validating'),
    });
    setViewMode('loading');

    try {
      const result = await connectToServer(
        serverBaseUrl,
        (phase, downloaded, total) => {
          if (controller.signal.aborted) return;
          if (phase === 'downloading') {
            const pct = total ? Math.round((downloaded / total) * 90) + 5 : 50;
            const mb = (downloaded / (1024 * 1024)).toFixed(1);
            setProgress({
              phase: 'extracting',
              percent: pct,
              message: i18n.t('common:progress.downloadingGraph'),
              detail: i18n.t('common:progress.downloadedMb', { mb }),
            });
          }
        },
        controller.signal,
        repo,
        { awaitAnalysis: true, skipGraph: false },
      );

      // A pending publication can retire even a same-path full download.
      while (graphVerification.current) await graphVerification.current;
      if (controller.signal.aborted || repoRef.current !== repo || result.superseded) return;

      const built = buildGraphFromConnectResult(result);
      installedRepo.current = result.repoInfo;
      setGraph(built.graph);
      setGraphMode(built.graphMode);
      // Full download succeeded → leave chat-only mode; clear the cached count.
      setChatOnlyNodeCount(built.graphMode === 'chatOnly' ? built.nodeCount : null);

      setProgress(null);
      setViewMode('exploring');

      // The graph is now loaded — re-init the agent so its system prompt drops
      // the chat-only note (#2178, KTD2). Guarded on a configured provider, like
      // switchRepo; runs inside the mounted/stale guard above.
      if (getActiveProviderConfig()) {
        // Pass the display name explicitly — initializeAgent's stable
        // closure traps `projectName` at its initial '', so relying on the
        // state fallback would label the prompt the literal 'project'. The
        // path identity travels separately via opts.repo.
        await initializeAgent(repo ? displayNameForIdentity(availableRepos, repo) : undefined, {
          chatOnly: false,
          repo,
        });
      }
    } catch (err) {
      if (controller.signal.aborted || repoRef.current !== repo) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      console.error('Load graph anyway failed:', err);
      // Stay in chat-only mode (the overlay reappears) and return to the view.
      setProgress(null);
      setViewMode('exploring');
    } finally {
      if (loadGraphAbortRef.current === controller) loadGraphAbortRef.current = null;
    }
  }, [
    serverBaseUrl,
    availableRepos,
    setProgress,
    setViewMode,
    setGraph,
    setGraphMode,
    setChatOnlyNodeCount,
    initializeAgent,
  ]);

  const removeCodeReference = useCallback(
    (id: string) => {
      setCodeReferences((prev) => {
        const ref = prev.find((r) => r.id === id);
        const newRefs = prev.filter((r) => r.id !== id);

        // Remove AI citation highlight if this was the only AI reference to that node
        if (ref?.nodeId && ref.source === 'ai') {
          const stillReferenced = newRefs.some((r) => r.nodeId === ref.nodeId && r.source === 'ai');
          if (!stillReferenced) {
            setAICitationHighlightedNodeIds((prev) => {
              const next = new Set(prev);
              next.delete(ref.nodeId!);
              return next;
            });
          }
        }

        // Auto-close panel if no references left AND no selection in top viewer
        if (newRefs.length === 0 && !selectedNode) {
          setCodePanelOpen(false);
        }

        return newRefs;
      });
    },
    [selectedNode],
  );

  const clearCodeReferences = useCallback(() => {
    setCodeReferences([]);
    setCodePanelOpen(false);
    setCodeReferenceFocus(null);
  }, []);

  const value: AppState = {
    viewMode,
    setViewMode,
    graph,
    setGraph,
    selectedNode,
    setSelectedNode,
    isRightPanelOpen,
    setRightPanelOpen,
    rightPanelTab,
    setRightPanelTab,
    openCodePanel,
    openChatPanel,
    helpDialogBoxOpen,
    setHelpDialogBoxOpen,
    visibleLabels,
    toggleLabelVisibility,
    visibleEdgeTypes,
    toggleEdgeVisibility,
    depthFilter,
    setDepthFilter,
    graphViewMode,
    setGraphViewMode,
    graphMode,
    setGraphMode,
    chatOnlyNodeCount,
    setChatOnlyNodeCount,
    highlightedNodeIds,
    setHighlightedNodeIds,
    aiCitationHighlightedNodeIds,
    aiToolHighlightedNodeIds,
    blastRadiusNodeIds,
    isAIHighlightsEnabled,
    toggleAIHighlights,
    clearAIToolHighlights,
    clearAICitationHighlights,
    clearBlastRadius,
    queryResult,
    setQueryResult,
    clearQueryHighlights,
    // Node animations
    animatedNodes,
    triggerNodeAnimation,
    clearAnimations,
    progress,
    setProgress,
    projectName,
    setProjectName,
    currentRepo,
    // Multi-repo switching
    serverBaseUrl,
    setServerBaseUrl: selectServer,
    availableRepos,
    setAvailableRepos,
    switchRepo,
    setCurrentRepo,
    getInstalledRepo,
    graphVerification,
    resetRepoState,
    getRepoSession,
    isCurrentRepo,
    loadGraphAnyway,
    runQuery,
    captureConnection,
    isDatabaseReady,
    queryReadiness,
    serverDisconnected,
    setQueryServerConnected,
    // Embedding state and methods
    embeddingStatus,
    embeddingProgress,
    startEmbeddings,
    startEmbeddingsWithFallback,
    semanticSearch,
    semanticSearchWithContext,
    isEmbeddingReady: embeddingStatus === 'ready',
    // LLM/Agent state
    llmSettings,
    updateLLMSettings,
    isSettingsPanelOpen,
    setSettingsPanelOpen,
    isAgentReady,
    isAgentInitializing,
    agentError,
    // Chat state
    chatMessages,
    isChatLoading,
    currentToolCalls,
    // LLM methods
    refreshLLMSettings,
    initializeAgent,
    sendChatMessage,
    stopChatResponse,
    clearChat,
    restoreChatHistory,
    // Code References Panel
    codeReferences,
    isCodePanelOpen,
    setCodePanelOpen,
    addCodeReference,
    resolveFilePath,
    removeCodeReference,
    clearAICodeReferences,
    clearCodeReferences,
    codeReferenceFocus,
  };

  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
};

export const useAppState = (): AppState => {
  const context = useContext(AppStateContext);
  if (!context) {
    throw new Error('useAppState must be used within AppStateProvider');
  }
  return context;
};
