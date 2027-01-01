import {
  Search,
  Settings,
  HelpCircle,
  Sparkles,
  Github,
  Star,
  FolderOpen,
  ChevronDown,
  Trash2,
  RefreshCw,
  Loader2,
} from '@/lib/lucide-icons';
import { useAppState, type RepoSwitchOptions } from '../hooks/useAppState';
import { replaceRepoBookmark, repoPathKey, sameRepoPath } from '../lib/repo-bookmark';
import {
  deleteRepo,
  fetchRepos,
  repoIdentity,
  startAnalyze,
  streamAnalyzeProgress,
  type BackendRepo,
  type JobProgress,
} from '../services/backend-client';
import { useState, useMemo, useRef, useEffect, useLayoutEffect, useCallback, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { GraphNode } from 'gitnexus-shared';
import { EmbeddingStatus } from './EmbeddingStatus';
import {
  RepoAnalyzer,
  type AnalysisReceipt,
  type AnalysisResult,
  type RepoAnalyzerProps,
  type WatchAnalysis,
} from './RepoAnalyzer';
import { LanguageSwitcher } from './LanguageSwitcher';
import { translateProgressMessage } from '../i18n/progress';
import { formatBackendError } from '../i18n/error-messages';

// Color mapping for node types in search results
const NODE_TYPE_COLORS: Record<string, string> = {
  Folder: '#6366f1',
  File: '#3b82f6',
  Function: '#10b981',
  Class: '#f59e0b',
  Method: '#14b8a6',
  Interface: '#ec4899',
  Variable: '#64748b',
  Import: '#475569',
  Type: '#a78bfa',
};

function clearRepoBookmark() {
  const url = new URL(window.location.href);
  url.searchParams.delete('repo');
  url.searchParams.delete('project');
  url.searchParams.delete('skipGraph');
  replaceRepoBookmark(url);
}

interface HeaderProps extends Pick<
  RepoAnalyzerProps,
  'pendingRepos' | 'onIdentityPending' | 'getAnalysisTarget' | 'isRefreshTarget'
> {
  repoSession?: number;
  onFocusNode?: (nodeId: string) => void;
  availableRepos?: BackendRepo[];
  isDownloading?: boolean;
  retryTarget?: string;
  throttledPicker?: ReadonlyMap<string, number>;
  onSwitchRepo?: (repoName: string, options?: RepoSwitchOptions) => void;
  /** Called when a newly-analyzed repo is ready; triggers connectToServer. */
  onAnalyzeComplete?: (repoName: string, receipt: AnalysisReceipt) => void;
  /** Refresh the picker after a successful deletion. */
  onReposChanged?: (deleted: string) => Promise<BackendRepo[] | null>;
}

type Reanalysis = {
  target: string;
  session: number;
  installed?: BackendRepo;
  error?: string;
};

// Use the current registry name and number duplicates in picker order, independent of search.
function reanalysisFeedback(repos: BackendRepo[], job: Reanalysis | null, visible: boolean) {
  if (!visible || !job?.error) return {};
  const failedRepo = repos.find((repo) => sameRepoPath(repoIdentity(repo), job.target));
  const matches = failedRepo ? repos.filter((repo) => repo.name === failedRepo.name) : [];
  const failureMarker =
    failedRepo && matches.length > 1
      ? ` (${matches.indexOf(failedRepo) + 1}/${matches.length})`
      : '';
  return { failure: job.error, failedRepo, failureMarker };
}

type Observer = {
  progress: (value: JobProgress) => void;
  complete: (result: AnalysisResult) => void;
  error: (message: string) => void;
};

type AnalysisJob = {
  receipt: Omit<AnalysisReceipt, 'order'>;
  observers: Set<Observer>;
  stream?: AbortController;
  result?: AnalysisResult;
};

// A server can return the same job ID to overlapping submissions. Keep one
// subscription and one publication per job, including a POST that returns
// after its sibling has already received the terminal frame.
function useAnalysisJobs(
  onComplete: HeaderProps['onAnalyzeComplete'],
  getRepoSession: () => number,
) {
  const sequence = useRef(0);
  const pending = useRef(
    new Map<
      AbortController,
      {
        target?: string;
        result: Promise<string | undefined>;
        url?: string;
        awaiting?: Map<string, AnalysisJob>;
      }
    >(),
  );
  const jobs = useRef(new Map<string, AnalysisJob>());
  useLayoutEffect(() => {
    const requests = pending.current;
    return () => {
      for (const request of requests.keys()) request.abort();
    };
  }, []);

  const publishAnalysis = (repo: string, receipt?: AnalysisReceipt) => {
    onComplete?.(repo, receipt ?? { order: ++sequence.current, publication: {} });
  };

  // A picker read can finish before the analysis of that index. Only the
  // refreshed graph should start embeddings. Ignore known unrelated jobs.
  const analysisFor = useCallback((repo: string): RepoSwitchOptions['analysis'] => {
    const candidates = [...pending.current.values()].filter(
      (job) => !job.target || sameRepoPath(job.target, repo),
    );
    if (!candidates.length) return;
    return Promise.all(candidates.map((job) => job.result)).then((paths) =>
      paths.some((path) => path && sameRepoPath(path, repo)) ? 'complete' : 'failed',
    );
  }, []);

  const submitAnalysis = (
    request: AbortController,
    target?: string,
    url?: string,
  ): WatchAnalysis => {
    const order = ++sequence.current;
    let finish!: (path?: string | Promise<string>) => void;
    const result = new Promise<string | undefined>((resolve) => {
      finish = resolve;
    });
    pending.current.set(request, { target, result, url, awaiting: new Map() });
    // Existing picker reads retain their promise. A picker opened after the
    // terminal frame already reads the published graph.
    request.signal.addEventListener(
      'abort',
      () => {
        finish();
        pending.current.delete(request);
      },
      { once: true },
    );

    return (id, progress, complete, error) => {
      const posted = pending.current.get(request);
      const known = jobs.current.get(id) ?? posted?.awaiting?.get(id);
      if (posted) posted.awaiting = undefined;
      const job: AnalysisJob = known ?? {
        receipt: { jobId: id, publication: {} },
        observers: new Set(),
      };
      const observer: Observer = {
        progress,
        complete: (result) => {
          if (request.signal.aborted) return;
          const { claimed, publishedSession } = job.receipt.publication;
          const completed =
            claimed !== undefined ||
            (publishedSession !== undefined && publishedSession < getRepoSession());
          complete(result, { ...job.receipt, order, repoId: result.repoId });
          // A duplicate acknowledgment cannot replace the picker graph or
          // take responsibility for starting its embeddings.
          finish(completed ? undefined : (job.receipt.publication.identity ?? target));
          request.abort();
        },
        error: (message) => {
          if (!request.signal.aborted) error(message);
          request.abort();
        },
      };
      const result = job.result;
      if (result) {
        queueMicrotask(() => observer.complete(result));
        return request;
      }
      job.observers.add(observer);
      request.signal.addEventListener(
        'abort',
        () => {
          job.observers.delete(observer);
          if (!job.observers.size && !job.result) {
            job.stream?.abort();
            jobs.current.delete(id);
          }
        },
        { once: true },
      );
      if (!known) {
        jobs.current.set(id, job);
        job.stream = streamAnalyzeProgress(
          id,
          (value) => job.observers.forEach((listener) => listener.progress(value)),
          (data) => {
            // Jobs submitted after this success cannot have published before it.
            job.receipt.submittedThrough = sequence.current;
            job.receipt.publication.publishedSession = getRepoSession?.();
            job.result = data;
            jobs.current.delete(id);
            job.stream = undefined;
            // Only earlier unacknowledged POSTs can share this terminal job.
            // Distinct URLs never deduplicate. A local path can match a clone.
            for (const post of pending.current.values()) {
              if (!url || !post.url || post.url === url) post.awaiting?.set(id, job);
            }
            job.observers.forEach((listener) => listener.complete(data));
          },
          (message) => job.observers.forEach((listener) => listener.error(message)),
        );
      }
      return request;
    };
  };
  return { submitAnalysis, publishAnalysis, analysisFor };
}

export const Header = ({
  repoSession = 0,
  onFocusNode,
  availableRepos = [],
  pendingRepos,
  onIdentityPending,
  getAnalysisTarget,
  isDownloading,
  retryTarget,
  throttledPicker,
  onSwitchRepo,
  onAnalyzeComplete,
  isRefreshTarget,
  onReposChanged,
}: HeaderProps) => {
  const { t } = useTranslation(['common', 'header', 'errors']);
  const {
    projectName,
    viewMode,
    setViewMode,
    currentRepo,
    getRepoSession,
    getInstalledRepo,
    isCurrentRepo,
    graph,
    graphMode,
    openChatPanel,
    isRightPanelOpen,
    rightPanelTab,
    setSettingsPanelOpen,
    setHelpDialogBoxOpen,
  } = useAppState();
  const [searchQuery, setSearchQuery] = useState('');
  const [repoSearchQuery, setRepoSearchQuery] = useState('');
  const [isRepoDropdownOpen, setIsRepoDropdownOpen] = useState(false);
  const [showAnalyzer, setShowAnalyzer] = useState(false);
  const [pendingSheet, setPendingSheet] = useState(false);
  const [reanalysis, setReanalysis] = useState<Reanalysis | null>(null);
  const reanalyzing = reanalysis?.error ? undefined : reanalysis?.target;
  // A failed switch advances the request session but keeps the original installation.
  const sameInstallation =
    graph &&
    reanalysis?.installed &&
    reanalysis.installed === getInstalledRepo() &&
    isCurrentRepo(reanalysis.target);
  const { failure, failedRepo, failureMarker } = reanalysisFeedback(
    availableRepos,
    reanalysis,
    reanalysis?.session === repoSession || !!sameInstallation,
  );
  const reanalysisErrorId = useId();
  const [deleting, setDeleting] = useState<string[]>([]);
  const [fallback, setFallback] = useState<{ deleted: string; repos: BackendRepo[] } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null); // surfaced when a delete is rejected (e.g. origin-blocked 403)
  const [reanalyzeProgress, setReanalyzeProgress] = useState<JobProgress | null>(null);
  const reanalyzeSseRef = useRef<{
    target: string;
    controller: AbortController;
  } | null>(null);
  const repoDropdownRef = useRef<HTMLDivElement>(null);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const searchRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Clear the old search and highlighted row before the new graph is visible.
  useLayoutEffect(() => {
    setSearchQuery('');
    setIsSearchOpen(false);
    setSelectedIndex(0);
  }, [graph]);

  const nodeCount = graph?.nodes.length ?? 0;
  const edgeCount = graph?.relationships.length ?? 0;

  // Search results - filter nodes by name
  const searchResults = useMemo(() => {
    if (!graph || !searchQuery.trim()) return [];

    const query = searchQuery.toLowerCase();
    return graph.nodes
      .filter((node) => node.properties.name.toLowerCase().includes(query))
      .slice(0, 10); // Limit to 10 results
  }, [graph, searchQuery]);

  const filteredRepos = useMemo(() => {
    const query = repoSearchQuery.trim().toLowerCase();
    if (!query) return availableRepos;

    return availableRepos.filter((repo) => repo.name.toLowerCase().includes(query));
  }, [availableRepos, repoSearchQuery]);

  // A submitted job can outlive the sheet that started it.
  const latestRepos = useRef({ availableRepos, currentRepo });
  useLayoutEffect(() => {
    latestRepos.current = { availableRepos, currentRepo };
  }, [availableRepos, currentRepo]);
  const { submitAnalysis, publishAnalysis, analysisFor } = useAnalysisJobs(
    onAnalyzeComplete,
    getRepoSession,
  );

  // Once the active index is gone, every picker choice is a fallback. A
  // failed switch must not resume the deleted graph or start another download.
  const deletedActive = fallback && !graph && isCurrentRepo(fallback.deleted);
  const selectRepo = useCallback(
    (identity: string) => {
      const options = deletedActive ? { afterDeletion: true } : undefined;
      const analysis = analysisFor(identity);
      if (analysis) {
        onSwitchRepo?.(identity, { ...options, analysis });
      } else if (options) {
        onSwitchRepo?.(identity, options);
      } else {
        onSwitchRepo?.(identity);
      }
    },
    [analysisFor, deletedActive, onSwitchRepo],
  );

  // Automatic fallback must not supersede an explicit analysis while it
  // awaits a job ID, publication, confirmation or graph download.
  useLayoutEffect(() => {
    if (
      !fallback ||
      deleting.length ||
      reanalyzing ||
      pendingSheet ||
      isDownloading ||
      viewMode === 'loading'
    )
      return;
    // The app can publish a newer list while this fallback is waiting.
    const remaining = onReposChanged ? availableRepos : fallback.repos;
    const next = remaining.length ? repoIdentity(remaining[0]) : undefined;
    // Retry is manual. Keep the fallback until the user switches, retries
    // successfully or removes this row as well.
    if (deletedActive && next && sameRepoPath(next, retryTarget)) return;
    setFallback(null);
    if (!deletedActive) return;

    if (next && (throttledPicker?.get(repoPathKey(next, throttledPicker)) ?? 0) > Date.now()) {
      // A manual selection already hit the server's limit while deletion
      // was pending. Let the user choose again from the landing page.
      setViewMode('onboarding');
    } else if (next) {
      selectRepo(next);
    } else {
      clearRepoBookmark();
      window.location.reload();
    }
  }, [
    availableRepos,
    deletedActive,
    deleting,
    fallback,
    isDownloading,
    onReposChanged,
    pendingSheet,
    reanalyzing,
    retryTarget,
    selectRepo,
    setViewMode,
    throttledPicker,
    viewMode,
  ]);

  // Handle clicking outside search or repo dropdown to close them
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setIsSearchOpen(false);
      }
      if (repoDropdownRef.current && !repoDropdownRef.current.contains(e.target as Node)) {
        setIsRepoDropdownOpen(false);
        setShowAnalyzer(false);
        setRepoSearchQuery('');
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // The header stays mounted while a picker switch hides its controls.
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      reanalyzeSseRef.current?.controller.abort();
    };
  }, []);

  // Keyboard shortcut (Cmd+K / Ctrl+K)
  useEffect(() => {
    if (viewMode === 'loading') return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        if (inputRef.current?.disabled) return;
        inputRef.current?.focus();
        setIsSearchOpen(true);
      }
      if (e.key === 'Escape') {
        setIsSearchOpen(false);
        inputRef.current?.blur();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [viewMode]);

  // Handle keyboard navigation in results
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!isSearchOpen || searchResults.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(i + 1, searchResults.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const selected = searchResults[selectedIndex];
      if (selected) {
        handleSelectNode(selected);
      }
    }
  };

  const handleSelectNode = (node: GraphNode) => {
    // onFocusNode handles both camera focus AND selection in useSigma
    onFocusNode?.(node.id);
    setSearchQuery('');
    setIsSearchOpen(false);
    setSelectedIndex(0);
  };

  if (viewMode === 'loading') return null;

  return (
    <header className="flex items-center justify-between border-b border-dashed border-border-subtle bg-deep px-5 py-3">
      {/* Left section */}
      <div className="flex items-center gap-4">
        {/* Logo */}
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-gradient-to-br from-accent to-node-interface text-sm font-bold text-white shadow-glow">
            ◇
          </div>
          <span className="text-[15px] font-semibold tracking-tight">GitNexus</span>
        </div>

        {/* Project badge + repo dropdown */}
        {projectName && (
          <div className="relative" ref={repoDropdownRef}>
            <button
              data-testid="repo-switcher-trigger"
              onClick={() => {
                const nextOpen = !isRepoDropdownOpen;
                setIsRepoDropdownOpen(nextOpen);
                setShowAnalyzer(false);
                if (!nextOpen) setRepoSearchQuery('');
              }}
              className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 text-sm transition-all ${
                isRepoDropdownOpen
                  ? 'border-accent/40 bg-accent/10 text-text-primary'
                  : 'border-border-subtle bg-surface text-text-secondary hover:border-border-default hover:bg-hover'
              } `}
            >
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-node-function" />
              <span className="max-w-[160px] truncate">{projectName}</span>
              <ChevronDown
                className={`h-3 w-3 text-text-muted transition-transform duration-200 ${isRepoDropdownOpen ? 'rotate-180' : ''}`}
              />
            </button>

            {isRepoDropdownOpen && (
              <div className="absolute top-full left-0 z-50 mt-1.5 flex max-h-[calc(100vh-4.5rem)] w-80 animate-slide-up flex-col overflow-hidden rounded-xl border border-border-subtle bg-surface shadow-xl">
                {showAnalyzer ? (
                  <div className="scrollbar-thin overflow-y-auto p-4">
                    <RepoAnalyzer
                      variant="sheet"
                      knownRepos={() => latestRepos.current.availableRepos}
                      getCurrentRepo={() => latestRepos.current.currentRepo}
                      getInstalledRepo={getInstalledRepo}
                      getAnalysisTarget={getAnalysisTarget}
                      pendingRepos={pendingRepos}
                      onIdentityPending={onIdentityPending}
                      isRefreshTarget={isRefreshTarget ?? isCurrentRepo}
                      onSubmit={submitAnalysis}
                      onPendingChange={setPendingSheet}
                      onComplete={(repoName, sheetClosed, receipt) => {
                        if (!mounted.current) return;
                        if (!sheetClosed) {
                          setShowAnalyzer(false);
                          setIsRepoDropdownOpen(false);
                          setRepoSearchQuery('');
                        }
                        publishAnalysis(repoName, receipt);
                      }}
                      onCancel={() => setShowAnalyzer(false)}
                    />
                  </div>
                ) : (
                  <div className="flex min-h-0 flex-1 flex-col">
                    {/* Repo list */}
                    {availableRepos.length > 0 && (
                      <div className="flex min-h-0 flex-1 flex-col">
                        <div className="shrink-0 px-3 pt-2.5 pb-1.5 text-[10px] font-medium tracking-wider text-text-muted uppercase">
                          {t('header:repositories')}
                        </div>
                        <div className="shrink-0 px-3 pb-2">
                          <div className="flex items-center gap-2 rounded-md border border-border-subtle bg-deep/70 px-2.5 py-1.5 transition-colors focus-within:border-accent/60">
                            <Search className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                            <input
                              type="text"
                              aria-label={t('header:searchRepositories')}
                              placeholder={t('header:searchRepositories')}
                              value={repoSearchQuery}
                              onChange={(e) => setRepoSearchQuery(e.target.value)}
                              className="min-w-0 flex-1 border-none bg-transparent text-xs text-text-primary outline-none placeholder:text-text-muted"
                            />
                          </div>
                        </div>
                        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto pb-1">
                          {filteredRepos.length === 0 ? (
                            <div className="px-4 py-3 text-sm text-text-muted">
                              {t('header:noRepositoriesFound', { query: repoSearchQuery })}
                            </div>
                          ) : (
                            filteredRepos.map((repo) => {
                              const identity = repoIdentity(repo);
                              const isActive = isCurrentRepo(identity);
                              const isDeleting = deleting.some((path) =>
                                sameRepoPath(identity, path),
                              );
                              const isReanalyzing = sameRepoPath(identity, reanalyzing);
                              const isFailed = repo === failedRepo;

                              return (
                                <div
                                  key={identity}
                                  data-testid="repo-switcher-row"
                                  data-active={isActive}
                                  className={`group flex items-center gap-2 px-4 py-2 transition-colors ${
                                    isActive
                                      ? 'border-l-2 border-accent bg-accent/10'
                                      : 'hover:bg-hover'
                                  }`}
                                >
                                  <button
                                    // The starting session opens this result automatically.
                                    // A user who left can still return while the job is running.
                                    disabled={
                                      isDeleting ||
                                      (isReanalyzing && reanalysis?.session === repoSession)
                                    }
                                    onClick={() => {
                                      if (!isActive) selectRepo(identity);
                                      setIsRepoDropdownOpen(false);
                                      setRepoSearchQuery('');
                                    }}
                                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left disabled:cursor-progress"
                                  >
                                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-node-folder" />
                                    <span className="flex-1 truncate font-mono text-sm text-text-primary">
                                      {repo.name}
                                    </span>
                                    {isFailed && failureMarker && (
                                      <span className="shrink-0 text-xs text-red-400">
                                        {failureMarker}
                                      </span>
                                    )}
                                    {isActive && (
                                      <span className="shrink-0 font-mono text-[10px] text-accent">
                                        {t('header:active')}
                                      </span>
                                    )}
                                  </button>
                                  {/* Re-analyze */}
                                  <button
                                    data-testid="repo-switcher-reanalyze"
                                    aria-describedby={isFailed ? reanalysisErrorId : undefined}
                                    onClick={async (e) => {
                                      e.stopPropagation();
                                      if (reanalyzing) return; // already running
                                      const activeJob = {
                                        target: identity,
                                        session: repoSession,
                                        installed:
                                          graph && isCurrentRepo(identity)
                                            ? getInstalledRepo()
                                            : undefined,
                                      };
                                      setReanalysis(activeJob);
                                      setReanalyzeProgress({
                                        phase: 'queued',
                                        percent: 0,
                                        message: t('common:progress.starting'),
                                      });
                                      // The header may unmount or the repo may be deleted
                                      // before the server returns a job ID.
                                      const job = {
                                        target: identity,
                                        controller: new AbortController(),
                                      };
                                      reanalyzeSseRef.current = job;
                                      const watch = submitAnalysis(job.controller, identity);
                                      const failReanalysis = (message: string) => {
                                        if (job.controller.signal.aborted) return;
                                        job.controller.abort();
                                        reanalyzeSseRef.current = null;
                                        setReanalyzeProgress(null);
                                        setReanalysis({ ...activeJob, error: message });
                                      };
                                      try {
                                        const { jobId } = await startAnalyze({
                                          path: repo.path,
                                          force: true,
                                        });
                                        if (job.controller.signal.aborted) return;
                                        watch(
                                          jobId,
                                          (p) => {
                                            if (!job.controller.signal.aborted)
                                              setReanalyzeProgress(p);
                                          },
                                          (_data, receipt) => {
                                            if (job.controller.signal.aborted) return;
                                            setReanalysis(null);
                                            setReanalyzeProgress(null);
                                            reanalyzeSseRef.current = null;
                                            const selector = latestRepos.current.currentRepo;
                                            publishAnalysis(
                                              selector && sameRepoPath(identity, selector)
                                                ? selector
                                                : identity,
                                              receipt,
                                            );
                                          },
                                          (errMsg) =>
                                            failReanalysis(
                                              `${t('errors:analysisFailed')} ${errMsg}`,
                                            ),
                                        );
                                      } catch (err) {
                                        failReanalysis(
                                          `${t('errors:startAnalysisFailed')} — ${formatBackendError(err, t)}`,
                                        );
                                      }
                                    }}
                                    disabled={isDeleting || !!reanalyzing}
                                    className={`cursor-pointer rounded p-1 transition-all ${
                                      isReanalyzing
                                        ? 'text-accent'
                                        : 'text-text-muted/0 group-hover:text-text-muted hover:!text-accent focus-visible:!text-accent'
                                    }`}
                                    title={
                                      isReanalyzing
                                        ? t('header:reanalyzing')
                                        : t('header:reanalyzeRepo', { repoName: repo.name })
                                    }
                                  >
                                    <RefreshCw
                                      className={`h-3.5 w-3.5 ${isReanalyzing ? 'animate-spin' : ''}`}
                                    />
                                  </button>
                                  {/* Delete */}
                                  <button
                                    data-testid="repo-switcher-delete"
                                    disabled={isDeleting}
                                    onClick={async (e) => {
                                      e.stopPropagation();
                                      setDeleting((repos) => [...repos, identity]);
                                      setDeleteError(null);
                                      try {
                                        await deleteRepo(identity);
                                        if (!mounted.current) return;
                                        // Do not let F5 restore a deleted graph while a list or
                                        // another deletion is still pending (#2419).
                                        if (isCurrentRepo(identity)) {
                                          clearRepoBookmark();
                                          setFallback({ deleted: identity, repos: [] });
                                        }
                                        // A rejected deletion must leave the job attached. A later
                                        // job for another repo may already own the stream.
                                        if (
                                          reanalyzeSseRef.current &&
                                          sameRepoPath(identity, reanalyzeSseRef.current.target)
                                        ) {
                                          reanalyzeSseRef.current.controller.abort();
                                          reanalyzeSseRef.current = null;
                                          setReanalyzeProgress(null);
                                        }
                                        setReanalysis((job) =>
                                          sameRepoPath(identity, job?.target) ? null : job,
                                        );
                                        const updated = await (onReposChanged?.(identity) ??
                                          fetchRepos());
                                        if (!updated) return;
                                        setFallback((prev) => prev && { ...prev, repos: updated });
                                      } catch (err) {
                                        // Surface the failure instead of silently no-opping —
                                        // e.g. an origin-blocked 403 when driving a local
                                        // backend from the hosted UI.
                                        console.error('Failed to delete repo:', err);
                                        setDeleteError(formatBackendError(err, t));
                                      } finally {
                                        setDeleting((repos) => repos.filter((r) => r !== identity));
                                      }
                                    }}
                                    className="cursor-pointer rounded p-1 text-text-muted/0 transition-all group-hover:text-text-muted hover:!text-red-400 focus-visible:!text-red-400"
                                    title={t('header:deleteRepo', { repoName: repo.name })}
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                </div>
                              );
                            })
                          )}
                        </div>
                      </div>
                    )}

                    {failure && (
                      <div
                        id={reanalysisErrorId}
                        role="alert"
                        className="px-3 py-2 text-xs [overflow-wrap:anywhere] text-red-400"
                      >
                        {failedRepo && (
                          <strong className="block">
                            {failedRepo.name}
                            {failureMarker}
                          </strong>
                        )}
                        {failure}
                      </div>
                    )}

                    {/* Surfaced delete failure (e.g. origin-blocked 403) */}
                    {deleteError && (
                      <div className="px-3 py-2 text-xs text-red-400" role="alert">
                        {deleteError}
                      </div>
                    )}

                    {/* Re-analyze progress bar */}
                    {reanalyzing && reanalyzeProgress && (
                      <div className="border-t border-border-subtle bg-accent/5 px-4 py-2.5">
                        <div className="mb-1.5 flex items-center gap-2">
                          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent" />
                          <span className="truncate text-xs text-text-secondary">
                            {t('header:reanalyzingRepo', {
                              // `reanalyzing` holds the path identity (#2419) —
                              // resolve the display name for the label, falling
                              // back to the path basename.
                              repoName:
                                availableRepos.find((r) => repoIdentity(r) === reanalyzing)?.name ??
                                reanalyzing.split(/[/\\]/).filter(Boolean).at(-1) ??
                                reanalyzing,
                              message: translateProgressMessage(reanalyzeProgress.message, t),
                            })}
                          </span>
                        </div>
                        <div className="h-1 overflow-hidden rounded-full bg-elevated">
                          <div
                            className="h-full rounded-full bg-accent transition-all duration-300"
                            style={{ width: `${Math.max(2, reanalyzeProgress.percent)}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {/* Analyze new */}
                    <div
                      className={
                        availableRepos.length > 0 || reanalyzing
                          ? 'border-t border-border-subtle'
                          : ''
                      }
                    >
                      <button
                        onClick={() => {
                          setRepoSearchQuery('');
                          setShowAnalyzer(true);
                        }}
                        disabled={!!reanalyzing}
                        className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" />
                        <span className="text-sm text-text-secondary">
                          {t('header:analyzeNew')}
                        </span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Center - Search */}
      <div className="relative mx-6 max-w-md flex-1" ref={searchRef}>
        <div className="flex items-center gap-2.5 rounded-lg border border-border-subtle bg-surface px-3.5 py-2 transition-all focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/20">
          <Search className="h-4 w-4 flex-shrink-0 text-text-muted" />
          <input
            ref={inputRef}
            disabled={!graph || !onFocusNode}
            type="text"
            placeholder={t('header:searchNodes')}
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setIsSearchOpen(true);
              setSelectedIndex(0);
            }}
            onFocus={() => setIsSearchOpen(true)}
            onKeyDown={handleKeyDown}
            className="flex-1 border-none bg-transparent text-sm text-text-primary outline-none placeholder:text-text-muted"
          />
          <kbd className="rounded border border-border-subtle bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-text-muted">
            ⌘K
          </kbd>
        </div>

        {/* Search Results Dropdown */}
        {graph && onFocusNode && isSearchOpen && searchQuery.trim() && (
          <div className="absolute top-full right-0 left-0 z-50 mt-1 overflow-hidden rounded-xl border border-border-subtle bg-surface shadow-xl">
            {searchResults.length === 0 ? (
              <div className="px-4 py-3 text-sm text-text-muted">
                {t('header:noNodesFound', { query: searchQuery })}
              </div>
            ) : (
              <div className="max-h-80 overflow-y-auto">
                {searchResults.map((node, index) => (
                  <button
                    key={node.id}
                    onClick={() => handleSelectNode(node)}
                    className={`flex w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left transition-colors ${
                      index === selectedIndex
                        ? 'bg-accent/20 text-text-primary'
                        : 'text-text-secondary hover:bg-hover'
                    }`}
                  >
                    <span
                      className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
                      style={{ backgroundColor: NODE_TYPE_COLORS[node.label] || '#6b7280' }}
                    />
                    <span className="flex-1 truncate text-sm font-medium">
                      {node.properties.name}
                    </span>
                    <span className="rounded bg-elevated px-2 py-0.5 text-xs text-text-muted">
                      {node.label}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Right section */}
      <div className="flex items-center gap-2">
        {/* GitHub Star Button */}
        <a
          href="https://github.com/abhigyanpatwari/GitNexus"
          target="_blank"
          rel="noopener noreferrer"
          className="group flex items-center gap-2 rounded-lg bg-gradient-to-r from-purple-600 to-pink-600 px-3.5 py-2 text-sm font-medium text-white shadow-lg transition-all duration-200 hover:-translate-y-0.5 hover:from-purple-500 hover:to-pink-500 hover:shadow-xl"
        >
          <Github className="h-4 w-4" />
          <span className="hidden sm:inline">{t('header:starIfCool')}</span>
          <Star className="h-3.5 w-3.5 transition-all group-hover:fill-yellow-300 group-hover:text-yellow-300" />
          <span className="hidden sm:inline">✨</span>
        </a>

        {/* Stats — hidden in chat-only mode, where the empty-but-non-null graph
            would otherwise show a misleading "0 nodes / 0 edges" (#2178). */}
        {graph && graphMode !== 'chatOnly' && (
          <div className="mr-2 flex items-center gap-4 text-xs text-text-muted">
            <span>{t('common:counts.nodes', { count: nodeCount })}</span>
            <span>{t('common:counts.edges', { count: edgeCount })}</span>
          </div>
        )}

        {/* Embedding Status */}
        <EmbeddingStatus />

        <LanguageSwitcher />

        {/* Icon buttons */}
        <button
          onClick={() => setSettingsPanelOpen(true)}
          className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-hover hover:text-text-primary"
          title={t('header:aiSettings')}
        >
          <Settings className="h-4.5 w-4.5" />
        </button>
        <button
          title={t('header:help')}
          onClick={() => setHelpDialogBoxOpen(true)}
          className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-hover hover:text-text-primary"
        >
          <HelpCircle className="h-4.5 w-4.5" />
        </button>

        {/* AI Button */}
        <button
          onClick={openChatPanel}
          className={`flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-medium transition-all ${
            isRightPanelOpen && rightPanelTab === 'chat'
              ? 'bg-accent text-white shadow-glow'
              : 'bg-gradient-to-r from-accent to-accent-dim text-white shadow-glow hover:-translate-y-0.5 hover:shadow-lg'
          } `}
        >
          <Sparkles className="h-4 w-4" />
          <span>{t('common:app.nexusAI')}</span>
        </button>
      </div>
    </header>
  );
};
