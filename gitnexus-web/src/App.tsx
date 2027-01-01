import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { AppStateProvider, useAppState } from './hooks/useAppState';
import { GraphVerificationContext, useGraphVerification } from './hooks/useGraphRequest';
import { useAnalysisRetry, useRetryDeadline } from './hooks/useAnalysisRetry';
import { DropZone } from './components/DropZone';
import { LoadingOverlay } from './components/LoadingOverlay';
import { Header } from './components/Header';
import type { AnalysisReceipt } from './components/RepoAnalyzer';
import { GraphCanvas, GraphCanvasHandle } from './components/GraphCanvas';
import { RightPanel } from './components/RightPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { StatusBar } from './components/StatusBar';
import { FileTreePanel } from './components/FileTreePanel';
import { CodeReferencesPanel } from './components/CodeReferencesPanel';
import { ExecutionDashboard } from './components/ExecutionDashboard';
import { getActiveProviderConfig } from './core/llm/settings-service';
import { buildGraphFromConnectResult } from './lib/apply-connect-result';
import { replaceRepoBookmark, repoPathKey, sameRepoPath } from './lib/repo-bookmark';
import {
  connectToServer,
  fetchRepos,
  fetchServerInfo,
  getBackendUrl,
  getBackendSelectionSignal,
  getAnalyzeStatus,
  repoIdentity as getRepoIdentity,
  normalizeServerUrl,
  connectHeartbeat,
  BackendError,
  type BackendRepo,
  type ConnectResult,
  type ServerInfo,
} from './services/backend-client';
import {
  ERROR_RESET_DELAY_MS,
  UPDATE_DISMISSED_VERSION_KEY,
  UPDATE_INFO_REFETCH_MS,
} from './config/ui-constants';
import { parseSkipGraphParam } from './lib/graph-load-decision';
import { formatBackendError } from './i18n/error-messages';
import { useTranslation } from 'react-i18next';

/** Positional shell shared by the fixed bottom banners (reconnect, update). */
const BOTTOM_BANNER_CLASS =
  'fixed bottom-12 left-1/2 z-50 -translate-x-1/2 rounded-lg border px-4 py-2 text-sm shadow-lg backdrop-blur';

/**
 * Restore-param preference for the auto-connect effect: `repo` carries the
 * server-resolved path identity (restores the exact repo even when duplicate
 * display names exist, #2419), while older `project`-only URLs degrade to a
 * name-based restore. Exported for direct unit testing — no test harness
 * renders <App/>.
 */
export const pickRestoreRepo = (params: URLSearchParams): string | undefined =>
  params.get('repo') ?? params.get('project') ?? undefined;

const isOpsView = (): boolean => {
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).get('view') === 'ops';
};

