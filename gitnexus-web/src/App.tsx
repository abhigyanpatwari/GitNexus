import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AppStateProvider, useAppState } from './hooks/useAppState';
import { DropZone } from './components/DropZone';
import { LoadingOverlay } from './components/LoadingOverlay';
import { Header } from './components/Header';
import { GraphCanvas, GraphCanvasHandle } from './components/GraphCanvas';
import { RightPanel } from './components/RightPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { StatusBar } from './components/StatusBar';
import { FileTreePanel } from './components/FileTreePanel';
import { CodeReferencesPanel } from './components/CodeReferencesPanel';
import { ExecutionDashboard } from './components/ExecutionDashboard';
import { getActiveProviderConfig } from './core/llm/settings-service';
import { buildGraphFromConnectResult } from './lib/apply-connect-result';
import {
  connectToServer,
  fetchRepos,
  fetchServerInfo,
  getBackendUrl,
  getBackendSelectionSignal,
  getGraphRetryAt,
  backendCooldownKey,
  normalizeServerUrl,
  connectHeartbeat,
  BackendError,
  type ConnectResult,
  type BackendRepo,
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

function watchRetryFocus(restored: HTMLElement | null, signal: AbortSignal) {
  let editing = false;
  // A new focus choice during Retry takes precedence, even on returning
  // to the same control. Disabling a control can blur it without a focusin.
  const keepEditingFocus = () => {
    editing = true;
  };
  // A collapsed caret can move without input or select. Compare the range
  // even if the response beats the browser's queued selectionchange event.
  const editor =
    restored instanceof HTMLTextAreaElement || restored instanceof HTMLInputElement
      ? restored
      : null;
  const start = editor?.selectionStart;
  const end = editor?.selectionEnd;
  const moved = () => editor?.selectionStart !== start || editor?.selectionEnd !== end;
  editor?.addEventListener(
    'selectionchange',
    () => {
      if (moved()) keepEditingFocus();
    },
    { signal },
  );
  restored?.addEventListener('input', keepEditingFocus, { once: true, signal });
  restored?.addEventListener('select', keepEditingFocus, { once: true, signal });
  if (restored) document.addEventListener('focusin', keepEditingFocus, { once: true, signal });

  return () =>
    !editing &&
    restored !== null &&
    !moved() &&
    (document.activeElement === restored ||
      (document.activeElement === document.body && restored.matches(':disabled')));
}

// A newly indexed repository may take a moment to become available.
// Only transient backend errors get a second attempt. A 429 requires Retry.
async function runAnalysisConnection(
  connect: () => Promise<void>,
  stale: () => boolean,
  failed: (error: unknown) => void,
) {
  for (let attempt = 0; attempt < 2 && !stale(); attempt++) {
    try {
      await connect();
      return;
    } catch (error) {
      if (stale() || (error instanceof DOMException && error.name === 'AbortError')) return;
      if (attempt === 0 && error instanceof BackendError && error.code !== 'rate_limited') {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      failed(error);
      return;
    }
  }
}

const AppContent = () => {
  const { t } = useTranslation(['common', 'errors']);
  const {
    viewMode,
    setViewMode,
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
    setCurrentRepo,
    restoreChatHistory,
    serverDisconnected,
    setQueryServerConnected,
  } = useAppState();

  const graphCanvasRef = useRef<GraphCanvasHandle>(null);
  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(() => {
    try {
      return localStorage.getItem(UPDATE_DISMISSED_VERSION_KEY);
    } catch {
      return null;
    }
  });
  const wasDisconnectedRef = useRef(false);
  // Every post-analysis connection needs both metadata GETs. Their quota
  // outlives the candidate and its Retry button, but belongs to this backend.
  const repoRetryAt = useRef(new Map<string, number>());
  const analysisConnect = useRef<{
    cancel: () => void;
    interrupt: () => void;
  } | null>(null);
  // Cancelling a candidate must leave the installed repo's pending start intact.
  const installedAnalysis = useRef<{ resumeEmbeddings?: () => void } | null>(null);
  const retryFocus = useRef<HTMLElement | null>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const dismissButton = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const [analysisRetry, setAnalysisRetry] = useState<{
    repo: string;
    seconds: number;
    focusDismiss: boolean;
  } | null>(null);
  const focusDismiss = analysisRetry?.focusDismiss === true;
  useLayoutEffect(() => {
    if (focusDismiss) dismissButton.current?.focus();
  }, [focusDismiss]);
  const cancelAnalysisConnect = useCallback(() => {
    analysisConnect.current?.cancel();
    analysisConnect.current = null;
    setAnalysisRetry(null);
  }, []);
  const refreshSeqRef = useRef(0);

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

  const hasConnected = useRef(false);
  const handleServerConnect = useCallback(
    async (
      result: ConnectResult,
      { afterAnalysis, serverUrl }: { afterAnalysis?: boolean; serverUrl?: string } = {},
    ): Promise<void> => {
      // Use the canonical repo name from the server response so all subsequent
      // backend calls (queries, search, grep, readFile) scope to this repo.
      const repoPath = result.repoInfo.repoPath ?? result.repoInfo.path;
      // Normalize both Windows (\) and Unix (/) path separators before splitting
      const projectName =
        result.repoInfo.name ||
        (repoPath || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() ||
        'server-project';
      const repoIdentity = repoPath || projectName;
      setProjectName(projectName);
      setCurrentRepo(repoIdentity);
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
      // A subsequent analysis can replace this repo while agent setup is pending.
      if (serverUrl) urlObj.searchParams.set('server', normalizeServerUrl(serverUrl));
      urlObj.searchParams.set('project', projectName);
      if (repoPath) {
        urlObj.searchParams.set('repo', repoPath);
      }
      window.history.replaceState(null, '', urlObj.toString());

      // Publish the connected backend with the graph. A late URL change after
      // agent setup would invalidate queries already running in this view.
      setServerBaseUrl(getBackendUrl());
      setViewMode('exploring');
      hasConnected.current = true;
      const installation = afterAnalysis ? {} : null;
      installedAnalysis.current = installation;

      // Initialize agent with backend queries, then start embeddings. Pass the
      // chat-only flag so the agent's prompt matches the loaded/skipped graph (#2178).
      try {
        if (getActiveProviderConfig()) {
          await initializeAgent(projectName, { chatOnly: result.graphSkipped, repo: repoIdentity });
        }
        if (installation !== installedAnalysis.current || result.superseded) return;
        // Agent setup may finish offline after the graph was installed.
        // Keep the one pending start with this selection until it reconnects.
        if (wasDisconnectedRef.current && installedAnalysis.current) {
          installedAnalysis.current.resumeEmbeddings = () => {
            if (!result.superseded) startEmbeddingsWithFallback();
          };
        } else {
          startEmbeddingsWithFallback();
        }
      } catch (err) {
        console.warn('Failed to initialize agent:', err);
      }
    },
    [
      setViewMode,
      setServerBaseUrl,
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
  // The initial list can outlive auto-connect. A newer list wins even if
  // its graph is throttled and the previous repository stays installed.
  const initialRepoList = useRef<AbortController | null>(null);
  const repoListVersion = useRef(0);
  const publishRepos = (repos: BackendRepo[]) => {
    initialRepoList.current?.abort();
    ++repoListVersion.current;
    setAvailableRepos(repos);
  };
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    if (initialRepoList.current) return;
    const params = new URLSearchParams(window.location.search);
    const serverUrlParam = params.get('server');
    const restoreRepoParam = pickRestoreRepo(params);
    // `?skipGraph=1` forces chat-only, `?skipGraph=0` forces a full graph;
    // absent → auto-detect by node count. Bookmarkable / survives F5 (#2178).
    const skipGraphParam = parseSkipGraphParam(params.get('skipGraph'));

    if (!serverUrlParam && !restoreRepoParam) return;
    const list = new AbortController();
    initialRepoList.current = list;

    setProgress({
      phase: 'extracting',
      percent: 0,
      message: tRef.current('common:progress.connecting'),
      detail: tRef.current('common:progress.validatingServer'),
    });
    setViewMode('loading');

    const serverUrl = serverUrlParam || window.location.origin;

    const tryConnect = async () => {
      return await connectToServer(
        serverUrl,
        (phase, downloaded, total) => {
          // A newer connection owns the status bar as well as the graph.
          if (hasConnected.current) return;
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

    // Start after the onboarding probe's mount effects (including Strict
    // Mode replay) have finished selecting their initial backend.
    Promise.resolve()
      .then(tryConnect)
      .then(async (result) => {
        if (result.superseded) {
          if (!hasConnected.current) {
            setProgress(null);
            setViewMode('onboarding');
          }
          return;
        }
        // Loading the full graph replaces the connection but still needs
        // the initial list unless a newer list or backend has taken over.
        const backend = getBackendUrl();
        const selection = getBackendSelectionSignal();
        const ownsList = () => !list.signal.aborted && backend === getBackendUrl();
        void refreshServerInfo();
        await handleServerConnect(result);
        if (!result.superseded) setProgress(null);
        if (selection.aborted || !ownsList()) return;
        const cancelList = () => list.abort();
        selection.addEventListener('abort', cancelList);
        try {
          const repos = await fetchRepos(list.signal);
          if (ownsList()) setAvailableRepos(repos);
        } catch (e) {
          if (ownsList()) console.warn('Failed to fetch repo list:', e);
        } finally {
          selection.removeEventListener('abort', cancelList);
        }
      })
      .catch((err) => {
        if (hasConnected.current) return;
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
          if (hasConnected.current) return;
          setViewMode('onboarding');
          setProgress(null);
        }, ERROR_RESET_DELAY_MS);
      });
  }, [handleServerConnect, refreshServerInfo, setProgress, setViewMode, setAvailableRepos]);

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
          const connection = installedAnalysis.current;
          if (connection?.resumeEmbeddings) {
            connection.resumeEmbeddings();
            connection.resumeEmbeddings = undefined;
          }
          void refreshServerInfo();
        }
      },
      () => {
        wasDisconnectedRef.current = true;
        // Move focus before disabling Retry would leave it on the document body.
        if (document.activeElement === retryButton.current) dismissButton.current?.focus();
        analysisConnect.current?.interrupt();
        setQueryServerConnected(false);
      },
    );

    return () => {
      cleanup();
      installedAnalysis.current = null;
      cancelAnalysisConnect();
    };
  }, [viewMode, serverBaseUrl, refreshServerInfo, setQueryServerConnected, cancelAnalysisConnect]);

  // Render based on view mode
  if (viewMode === 'onboarding') {
    return (
      <DropZone
        onServerConnect={async (result, serverUrl) => {
          // Refresh repo list before transitioning so it's ready in the header
          void refreshServerInfo();
          const repos = await fetchRepos().catch(() => [] as BackendRepo[]);
          if (result.superseded) return;
          publishRepos(repos);
          await handleServerConnect(result, { serverUrl });
          if (!result.superseded) setProgress(null);
        }}
      />
    );
  }

  if (viewMode === 'loading' && progress) {
    return <LoadingOverlay progress={progress} />;
  }

  const restoreRetryFocus = () => {
    const target = retryFocus.current;
    if (target?.isConnected) {
      target.focus();
      if (document.activeElement === target) return target;
    }
    // An attached control can have become disabled during the cooldown.
    mainRef.current?.focus();
    return mainRef.current;
  };

  // The header stays interactive during post-analysis connection attempts.
  // A newer selection owns the view, even if an old response arrives late.
  const connectAfterAnalysis = async (repoName: string, retry = false) => {
    if (!serverBaseUrl || serverBaseUrl !== getBackendUrl()) return;
    if (!retry) {
      const active = document.activeElement;
      // A new analysis can replace a focused banner before its cooldown ends.
      // Return to the original trigger before removing either button.
      if (active === dismissButton.current || active === retryButton.current) {
        restoreRetryFocus();
      } else {
        retryFocus.current =
          active instanceof HTMLElement && active !== document.body ? active : null;
      }
    }
    cancelAnalysisConnect();
    const restored = retry ? restoreRetryFocus() : null;

    // The selection owns the Retry action and timer. A lost heartbeat
    // interrupts only the current request, even during HTTP backoff.
    const selection = getBackendSelectionSignal();
    const controller = new AbortController();
    const { signal } = controller;
    const shouldFocusDismiss = watchRetryFocus(restored, signal);
    let stage: 'connecting' | 'installed' | 'failed' = 'connecting';
    const key = backendCooldownKey(serverBaseUrl);
    // A new analysis can replace an interrupted one on the same backend.
    // Wait until the repository refresh and the graph are both eligible.
    const retryDeadline = () =>
      Math.max(getGraphRetryAt(serverBaseUrl), repoRetryAt.current.get(key) ?? 0);
    const onRetryAt = (deadline: number) => {
      repoRetryAt.current.set(key, Math.max(repoRetryAt.current.get(key) ?? 0, deadline));
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const showRetry = (deadline = 0) => {
      const remaining = Math.max(0, deadline - Date.now());
      setAnalysisRetry({
        repo: repoName,
        seconds: Math.ceil(remaining / 1000),
        focusDismiss: shouldFocusDismiss(),
      });
      if (remaining) timer = setTimeout(() => showRetry(deadline), Math.min(remaining, 1000));
    };
    selection.addEventListener('abort', cancelAnalysisConnect);
    analysisConnect.current = {
      cancel: () => {
        selection.removeEventListener('abort', cancelAnalysisConnect);
        clearTimeout(timer);
        controller.abort();
      },
      interrupt: () => {
        // A heartbeat interruption can cancel a download, but it does not
        // supersede the installed graph while its agent is initializing.
        if (stage === 'installed' || signal.aborted) return;
        controller.abort();
        if (stage === 'connecting') {
          showRetry(retryDeadline());
        }
      },
    };
    if (wasDisconnectedRef.current || retryDeadline() > Date.now()) {
      analysisConnect.current.interrupt();
      return;
    }
    repoRetryAt.current.delete(key);

    const stale = () => signal.aborted || serverBaseUrl !== getBackendUrl();
    // Header can publish a newer list without superseding the graph selection.
    const refreshRepos = async () => {
      const version = repoListVersion.current;
      const repos = await fetchRepos(signal, onRetryAt);
      if (!stale() && version === repoListVersion.current) publishRepos(repos);
    };
    const connect = async () => {
      await refreshRepos();
      if (stale()) return;
      const result = await connectToServer(serverBaseUrl, undefined, signal, repoName, {
        onRetryAt,
      });
      if (stale()) return;
      stage = 'installed';
      if (result.superseded) return;
      await handleServerConnect(result, { afterAnalysis: true });
      if (!stale()) setProgress(null);
    };
    const onFailure = (err: unknown) => {
      stage = 'failed';
      const limited = err instanceof BackendError && err.code === 'rate_limited';

      // Retry owns the next refresh. A background GET could be throttled
      // while the button is already available for another attempt.
      if (limited || retry) {
        // Reading the error body may have used up part or all of Retry-After.
        showRetry(limited ? retryDeadline() || Date.now() + (err.retryAfterMs ?? 0) : 0);
        return;
      }
      console.error('Failed to connect after analyze:', err);
      refreshRepos().catch(() => {});
    };
    await runAnalysisConnection(connect, stale, onFailure);
  };

  // Exploring view
  return (
    <div className="flex h-screen flex-col overflow-hidden bg-void">
      <Header
        onFocusNode={handleFocusNode}
        availableRepos={availableRepos}
        onSwitchRepo={(repo) => {
          installedAnalysis.current = null;
          cancelAnalysisConnect();
          void switchRepo(repo);
        }}
        onReposChanged={publishRepos}
        onAnalyzeComplete={connectAfterAnalysis}
      />

      {analysisRetry && (
        <div className="flex items-center justify-center gap-3 bg-surface p-2 text-sm text-amber-200">
          <span role="alert">
            {analysisRetry.repo} — {t('common:progress.failedSwitchRepository')}
          </span>
          {analysisRetry.seconds > 0 && (
            <span role="timer">
              {t('errors:backend.rateLimited', { seconds: analysisRetry.seconds })}
            </span>
          )}
          <output className="sr-only">
            {!analysisRetry.seconds && !serverDisconnected && t('common:actions.tryAgain')}
          </output>
          <button
            type="button"
            className="underline disabled:opacity-50"
            ref={retryButton}
            disabled={analysisRetry.seconds > 0 || serverDisconnected}
            onClick={() => void connectAfterAnalysis(analysisRetry.repo, true)}
          >
            {t('common:actions.retry')}
          </button>
          <button
            type="button"
            ref={dismissButton}
            onClick={() => {
              cancelAnalysisConnect();
              restoreRetryFocus();
            }}
          >
            {t('common:actions.dismiss')}
          </button>
        </div>
      )}

      <main ref={mainRef} tabIndex={-1} className="flex min-h-0 flex-1">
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