async function loadAnalyzedGraph(
  url: string,
  repo: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
  refreshAnalysisRepos: () => Promise<BackendRepo[] | undefined> | undefined,
  onRetryAt: (deadline: number) => void,
) {
  for (let attempt = 0; attempt < 2 && isCurrent(); attempt++) {
    try {
      // Auto-detect graph size again. The old URL's skipGraph override
      // belongs to the previous index (#2178).
      const refresh = refreshAnalysisRepos();
      if (refresh) await refresh;
      if (!isCurrent()) return;
      return await connectToServer(url, undefined, signal, repo, { onRetryAt });
    } catch (err) {
      if (!isCurrent()) return;
      // The server may still be registering or reopening the new database.
      if (attempt !== 0 || !(err instanceof BackendError) || err.status === 429) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

type AnalysisTarget = { repo: string; receipt: AnalysisReceipt };
type GraphCheck = {
  repo?: BackendRepo;
  owner?: GraphOwner;
  publication?: AnalysisReceipt['publication'];
  check: Promise<unknown>;
  verified?: boolean;
  // A pending retry keeps the same button mounted for keyboard users.
  retry?: ((resume: boolean) => void) | null;
};
type GraphOwner = {
  repo: string;
  resolved?: string;
  controller: AbortController;
  previous?: BackendRepo;
  metadata?: Promise<BackendRepo | undefined>;
  identities?: Set<Promise<unknown>>;
  checking?: Promise<boolean>;
};
type AnalysisDownload = AnalysisTarget &
  GraphOwner & {
    session: number;
    pending: boolean;
    selection: AbortSignal;
    interrupt?: () => void;
  };
type PickerSwitch = GraphOwner & {
  replaced?: boolean;
  throttled?: BackendError;
};
type PendingSwitch = { done: Promise<void>; owner: PickerSwitch };

// Keep the requested selector and the path returned for this download.
// A picker row can predate the request and cannot prove an alias.
function graphMetadata(owner: GraphOwner, info?: BackendRepo) {
  owner.previous ??= info;
  owner.resolved = info?.repoPath ?? info?.path;
  return info;
}

function matchesRepo(owner: GraphOwner, repo: string) {
  return sameRepoPath(repo, owner.repo) || sameRepoPath(repo, owner.resolved);
}

// A completed response can be large. Stop holding it as soon as the picker
// or another analysis supersedes the download, even if a lookup is stalled.
async function waitForGraphChecks(owner: GraphOwner) {
  const { signal } = owner.controller;
  let cancel: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    cancel = resolve;
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    while (!signal.aborted && (owner.checking || owner.identities?.size)) {
      await Promise.race([
        promise,
        Promise.allSettled([owner.checking, ...(owner.identities ?? [])]),
      ]);
    }
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
  }
}

const AppContent = () => {
  const { t } = useTranslation(['common', 'errors']);
  const {
    viewMode,
    setViewMode,
    graph,
    setGraph,
    setGraphMode,
    setChatOnlyNodeCount,
    setProgress,
    setProjectName,
    progress,
    isRightPanelOpen,
    isSettingsPanelOpen,
    setSettingsPanelOpen,
    refreshLLMSettings,
    initializeAgent,
    startEmbeddingsWithFallback,
    codeReferences,
    selectedNode,
    isCodePanelOpen,
    serverBaseUrl,
    setServerBaseUrl,
    availableRepos,
    setAvailableRepos,
    switchRepo,
    currentRepo,
    setCurrentRepo,
    getInstalledRepo,
    graphVerification,
    resetRepoState,
    getRepoSession,
    isCurrentRepo,
    restoreChatHistory,
    serverDisconnected,
    setQueryServerConnected,
  } = useAppState();

  const graphCanvasRef = useRef<GraphCanvasHandle>(null);
  const [repoSessionKey, setRepoSessionKey] = useState(0);
  const mounted = useRef(true);
  const analyzeReconnect = useRef<AnalysisDownload | null>(null);
  // An unrelated download can fail or be deleted without replacing the
  // installed graph. Keep its publication until the graph actually changes.
  const installedAnalysis = useRef<AnalysisDownload | null>(null);
  const switching = useRef<PendingSwitch | null>(null);
  const lastPickerSession = useRef(0);
  const lastInstalledPicker = useRef(0);
  const [reconnect, setReconnect] = useState<{
    repo: string;
    receipt: AnalysisReceipt;
    pending: boolean;
    throttled?: BackendError;
    deadline?: number;
    focusDismiss?: boolean;
    interrupted?: boolean;
  } | null>(null);
  const { retryButton, dismissButton, mainRef, restoreRetryFocus, beginRetryFocus, repoCooldown } =
    useAnalysisRetry(reconnect?.focusDismiss);
  // The backend selection owns Retry, even after a heartbeat loss
  // has aborted its transfer. Stop listening as soon as the banner retires.
  useLayoutEffect(() => {
    const request = analyzeReconnect.current;
    if (!request || !reconnect) return;
    const cancelDownload = () => {
      if (analyzeReconnect.current !== request) return;
      request.controller.abort();
      analyzeReconnect.current = null;
      setReconnect(null);
    };
    if (request.selection.aborted) cancelDownload();
    else request.selection.addEventListener('abort', cancelDownload, { once: true });
    return () => request.selection.removeEventListener('abort', cancelDownload);
  }, [reconnect]);
  const resumeEmbeddings = useRef<(() => void) | null>(null);
  const [retiredRepo, setRetiredRepo] = useState<AnalysisTarget | null>(null);
  const [throttledPicker, setThrottledPicker] = useState<ReadonlyMap<string, number>>();
  // A graph request can come from the picker or a completed analysis. Keep
  // its deadline independent of the visible Retry action and other downloads.
  const recordRepoThrottle = (repo: string, error: BackendError) => {
    const until = Date.now() + (error.retryAfterMs ?? Infinity);
    setThrottledPicker((repos) => new Map(repos).set(repoPathKey(repo, repos), until));
  };
  const clearRepoThrottle = useCallback((repo: string) => {
    setThrottledPicker((repos) => {
      const key = repoPathKey(repo, repos);
      if (!repos?.has(key)) return repos;
      const remaining = new Map(repos);
      remaining.delete(key);
      return remaining;
    });
  }, []);
  const [verifying, setVerifying] = useState<GraphCheck[]>([]);
  // A picker opened after the terminal frame already reads the published
  // graph. Until it succeeds, recovery still belongs to the installed index.
  const pickerFor = (repo: string, publishedSession = Infinity) => {
    if (publishedSession < lastPickerSession.current) return;
    const owner = switching.current?.owner;
    return owner && matchesRepo(owner, repo) ? owner : undefined;
  };
  const getPendingGraph = () => {
    const download = analyzeReconnect.current;
    return (
      switching.current?.owner ??
      (download?.pending && !download.controller.signal.aborted ? download : undefined)
    );
  };
  const focusBeforeCheck = useRef<{ element: HTMLElement; repo: BackendRepo } | null>(null);
  const checkingGraph = verifying.some(
    ({ repo, verified }) => !verified && repo && repo === getInstalledRepo(),
  );
  useGraphVerification(checkingGraph, graphVerification);
  const activeCheck = ({ repo, owner, publication }: GraphCheck) =>
    (repo && repo === getInstalledRepo()) ||
    (owner && owner === getPendingGraph()) ||
    !!publication?.confirmation;
  const retryCheck = verifying.find(
    (entry) =>
      entry.retry !== undefined &&
      activeCheck(entry) &&
      // An explicit download owns Retry while its old graph stays paused.
      (!entry.publication || entry.publication !== reconnect?.receipt.publication) &&
      (viewMode !== 'loading' || !switching.current || entry.owner === switching.current.owner),
  );
  const retrySeconds = useRetryDeadline(
    retryCheck ? retryCheck.publication?.listRetryAt : reconnect?.deadline,
  );
  // Once the user has moved on, release any identity lookup still waiting
  // for a manual retry instead of retaining its job and graph checks.
  useLayoutEffect(() => {
    for (const entry of verifying) if (entry.retry && !activeCheck(entry)) entry.retry(false);
  });
  useLayoutEffect(() => {
    if (checkingGraph) return;
    const focus = focusBeforeCheck.current;
    focusBeforeCheck.current = null;
    if (
      focus?.element.isConnected &&
      focus.repo === getInstalledRepo() &&
      document.activeElement === document.body
    )
      focus.element.focus({ preventScroll: true });
  }, [checkingGraph, getInstalledRepo]);
  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(() => {
    try {
      return localStorage.getItem(UPDATE_DISMISSED_VERSION_KEY);
    } catch {
      return null;
    }
  });
  const wasDisconnectedRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const listOrder = useRef(0);
  const appliedListOrder = useRef(0);
  const deletedAt = useRef(new Map<string, number>());
  const latestRepoList = useRef<{ order: number; request: Promise<BackendRepo[] | null> } | null>(
    null,
  );
  const releaseRepoList = useRef<(() => void) | null>(null);
  const pickerRepos = useRef(availableRepos);
  useLayoutEffect(() => {
    pickerRepos.current = availableRepos;
  }, [availableRepos]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      releaseRepoList.current?.();
      analyzeReconnect.current?.controller.abort();
      switching.current?.owner.controller.abort();
    };
  }, []);

  // A confirmed index stays selectable even if a full listing is unavailable.
  const includePickerRepo = useCallback(
    (candidate: BackendRepo) => {
      const identity = getRepoIdentity(candidate);
      setAvailableRepos((repos) =>
        repos.some((repo) => sameRepoPath(getRepoIdentity(repo), identity))
          ? repos
          : [...repos, candidate],
      );
    },
    [setAvailableRepos],
  );

  // The picker belongs to the server. Deletion callbacks still need the
  // newest list to select a fallback when their own response is obsolete.
  const refreshRepoList = useCallback(
    (
      deleted?: string,
      listed?: BackendRepo[] | Promise<BackendRepo[] | null>,
      order = ++listOrder.current,
    ) => {
      const server = getBackendUrl();
      if (deleted) {
        // Keep a usable fallback across overlapping deletions, even before
        // React renders or if the newest list request fails.
        deletedAt.current.set(repoPathKey(deleted, deletedAt.current), order);
        pickerRepos.current = pickerRepos.current.filter(
          (r) => !sameRepoPath(getRepoIdentity(r), deleted),
        );
        setAvailableRepos(pickerRepos.current);
      }
      // Let pending deletion callbacks follow this request immediately, even
      // when an obsolete list response is still in flight.
      releaseRepoList.current?.();
      const controller = new AbortController();
      const selection = getBackendSelectionSignal();
      const superseded = new Promise<null>((resolve) => {
        const release = () => {
          resolve(null);
          controller.abort();
        };
        releaseRepoList.current = release;
        selection.addEventListener(
          'abort',
          () => {
            release();
            if (mounted.current) setAvailableRepos([]);
          },
          { once: true, signal: controller.signal },
        );
      });
      const request: Promise<BackendRepo[] | null> = Promise.race([
        listed ?? fetchRepos(controller.signal, repoCooldown(server).onRetryAt),
        superseded,
      ])
        .catch((err) => {
          console.warn('Failed to fetch repo list:', err);
          return null;
        })
        .then((repos) => {
          if (!mounted.current || selection.aborted || server !== getBackendUrl()) return null;
          if (request !== latestRepoList.current?.request) {
            return latestRepoList.current?.request ?? null;
          }
          if (repos) {
            appliedListOrder.current = order;
            setAvailableRepos(repos);
          }
          return repos ?? pickerRepos.current;
        });
      latestRepoList.current = { order, request };
      return request;
    },
    [setAvailableRepos, repoCooldown],
  );

  const refreshServerInfo = useCallback(async (): Promise<void> => {
    const seq = ++refreshSeqRef.current;
    try {
      const next = await fetchServerInfo();
      // A newer fetch is already in flight; never commit an older payload.
      if (seq !== refreshSeqRef.current) return;
      // Keep the previous state (and banner) when nothing changed, so
      // reconnect refetches don't flicker the UI.
      setServerInfo((prev) =>
        prev?.version === next.version &&
        prev?.latestVersion === next.latestVersion &&
        prev?.updateAvailable === next.updateAvailable
          ? prev
          : next,
      );
    } catch {
      // Update state is informational; unavailable server info must not affect the app.
    }
  }, []);

  const dismissUpdate = useCallback(() => {
    const latestVersion = serverInfo?.latestVersion;
    if (!latestVersion) return;
    setDismissedUpdateVersion(latestVersion);
    try {
      localStorage.setItem(UPDATE_DISMISSED_VERSION_KEY, latestVersion);
    } catch {
      // The in-memory dismissal still applies when storage is unavailable.
    }
  }, [serverInfo?.latestVersion]);

  const handleServerConnect = useCallback(
    async (
      result: ConnectResult,
      opts?: { dropSkipGraph?: boolean; sessionAlreadyReset?: boolean; requestedRepo?: string },
    ): Promise<void> => {
      if (result.superseded || !mounted.current) return;
      // A reload retires the active graph before downloading. Installing its
      // replacement must not invalidate jobs started during that download.
      if (!opts?.sessionAlreadyReset) resetRepoState();
      const session = getRepoSession();
      setRepoSessionKey(session);

      // Use the canonical repo name from the server response so all subsequent
      // backend calls (queries, search, grep, readFile) scope to this repo.
      const repoPath = result.repoInfo.repoPath ?? result.repoInfo.path;
      // Normalize both Windows (\) and Unix (/) path separators before splitting
      const projectName =
        result.repoInfo.name ||
        (repoPath || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() ||
        'server-project';
      const repoIdentity = repoPath || projectName;
      clearRepoThrottle(repoIdentity);
      setProjectName(projectName);
      setCurrentRepo(opts?.requestedRepo ?? repoIdentity, result.repoInfo);
      // Bring back this index's conversation after a reload (#432), keyed by
      // the server connectToServer just loaded it from, the repo, and the
      // branch that tells apart two indexes of one repo path (#3199).
      restoreChatHistory(getBackendUrl(), repoIdentity, result.repoInfo.branch);

      // Build KnowledgeGraph from server data for visualization. In chat-only
      // mode the graph download was skipped, so the shared builder keeps an
      // empty (but non-null) graph and flags the mode so the UI shows the
      // chat-only empty state, with the node count captured for its notice.
      const built = buildGraphFromConnectResult(result);
      setGraph(built.graph);
      setGraphMode(built.graphMode);
      setChatOnlyNodeCount(built.graphMode === 'chatOnly' ? built.nodeCount : null);

      // Persist the active project in the URL for bookmarkability and F5 refresh resilience.
      // `repo` carries the server-resolved path identity (never the request-side
      // string) so a refresh restores this exact repo even when duplicate display
      // names exist (#2419); `project` stays as the readable display name.
      const urlObj = new URL(window.location.href);
      urlObj.searchParams.set('project', projectName);
      if (repoPath) {
        urlObj.searchParams.set('repo', repoPath);
      }
      // Only drop ?skipGraph when switching repos, not on initial F5 restore.
      if (opts?.dropSkipGraph) {
        urlObj.searchParams.delete('skipGraph');
      }
      replaceRepoBookmark(urlObj);

      // Once the graph is visible the user may start another download,
      // even while agent setup for this connection is still pending.
      setProgress(null);
      setViewMode('exploring');

      if (repoPath) includePickerRepo({ ...result.repoInfo, path: repoPath, name: projectName });

      // Embeddings belong to the installed graph. A failed picker attempt can
      // invalidate agent setup while leaving this graph and its jobs in place.
      resumeEmbeddings.current = null;
      try {
        if (getActiveProviderConfig()) {
          await initializeAgent(projectName, { chatOnly: result.graphSkipped, repo: repoIdentity });
        }
      } catch (err) {
        console.warn('Failed to initialize agent:', err);
      }
      const afterConnect = () => {
        if (mounted.current && getInstalledRepo() === result.repoInfo && !result.superseded)
          startEmbeddingsWithFallback();
      };
      if (wasDisconnectedRef.current && getInstalledRepo() === result.repoInfo)
        resumeEmbeddings.current = afterConnect;
      else afterConnect();
    },
    [
      resetRepoState,
      getRepoSession,
      getInstalledRepo,
      clearRepoThrottle,
      setProgress,
      includePickerRepo,
      setViewMode,
      setGraph,
      setGraphMode,
      setChatOnlyNodeCount,
      setProjectName,
      setCurrentRepo,
      restoreChatHistory,
      initializeAgent,
      startEmbeddingsWithFallback,
    ],
  );

  // Auto-connect when a ?server, ?repo or ?project query param is present
  // (bookmarkable shortcut). A failed ?repo= restore (e.g. the bookmarked path
  // was deleted) fails visibly via the error overlay → onboarding — it must
  // NOT silently fall back to a name-based connect, which could reconnect a
  // same-named sibling repo (#2419).
  const autoConnectRan = useRef(false);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    if (autoConnectRan.current) return;
    const params = new URLSearchParams(window.location.search);
    const serverUrlParam = params.get('server');
    const restoreRepoParam = pickRestoreRepo(params);
    // `?skipGraph=1` forces chat-only, `?skipGraph=0` forces a full graph;
    // absent → auto-detect by node count. Bookmarkable / survives F5 (#2178).
    const skipGraphParam = parseSkipGraphParam(params.get('skipGraph'));

    if (!serverUrlParam && !restoreRepoParam) return;
    autoConnectRan.current = true;

    setProgress({
      phase: 'extracting',
      percent: 0,
      message: tRef.current('common:progress.connecting'),
      detail: tRef.current('common:progress.validatingServer'),
    });
    setViewMode('loading');

    const serverUrl = serverUrlParam || window.location.origin;
    const baseUrl = normalizeServerUrl(serverUrl);

    const tryConnect = async () => {
      return await connectToServer(
        serverUrl,
        (phase, downloaded, total) => {
          // A manual selection can win while this download is pending.
          if (!mounted.current || getInstalledRepo()) return;
          if (phase === 'validating') {
            setProgress({
              phase: 'extracting',
              percent: 5,
              message: tRef.current('common:progress.connecting'),
              detail: tRef.current('common:progress.validatingServer'),
            });
          } else if (phase === 'downloading') {
            const pct = total ? Math.round((downloaded / total) * 90) + 5 : 50;
            const mb = (downloaded / (1024 * 1024)).toFixed(1);
            setProgress({
              phase: 'extracting',
              percent: pct,
              message: tRef.current('common:progress.downloadingGraph'),
              detail: tRef.current('common:progress.downloadedMb', { mb }),
            });
          } else if (phase === 'extracting') {
            setProgress({
              phase: 'extracting',
              percent: 97,
              message: tRef.current('common:progress.processing'),
              detail: tRef.current('common:progress.extractingFileContents'),
            });
          }
        },
        undefined,
        restoreRepoParam,
        { awaitAnalysis: true, skipGraph: skipGraphParam }, // hold-queue + chat-only control (#2178)
      );
    };

    tryConnect()
      .then(async (result) => {
        if (!mounted.current) return;
        if (result.superseded) {
          if (!getInstalledRepo()) {
            setProgress(null);
            setViewMode('onboarding');
          }
          return;
        }
        // Set serverBaseUrl BEFORE handleServerConnect: the latter transitions
        // to 'exploring' (rendering the chat-only overlay + its "Load graph
        // anyway" button) and then awaits agent init, leaving a window where
        // loadGraphAnyway would silently no-op on a still-null serverBaseUrl.
        setServerBaseUrl(baseUrl);
        void refreshServerInfo();
        void refreshRepoList();
        await handleServerConnect(result);
      })
      .catch((err) => {
        if (!mounted.current) return;
        if (getInstalledRepo()) return;
        if (err instanceof DOMException && err.name === 'AbortError') {
          setProgress(null);
          setViewMode('onboarding');
          return;
        }
        console.error('Auto-connect failed:', err);
        setProgress({
          phase: 'error',
          percent: 0,
          message: tRef.current('errors:connectFailed'),
          detail: formatBackendError(err, tRef.current),
        });
        setTimeout(() => {
          if (!mounted.current || getInstalledRepo()) return;
          setViewMode('onboarding');
          setProgress(null);
        }, ERROR_RESET_DELAY_MS);
      });
  }, [
    handleServerConnect,
    getInstalledRepo,
    refreshServerInfo,
    refreshRepoList,
    setProgress,
    setViewMode,
    setServerBaseUrl,
  ]);

  const handleFocusNode = useCallback((nodeId: string) => {
    graphCanvasRef.current?.focusNode(nodeId);
  }, []);

  // Handle settings saved - refresh and reinitialize agent
  // NOTE: Must be defined BEFORE any conditional returns (React hooks rule)
  const handleSettingsSaved = useCallback(() => {
    refreshLLMSettings();
    initializeAgent();
  }, [refreshLLMSettings, initializeAgent]);

  // While exploring, re-read server info on a slow cadence so an update the
  // server discovers after page load surfaces without a manual reload.
  useEffect(() => {
    if (viewMode !== 'exploring' || serverDisconnected) return;
    const interval = setInterval(() => void refreshServerInfo(), UPDATE_INFO_REFETCH_MS);
    return () => clearInterval(interval);
  }, [viewMode, serverDisconnected, refreshServerInfo]);

  // ── Server heartbeat: detect when server goes down while exploring ────────
  // Uses SSE (EventSource) for instant detection — no polling delay.
  // On disconnect: show a reconnecting banner instead of resetting to onboarding.
  // The heartbeat retries indefinitely with capped backoff and recovers automatically.
  useEffect(() => {
    if (viewMode !== 'exploring') return;

    const cleanup = connectHeartbeat(
      () => {
        setQueryServerConnected(true);
        if (wasDisconnectedRef.current) {
          wasDisconnectedRef.current = false;
          resumeEmbeddings.current?.();
          resumeEmbeddings.current = null;
          void refreshServerInfo();
        }
      },
      () => {
        wasDisconnectedRef.current = true;
        if (document.activeElement === retryButton.current) dismissButton.current?.focus();
        analyzeReconnect.current?.interrupt?.();
        setQueryServerConnected(false);
      },
    );

    return cleanup;
  }, [
    viewMode,
    serverBaseUrl,
    refreshServerInfo,
    setQueryServerConnected,
    retryButton,
    dismissButton,
  ]);

  // An explicit picker switch already owns the session and loading overlay.
  // Retire the graph immediately even if its replacement is still undecided.
  const retireGraph = (retryRepo: AnalysisTarget | null) => {
    installedAnalysis.current = null;
    if (!switching.current) {
      resetRepoState();
      setProgress(null);
      setViewMode('exploring');
    }
    setRetiredRepo(retryRepo);
    setGraph(null);
    setGraphMode('full');
    setChatOnlyNodeCount(null);
  };

  const updateGraphCheck = (
    check: GraphCheck['check'],
    changes: Pick<GraphCheck, 'retry' | 'verified'>,
  ) => {
    setVerifying((checks) =>
      checks.map((item) => (item.check === check ? { ...item, ...changes } : item)),
    );
  };

  // Several publications can be checking the same graph. Only release the
  // panels when every identity and server-order check for it has settled.
  const verifyGraph = (
    targets: BackendRepo[],
    check: Promise<unknown>,
    publication?: AnalysisReceipt['publication'],
  ) => {
    const installed = getInstalledRepo();
    const repo = installed && targets.includes(installed) ? installed : undefined;
    const download = getPendingGraph();
    // A picker row alone cannot rule out an alias. The graph response can.
    const owner =
      publication &&
      download &&
      (switching.current || !download.previous || targets.includes(download.previous))
        ? download
        : undefined;
    // A visible confirmation can outlive the graph it initially checked.
    const entry = { repo, owner, publication, check };
    const register = () => setVerifying((checks) => [...checks, entry]);
    if (owner) {
      owner.identities ??= new Set();
      owner.identities.add(check);
    }
    if (repo) {
      const focus = document.activeElement;
      if (focus instanceof HTMLElement && focus.closest('main, header input'))
        focusBeforeCheck.current = { element: focus, repo };
      // Block stream and query delivery before the next microtask, even
      // when React batches the publication with the final response.
      flushSync(register);
    } else register();
    const release = () => {
      owner?.identities?.delete(check);
      if (!mounted.current) return;
      setVerifying((checks) => checks.filter((item) => item.check !== check));
    };
    void check.then(release, release);
    return (verified = false) =>
      new Promise<boolean>((retry) => {
        if (!mounted.current) return retry(false);
        void publication?.confirmation?.then(() => {
          if (!activeCheck(entry)) retry(false);
        });
        updateGraphCheck(check, { retry, verified });
      });
  };

  // Multiple submissions may observe one job. A later confirmation can
  // reuse its download but still owns its place in the publication order.
  const alreadyClaimed = (receipt: AnalysisReceipt, current: AnalysisDownload | null) => {
    const owner = receipt.publication.claimed;
    if (owner === undefined || owner === receipt.order) return false;
    if (!current || owner > receipt.order) return true;
    if (current.receipt.publication !== receipt.publication) return false;
    if (receipt.order > current.receipt.order) current.receipt = receipt;
    return true;
  };

  const comparePublications = (
    repo: string,
    receipt: AnalysisReceipt,
    current: AnalysisDownload,
    replacing: PendingSwitch | null,
    checked?: AnalysisReceipt,
  ) => {
    // Only overlapping jobs for one index can publish in the opposite order.
    const candidateId = receipt.jobId;
    const previousId = current.receipt.jobId;
    if (
      !candidateId ||
      !previousId ||
      current.receipt === checked ||
      current.receipt === receipt ||
      receipt.order > (current.receipt.submittedThrough ?? 0)
    )
      return 'publish' as const;
    if (current.receipt.order > (receipt.submittedThrough ?? Infinity)) return;
    // The backend may already serve a different index. Pause this graph's
    // panels and pending queries until we know which job published last.
    const checking = current.checking;
    if (!checking) {
      const installed = isCurrentRepo(repo) ? getInstalledRepo() : undefined;
      current.checking = Promise.all([getAnalyzeStatus(candidateId), getAnalyzeStatus(previousId)])
        .then(([candidate, previous]) => candidate.startedAt < previous.startedAt)
        .catch(() => false); // Read the selected index if the job history expired.
      if (installed) verifyGraph([installed], current.checking);
    }
    if (replacing) replacing.owner.checking = current.checking;
    return {
      wait: current.checking,
      finish(older: boolean | undefined) {
        if (replacing) replacing.owner.checking = undefined;
        // A concurrent observer owns this check. Re-evaluate after it releases the graph.
        if (checking) return checked;
        current.checking = undefined;
        if (older) {
          if (replacing) replacing.owner.replaced ??= false;
          receipt.publication.ignored = true;
        }
        return current.receipt;
      },
    };
  };

  // Preserve an explicit picker choice. An old job may still refresh the
  // displayed or requested index, even when it no longer owns navigation.
  const renderedSession = getRepoSession();
  const publicationStep = (
    repo: string,
    receipt: AnalysisReceipt,
    publishedSession: number,
    replacing: PendingSwitch | null,
    checked?: AnalysisReceipt,
  ) => {
    if (
      !mounted.current ||
      receipt.publication.ignored ||
      publishedSession < lastInstalledPicker.current
    )
      return;
    const current =
      installedAnalysis.current && matchesRepo(installedAnalysis.current, repo)
        ? installedAnalysis.current
        : analyzeReconnect.current;
    if (alreadyClaimed(receipt, current) || (checked && !current)) return;
    const requested = current && matchesRepo(current, repo) && !current.controller.signal.aborted;
    const canNavigate =
      renderedSession >= lastPickerSession.current && !sameRepoPath(repo, currentRepo);
    if (!replacing && !isCurrentRepo(repo) && !requested && !canNavigate) return;

    if (current && matchesRepo(current, repo)) {
      const comparison = comparePublications(repo, receipt, current, replacing, checked);
      if (comparison !== 'publish') return comparison;
    }
    if (!replacing) return 'publish' as const;
    // A delayed success can predate the download cancelled by this switch.
    // Only a winning publication can retire the picker's response.
    replacing.owner.replaced = true;
    return replacing;
  };

  const watchDownload = (
    request: AnalysisDownload,
    retry: boolean,
    url: string,
    isCurrent: () => boolean,
  ) => {
    const { repo, receipt } = request;
    const { signal } = request.controller;
    const { retryDeadline, onRetryAt } = repoCooldown(url);
    const interrupted = retry && !!reconnect?.interrupted;
    const focusDismiss = beginRetryFocus(signal, retry, interrupted && !!graph);
    const showRetry = (throttled?: BackendError) => {
      const deadline =
        retryDeadline() || (throttled?.retryAfterMs ? Date.now() + throttled.retryAfterMs : 0);
      request.pending = false;
      request.interrupt = undefined;
      setReconnect({
        repo,
        receipt,
        pending: false,
        throttled,
        deadline,
        focusDismiss: focusDismiss(),
        interrupted: !!throttled || !!deadline || wasDisconnectedRef.current || interrupted,
      });
    };
    request.interrupt = () => {
      if (!request.pending || !isCurrent()) return;
      showRetry();
      request.controller.abort();
    };
    // For an exact local path the graph can publish independently of a
    // slow picker. Resolve name-only selectors and interrupted retries in order.
    const background = !interrupted && /^(?:[/\\]|[a-z]:[/\\])/i.test(repo);
    const refreshAnalysisRepos = () => {
      if (receipt.publication.pickerRefreshed) return;
      if (background) {
        void refreshRepoList();
        return;
      }
      const order = ++listOrder.current;
      return fetchRepos(signal, onRetryAt).then(
        (repos) => {
          if (!isCurrent() || order !== listOrder.current) return;
          void refreshRepoList(undefined, repos, order);
          return repos;
        },
        (error) => {
          if (error instanceof BackendError && error.status === 429) throw error;
          return undefined;
        },
      );
    };
    // A legacy completion can carry only a display name. A final lookup
    // can replace Retry only if the picker has one unambiguous destination.
    const verifyRegistration = async () => {
      let listed: BackendRepo[] | undefined;
      try {
        listed = await refreshAnalysisRepos();
      } catch (error) {
        if (isCurrent()) showRetry(error instanceof BackendError ? error : undefined);
        return;
      }
      if (!isCurrent()) return;
      const matches = listed?.filter((entry) =>
        receipt.repoId ? entry.id === receipt.repoId : entry.name === repo,
      );
      if (matches?.length === 1) setReconnect(null);
      else showRetry();
    };
    const handleDownloadFailure = (err: unknown, refreshing: boolean, picker?: PickerSwitch) => {
      console.error('Failed to connect after analyze:', err);
      const throttled = err instanceof BackendError && err.status === 429 ? err : undefined;
      if (throttled && !picker?.throttled) recordRepoThrottle(repo, throttled);
      // After an explicit retry, only the user should trigger another read.
      if (
        !retry &&
        !refreshing &&
        !background &&
        err instanceof BackendError &&
        err.status === 404
      ) {
        return verifyRegistration();
      }
      showRetry(throttled);
    };
    return { retryDeadline, onRetryAt, showRetry, handleDownloadFailure, refreshAnalysisRepos };
  };

  const downloadPublication = async (
    request: AnalysisDownload,
    refreshing: boolean,
    retry: boolean,
    picker?: PickerSwitch,
  ) => {
    const { repo } = request;
    // The picker stays usable during the download. Only the latest analysis
    // in this session may replace the graph or report a failure.
    const isCurrent = () =>
      !request.selection.aborted &&
      !request.controller.signal.aborted &&
      request.session === getRepoSession();
    const url = serverBaseUrl ?? getBackendUrl();
    const { retryDeadline, onRetryAt, showRetry, handleDownloadFailure, refreshAnalysisRepos } =
      watchDownload(request, retry, url, isCurrent);
    if (wasDisconnectedRef.current || retryDeadline() > Date.now()) {
      showRetry();
      return;
    }
    let result: ConnectResult | undefined;
    try {
      if (picker?.throttled) throw picker.throttled;
      const download = loadAnalyzedGraph(
        url,
        repo,
        request.controller.signal,
        isCurrent,
        refreshAnalysisRepos,
        onRetryAt,
      );
      request.metadata = download.then(
        (response) => graphMetadata(request, response?.repoInfo),
        () => undefined,
      );
      result = await download;
      // A completion can arrive during this download. Do not expose the
      // graph to live queries until its publication order is known.
      if (request.checking || request.identities?.size) await waitForGraphChecks(request);
    } catch (err) {
      if (!isCurrent()) return;
      await handleDownloadFailure(err, refreshing, picker);
      return;
    } finally {
      request.pending = false;
      request.interrupt = undefined;
    }
    if (!result || !isCurrent()) return;
    setReconnect(null);
    if (result.superseded) return;
    installedAnalysis.current = request;
    await handleServerConnect(result, {
      dropSkipGraph: true,
      sessionAlreadyReset: refreshing,
      requestedRepo: repo,
    });
  };

  const startPublication = (
    repo: string,
    receipt: AnalysisReceipt,
    retry: boolean,
    picker?: PickerSwitch,
    checked?: AnalysisReceipt,
  ) => {
    const prior = analyzeReconnect.current;
    const newer =
      prior &&
      !prior.controller.signal.aborted &&
      prior.receipt !== checked &&
      receipt.order < prior.receipt.order
        ? prior
        : null;
    const refreshing = isCurrentRepo(repo);
    // If the active index already failed to load, preserve its manual retry.
    if (newer && (!refreshing || matchesRepo(newer, repo) || !getInstalledRepo())) return;
    // Keep a stable version for identity checks on any incoming graph, even
    // when a different repository is still displayed.
    const previous =
      (refreshing ? getInstalledRepo() : undefined) ??
      (prior && matchesRepo(prior, repo) ? prior.previous : undefined) ??
      pickerRepos.current.find((entry) => sameRepoPath(getRepoIdentity(entry), repo));
    // Once the server has replaced this index, live queries no longer match
    // its old graph. Retire it even if another download supersedes this one.
    if (refreshing) {
      retireGraph({ repo, receipt });
      // A page refresh during a failed or pending download must auto-detect
      // the new graph size too.
      const bookmark = new URL(window.location.href);
      if (bookmark.searchParams.has('skipGraph')) {
        bookmark.searchParams.delete('skipGraph');
        replaceRepoBookmark(bookmark);
      }
    } else if (receipt.publication.stale && receipt.publication.stale === getInstalledRepo()) {
      // Only a confirmed switch can take over recovery of a stale graph.
      retireGraph(null);
    }
    // A slow identity lookup can reveal that the displayed index was replaced
    // before a new destination started loading. Keep its newer download alive.
    if (newer?.pending) {
      newer.session = getRepoSession();
      return;
    }
    // Claim the publication only when this submission owns the download.
    // A later confirmation of the same job can supersede a different destination.
    receipt.publication.claimed = receipt.order;
    analyzeReconnect.current?.controller.abort();
    const request: AnalysisDownload = {
      repo,
      receipt,
      previous,
      session: getRepoSession(),
      selection: getBackendSelectionSignal(),
      pending: true,
      controller: new AbortController(),
    };
    analyzeReconnect.current = request;
    setReconnect({ repo, receipt, pending: true });
    return downloadPublication(request, refreshing, retry, picker);
  };

  const handleAnalyzeComplete = async (repo: string, receipt: AnalysisReceipt, retry = false) => {
    const publishedSession = receipt.publication.publishedSession ?? Infinity;
    const picker = pickerFor(repo, publishedSession);
    // A switch can fail. Recheck the destination after every asynchronous
    // decision, without yielding before the first graph retirement.
    let checked: AnalysisReceipt | undefined;
    while (!receipt.publication.ignored) {
      const pending = switching.current;
      const replacing =
        pending && pending.owner === picker && receipt.publication.claimed === undefined
          ? pending
          : null;
      if (pending && !replacing) await pending.done;
      const step = publicationStep(repo, receipt, publishedSession, replacing, checked);
      if (!step) return;
      if (step === 'publish') return startPublication(repo, receipt, retry, picker, checked);
      if ('done' in step) {
        await step.done;
        continue;
      }
      checked = step.finish(await step.wait);
    }
  };

  // Render based on view mode
  if (viewMode === 'onboarding') {
    return (
      <DropZone
        onServerConnect={async (result, serverUrl) => {
          if (!mounted.current || result.superseded) return;
          // A failed deletion fallback can return here from an earlier server.
          // Its downloads, retries and picker belong to that connection.
          analyzeReconnect.current?.controller.abort();
          analyzeReconnect.current = null;
          setReconnect(null);
          installedAnalysis.current = null;
          deletedAt.current.clear();
          appliedListOrder.current = ++listOrder.current;
          pickerRepos.current = [];
          setAvailableRepos([]);
          void refreshServerInfo();
          void refreshRepoList();
          // The picker becomes usable before agent initialization finishes.
          // Persist the server first so a switch or re-analysis uses it too.
          if (serverUrl) {
            const base = normalizeServerUrl(serverUrl);
            if (base !== serverBaseUrl) setThrottledPicker(undefined);
            setServerBaseUrl(base);
            // Add ?server= so F5 reconnects to this server
            const url = new URL(window.location.href);
            url.searchParams.set('server', base);
            replaceRepoBookmark(url);
          }
          await handleServerConnect(result, { dropSkipGraph: true });
        }}
      />
    );
  }

  // Keep the job subscription alive while a picker switch hides the UI.
  const header = (
    <Header
      repoSession={renderedSession}
      onFocusNode={checkingGraph ? undefined : handleFocusNode}
      availableRepos={availableRepos}
      onIdentityPending={verifyGraph}
      isDownloading={reconnect?.pending}
      retryTarget={reconnect?.repo}
      throttledPicker={throttledPicker}
      getAnalysisTarget={getPendingGraph}
      pendingRepos={async (id, publication) => {
        const order = ++listOrder.current;
        if (publication) {
          publication.listError = undefined;
          publication.listRetryAt = undefined;
        }
        const { onRetryAt } = repoCooldown(getBackendUrl());
        const lookup = () =>
          fetchRepos(getBackendSelectionSignal(), onRetryAt).catch((error) => {
            if (publication && error instanceof BackendError && error.status === 429) {
              publication.listError = error;
              if (error.retryAfterMs) publication.listRetryAt = Date.now() + error.retryAfterMs;
            }
            return null;
          });
        const listed = await lookup();
        if (!mounted.current || !publication) return listed;
        publication.pickerRefreshed = true;
        // A rate-limited list must wait for manual Retry.
        if (publication.listError) return null;
        // Publish the identity lookup even when the sheet closed.
        const confirmed = listed?.find((repo) => repo.id === id);
        if (confirmed && listed) {
          // A successful deletion cancels earlier decisions for this index,
          // even if its fallback list has already arrived.
          const key = repoPathKey(getRepoIdentity(confirmed), deletedAt.current);
          if ((deletedAt.current.get(key) ?? 0) > order) {
            publication.ignored = true;
          } else if ((latestRepoList.current?.order ?? 0) < order) {
            void refreshRepoList(undefined, listed, order);
          } else if (appliedListOrder.current < order) {
            // A newer refresh is pending or failed. Add only this confirmed
            // row, without replacing newer entries or undoing a deletion.
            includePickerRepo(confirmed);
          }
          return listed;
        }
        if (pickerRepos.current.some((repo) => repo.id === id)) return pickerRepos.current;
        const repos = (await latestRepoList.current?.request) ?? null;
        if (!mounted.current || repos?.some((repo) => repo.id === id)) return repos;
        // Use the post-analysis picker refresh to resolve the exact path
        // before deciding whether the displayed graph has been replaced.
        return refreshRepoList(undefined, lookup());
      }}
      onSwitchRepo={async (repo, options) => {
        analyzeReconnect.current?.controller.abort();
        setReconnect(null);
        switching.current?.owner.controller.abort();
        let resolveMetadata!: (repo?: BackendRepo) => void;
        const owner: PickerSwitch = {
          repo,
          controller: new AbortController(),
          previous: pickerRepos.current.find((entry) => sameRepoPath(getRepoIdentity(entry), repo)),
          metadata: new Promise((resolve) => {
            resolveMetadata = resolve;
          }),
        };
        const next = switchRepo(repo, {
          ...options,
          signal: owner.controller.signal,
          // The winning graph also owns embeddings. A delayed, obsolete
          // success must not suppress them for the selected graph.
          analysis: options?.analysis?.then(async (status) => {
            if (owner.checking) await waitForGraphChecks(owner);
            if (owner.replaced === undefined) return status;
            return owner.replaced ? 'complete' : 'failed';
          }),
          onInstalled: () => {
            lastInstalledPicker.current = lastPickerSession.current;
            analyzeReconnect.current = null;
            installedAnalysis.current = null;
            clearRepoThrottle(repo);
          },
          isReplaced: async (error, repoInfo) => {
            // Publish the response version before waiting for verification.
            resolveMetadata(graphMetadata(owner, repoInfo));
            if (
              error instanceof BackendError &&
              error.status === 429 &&
              !owner.controller.signal.aborted
            ) {
              owner.throttled = error;
              recordRepoThrottle(repo, error);
            }
            if (owner.checking || owner.identities?.size) await waitForGraphChecks(owner);
            return !!owner.replaced;
          },
        });
        lastPickerSession.current = getRepoSession();
        switching.current = { done: next, owner };
        try {
          await next;
        } finally {
          if (switching.current?.done === next) switching.current = null;
        }
      }}
      onReposChanged={(deleted) => {
        const active = isCurrentRepo(deleted);
        const download = analyzeReconnect.current;
        if (active) retireGraph(null);
        if (
          active &&
          download &&
          !matchesRepo(download, deleted) &&
          !download.controller.signal.aborted
        ) {
          // Keep both a surviving download and its manual retry on failure.
          download.session = getRepoSession();
        } else if (active || (download && matchesRepo(download, deleted))) {
          download?.controller.abort();
          analyzeReconnect.current = null;
          setReconnect(null);
        }
        return refreshRepoList(deleted);
      }}
      isRefreshTarget={(repo, publishedSession) => {
        const previous = analyzeReconnect.current;
        return (
          isCurrentRepo(repo) ||
          !!pickerFor(repo, publishedSession) ||
          !!(
            previous?.pending &&
            matchesRepo(previous, repo) &&
            !previous.controller.signal.aborted
          )
        );
      }}
      onAnalyzeComplete={handleAnalyzeComplete}
    />
  );

  const renderRecoveryBanner = () => {
    // A failed download for another repo must not take away the only way
    // to reload the active index. Chat-only connections have a non-null graph.
    const retryRepo =
      graph === null && retiredRepo && isCurrentRepo(retiredRepo.repo) ? retiredRepo : reconnect;
    if (!retryCheck && !retryRepo) return null;

    let throttled: BackendError | undefined;
    if (retryCheck) throttled = retryCheck.publication?.listError;
    else if (reconnect?.repo === retryRepo?.repo) throttled = reconnect?.throttled;
    const failure = t('errors:loadGraphFailed') + (throttled ? ' (HTTP 429)' : '');
    const pending = retryCheck ? retryCheck.retry === null : reconnect?.pending;
    const progressKey = retryCheck
      ? 'common:progress.validating'
      : 'common:progress.downloadingGraph';

    const canDismiss = !retryCheck && !!graph && reconnect?.interrupted;
    const disabled = retrySeconds > 0 || serverDisconnected;
    // Keep the button in place when a retry changes the live message.
    return (
      <div className="flex items-center justify-center gap-3 bg-surface p-3 text-sm text-text-primary">
        {pending ? (
          <output>{t(progressKey)}</output>
        ) : (
          <span role="alert">
            {!retryCheck && retryRepo && retryRepo.repo + ' — '}
            {failure}
          </span>
        )}
        {retrySeconds > 0 && (
          <span role="timer">{t('errors:backend.rateLimited', { seconds: retrySeconds })}</span>
        )}
        {!pending && !retryCheck && reconnect?.interrupted && (
          <output className="sr-only">{!disabled && t('common:actions.tryAgain')}</output>
        )}
        <button
          type="button"
          className="cursor-pointer text-accent hover:underline disabled:cursor-wait disabled:opacity-50 aria-disabled:cursor-progress aria-disabled:opacity-50"
          aria-disabled={pending}
          disabled={disabled}
          ref={retryButton}
          // This action belongs to the open analysis sheet, even though its
          // recovery banner must also be available when the sheet is closed.
          onMouseDown={retryCheck ? (event) => event.stopPropagation() : undefined}
          onClick={() => {
            if (pending || disabled) return;
            if (retryCheck?.retry) {
              setVerifying((checks) =>
                checks.map((item) => (item === retryCheck ? { ...item, retry: null } : item)),
              );
              retryCheck.retry(true);
              return;
            }
            // Retry downloads an existing publication. It does not supersede
            // an analysis submitted while the previous download was failing.
            if (!retryRepo) return;
            analyzeReconnect.current?.controller.abort();
            analyzeReconnect.current = null;
            void handleAnalyzeComplete(retryRepo.repo, retryRepo.receipt, true);
          }}
        >
          {t('common:actions.retry')}
        </button>
        {canDismiss && !pending && (
          <button
            type="button"
            ref={dismissButton}
            onClick={() => {
              analyzeReconnect.current?.controller.abort();
              analyzeReconnect.current = null;
              setReconnect(null);
              restoreRetryFocus();
            }}
          >
            {t('common:actions.dismiss')}
          </button>
        )}
        {viewMode === 'loading' &&
          retryCheck?.owner &&
          switching.current &&
          !isCurrentRepo(switching.current.owner.repo) && (
            <button
              type="button"
              className="cursor-pointer hover:underline"
              onClick={() => {
                switching.current?.owner.controller.abort();
                switching.current = null;
                setProgress(null);
                setViewMode(currentRepo ? 'exploring' : 'onboarding');
                if (graph && !checkingGraph) void initializeAgent();
              }}
            >
              {t('common:actions.cancel')}
            </button>
          )}
      </div>
    );
  };
  const banner = renderRecoveryBanner();

  if (viewMode === 'loading' && progress) {
    return (
      <div>
        {header}
        {retryCheck ? banner : <LoadingOverlay progress={progress} />}
      </div>
    );
  }

  // Exploring view
  return (
    <div className="flex h-screen flex-col overflow-hidden bg-void">
      {header}
      {banner}
      {checkingGraph && !retryCheck && (
        <output className="p-3 text-center text-sm text-text-secondary">
          {t('common:progress.validating')}
        </output>
      )}

      {/* The notification may refer to a different index or an older job.
          Keep the camera and panels mounted until the check settles. */}
      {graph && (
        <GraphVerificationContext.Provider value={checkingGraph}>
          <main
            key={repoSessionKey}
            ref={mainRef}
            tabIndex={-1}
            inert={checkingGraph}
            style={checkingGraph ? { visibility: 'hidden' } : undefined}
            className="flex min-h-0 flex-1"
          >
            {/* Left Panel - File Tree */}
            <FileTreePanel onFocusNode={handleFocusNode} />

            {/* Graph area - takes remaining space */}
            <div className="relative min-w-0 flex-1">
              <GraphCanvas ref={graphCanvasRef} />

              {/* Code References Panel (overlay) - does NOT resize the graph, it overlaps on top */}
              {isCodePanelOpen && (codeReferences.length > 0 || !!selectedNode) && (
                <div className="pointer-events-auto absolute inset-y-0 left-0 z-30">
                  <CodeReferencesPanel onFocusNode={handleFocusNode} />
                </div>
              )}
            </div>

            {/* Right Panel - Code & Chat (tabbed) */}
            {isRightPanelOpen && <RightPanel />}
          </main>
        </GraphVerificationContext.Provider>
      )}

      <StatusBar />

      {serverDisconnected && (
        <div
          className={`${BOTTOM_BANNER_CLASS} border-yellow-500/30 bg-yellow-900/80 text-yellow-200`}
        >
          {t('errors:backend.reconnecting')}
        </div>
      )}

      {!serverDisconnected &&
        serverInfo?.updateAvailable === true &&
        !!serverInfo.latestVersion &&
        dismissedUpdateVersion !== serverInfo.latestVersion && (
          <div
            role="status"
            aria-live="polite"
            className={`${BOTTOM_BANNER_CLASS} flex items-center gap-3 border-accent/30 bg-surface/95 text-text-primary`}
          >
            <span>
              {t('common:updateBanner', {
                latest: serverInfo.latestVersion,
                installed: serverInfo.version,
              })}
            </span>
            <button
              type="button"
              onClick={dismissUpdate}
              aria-label={t('common:updateBannerDismiss')}
              className="rounded px-2 py-1 text-text-secondary hover:bg-white/10 hover:text-text-primary focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              {t('common:actions.dismiss')}
            </button>
          </div>
        )}

      {/* Settings Panel (modal) */}
      <SettingsPanel
        isOpen={isSettingsPanelOpen}
        onClose={() => setSettingsPanelOpen(false)}
        onSettingsSaved={handleSettingsSaved}
      />
    </div>
  );
};

function App() {
  if (isOpsView()) {
    return <ExecutionDashboard />;
  }
  return (
    <AppStateProvider>
      <AppContent />
    </AppStateProvider>
  );
}

export default App;
