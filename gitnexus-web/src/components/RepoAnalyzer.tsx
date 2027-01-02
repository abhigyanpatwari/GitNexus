/**
 * RepoAnalyzer
 *
 * Two input modes:
 *   - "github"  → GitHub URL (https://github.com/owner/repo)
 *   - "local"   → Select a local folder via the browser's native directory picker,
 *                 or drop one onto the upload control
 */

import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useId,
  type DragEvent as ReactDragEvent,
} from 'react';
import { sameLocalPath, sameRepoPath } from '../lib/repo-bookmark';
import {
  Github,
  Gitlab,
  AzureDevops,
  FolderOpen,
  Loader2,
  Check,
  ArrowRight,
  AlertCircle,
  Sparkles,
  Key,
  GitBranch,
} from '@/lib/lucide-icons';
import {
  startAnalyze,
  cancelAnalyze,
  fetchRepoInfo,
  fetchRepos,
  streamAnalyzeProgress,
  uploadFolder,
  type BackendError,
  type BackendRepo,
  type JobProgress,
} from '../services/backend-client';
import { AnalyzeProgress } from './AnalyzeProgress';
import { filterRepoFiles, type FilterResult } from '@/lib/upload-filter';
import {
  collectDropEntries,
  isFolderDropSupported,
  readDroppedFolder,
  DropRejection,
  type DropRejectionReason,
} from '@/lib/folder-drop';
import { useTranslation } from 'react-i18next';
import { formatBackendError } from '../i18n/error-messages';

// ── Helpers ──────────────────────────────────────────────────────────────────

type InputMode = 'github' | 'gitlab' | 'azure' | 'local';

const GITHUB_RE = /^https?:\/\/(www\.)?github\.com\/[^/\s]+\/[^/\s]+/i;
const GITLAB_RE = /^https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+(\/.*)?$/i;
// One-or-more path segments before `/_git/`, so the legacy single-project
// cloud form (myorg.visualstudio.com/project/_git/repo) is accepted too —
// the backend already supports it (isAzureDevOpsUrl / extractRepoName).
const AZURE_RE = /^https?:\/\/[^/\s]+\/(?:[^/\s]+\/)+_git\/[^/\s]+/i;
const IS_WINDOWS = navigator.userAgent.toLowerCase().includes('win');

function isValidGithubUrl(value: string): boolean {
  return GITHUB_RE.test(value.trim());
}

function isValidGitlabUrl(value: string): boolean {
  return GITLAB_RE.test(value.trim());
}

function isValidAzureUrl(value: string): boolean {
  return AZURE_RE.test(value.trim());
}

const sourceValidators = {
  github: isValidGithubUrl,
  gitlab: isValidGitlabUrl,
  azure: isValidAzureUrl,
  local: (path: string) => path.length > 1,
};

function sourceBorder(error: boolean, valid: boolean) {
  if (error) return 'border-red-500/50';
  return valid
    ? 'border-accent/50 shadow-[0_0_0_3px_rgba(124,58,237,0.08)]'
    : 'border-border-default focus-within:border-accent/40';
}

/** i18n key (under onboarding:repoAnalyzer.upload) for a refused folder drop. */
function dropRejectionKey(reason: DropRejectionReason): string {
  switch (reason) {
    case 'unsupported':
      return 'dropUnsupported';
    case 'tooManyFiles':
      return 'dropTooManyFiles';
    case 'notSingleFolder':
      return 'dropSingleFolder';
  }
}

/** True for a drag that carries files or folders from the OS, not text or links. */
function isFileDrag(e: ReactDragEvent): boolean {
  return Array.from(e.dataTransfer.types).includes('Files');
}

// ── Mode tabs ────────────────────────────────────────────────────────────────

function ModeTabs({ mode, onChange }: { mode: InputMode; onChange: (m: InputMode) => void }) {
  const { t } = useTranslation('onboarding');

  return (
    <div
      className="flex gap-1 rounded-lg bg-elevated p-1"
      role="tablist"
      aria-label={t('repoAnalyzer.inputType')}
    >
      <button
        role="tab"
        aria-selected={mode === 'github'}
        onClick={() => onChange('github')}
        className={`flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-all duration-150 ${
          mode === 'github'
            ? 'bg-accent text-white shadow-sm'
            : 'text-text-muted hover:text-text-secondary'
        } `}
      >
        <Github className="h-3 w-3" />
        {t('repoAnalyzer.githubUrl')}
      </button>
      <button
        role="tab"
        aria-selected={mode === 'gitlab'}
        onClick={() => onChange('gitlab')}
        className={`flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-all duration-150 ${
          mode === 'gitlab'
            ? 'bg-accent text-white shadow-sm'
            : 'text-text-muted hover:text-text-secondary'
        } `}
      >
        <Gitlab className="h-3 w-3" />
        {t('repoAnalyzer.gitlabUrl')}
      </button>
      <button
        role="tab"
        aria-selected={mode === 'azure'}
        onClick={() => onChange('azure')}
        className={`flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-all duration-150 ${
          mode === 'azure'
            ? 'bg-accent text-white shadow-sm'
            : 'text-text-muted hover:text-text-secondary'
        } `}
      >
        <AzureDevops className="h-3 w-3" />
        {t('repoAnalyzer.azureDevOpsUrl')}
      </button>
      <button
        role="tab"
        aria-selected={mode === 'local'}
        onClick={() => onChange('local')}
        className={`flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-all duration-150 ${
          mode === 'local'
            ? 'bg-accent text-white shadow-sm'
            : 'text-text-muted hover:text-text-secondary'
        } `}
      >
        <FolderOpen className="h-3 w-3" />
        {t('repoAnalyzer.localFolder')}
      </button>
    </div>
  );
}

// ── Analyze button ───────────────────────────────────────────────────────────

function AnalyzeButton({
  canSubmit,
  isLoading,
  onClick,
  variant,
}: {
  canSubmit: boolean;
  isLoading: boolean;
  onClick: () => void;
  variant: 'onboarding' | 'sheet';
}) {
  const { t } = useTranslation('onboarding');
  const sizeClass =
    variant === 'onboarding' ? 'w-full px-5 py-3.5 text-sm' : 'w-full px-4 py-3 text-sm';
  return (
    <button
      onClick={onClick}
      disabled={!canSubmit || isLoading}
      className={` ${sizeClass} flex items-center justify-center gap-2.5 rounded-xl font-medium transition-all duration-200 ${
        canSubmit && !isLoading
          ? 'cursor-pointer bg-accent text-white shadow-glow-soft hover:-translate-y-0.5 hover:bg-accent/90 hover:shadow-glow'
          : 'cursor-not-allowed border border-border-subtle bg-elevated text-text-muted'
      } `}
    >
      {isLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
      <span>{isLoading ? t('repoAnalyzer.starting') : t('repoAnalyzer.analyzeRepository')}</span>
      {canSubmit && !isLoading && <ArrowRight className="h-3.5 w-3.5" />}
    </button>
  );
}

// ── Done state ───────────────────────────────────────────────────────────────

function DoneState({ repoName }: { repoName: string }) {
  const { t } = useTranslation('onboarding');

  return (
    <div
      className="flex animate-fade-in flex-col items-center gap-3 py-4"
      role="status"
      aria-live="polite"
      data-testid="analyze-done"
    >
      <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 shadow-[0_0_20px_rgba(16,185,129,0.15)]">
        <Check className="h-6 w-6 text-emerald-400" />
      </div>
      <div className="text-center">
        <p className="text-sm font-medium text-emerald-400">{t('repoAnalyzer.complete')}</p>
        <p className="mt-0.5 font-mono text-xs text-text-muted">{repoName}</p>
      </div>
      <p className="text-xs text-text-secondary">{t('repoAnalyzer.loadingGraph')}</p>
    </div>
  );
}

// ── RepoAnalyzer ─────────────────────────────────────────────────────────────

type InternalPhase = 'input' | 'starting' | 'analyzing' | 'done' | 'error';

export type AnalysisResult = Parameters<Parameters<typeof streamAnalyzeProgress>[2]>[0];
export type AnalysisReceipt = {
  order: number;
  jobId?: string;
  repoId?: string;
  submittedThrough?: number;
  // The server may return one job to multiple submissions. They share the
  // publication, but each confirmation keeps its own submission order.
  publication: {
    claimed?: number;
    publishedSession?: number;
    ignored?: boolean;
    /** A successful identity retry cannot revive a version already superseded. */
    stale?: BackendRepo;
    identity?: Promise<string>;
    /** A confirmed selection can open while the old graph stays paused. */
    listedDestination?: Promise<string>;
    /** Present while a confirmation sheet is open. Resolves on dismissal. */
    confirmation?: Promise<false>;
    pickerRefreshed?: boolean;
    listError?: BackendError;
    listRetryAt?: number;
  };
};
export type WatchAnalysis = (
  id: string,
  progress: (value: JobProgress) => void,
  complete: (result: AnalysisResult, receipt?: AnalysisReceipt) => void,
  error: (message: string) => void,
) => AbortController;

export interface RepoAnalyzerProps {
  variant: 'onboarding' | 'sheet';
  /** Exact identities from the current server's picker, if available. */
  knownRepos?: () => readonly BackendRepo[];
  getCurrentRepo?: () => string | undefined;
  getInstalledRepo?: () => BackendRepo | undefined;
  getAnalysisTarget?: () =>
    | {
        previous?: BackendRepo;
        receipt?: AnalysisReceipt;
        metadata?: Promise<BackendRepo | undefined>;
      }
    | undefined;
  onIdentityPending?: (
    targets: BackendRepo[],
    check: Promise<string>,
    publication?: AnalysisReceipt['publication'],
  ) => ((verified?: boolean) => Promise<boolean>) | undefined;
  pendingRepos?: (
    id: string,
    publication?: AnalysisReceipt['publication'],
  ) => Promise<BackendRepo[] | null>;
  /** Check the displayed and downloading indexes when the server resolves the identity. */
  isRefreshTarget?: (repo: string, publishedSession?: number) => boolean;
  /** A submitted job may outlive the sheet but must stop with its owner. */
  onSubmit?: (request: AbortController, target?: string, url?: string) => WatchAnalysis;
  /** Only a visible submission can still confirm a new destination. */
  onPendingChange?: (pending: boolean) => void;
  /**
   * Receives the repo identity used to reconnect. Prefers `repoPath` when an
   * older server still sends it on the SSE complete event. Current servers omit
   * it (an unauthenticated ops-listed job id must not leak a filesystem path)
   * and send an opaque `repoId`, which is resolved to the matching
   * `GET /api/repos` entry's `path` or its cached equivalent. A local request
   * also supplies its own path. Falls back to the display name (`repoName`,
   * then the input basename, then the i18n default) when neither resolves.
   * Never rendered; the done screen shows the display name.
   */
  onComplete: (repoIdentity: string, sheetClosed?: boolean, receipt?: AnalysisReceipt) => void;
  onCancel?: () => void;
}

type AnalysisIdentityOptions = Pick<
  RepoAnalyzerProps,
  | 'knownRepos'
  | 'getCurrentRepo'
  | 'getInstalledRepo'
  | 'getAnalysisTarget'
  | 'onIdentityPending'
  | 'pendingRepos'
> & {
  data: AnalysisResult;
  requestedPath?: string;
  displayName: string;
  publication?: AnalysisReceipt['publication'];
  needsRefresh: (repo: string) => boolean | undefined;
};

interface AnalysisIdentity {
  identity: Promise<string>;
  confirmDestination?: () => void;
  readonly stalePath?: string;
}

interface Verification {
  readonly list: BackendRepo[] | null;
  readonly installed: BackendRepo | undefined;
  readonly resolved: string | undefined;
  unavailable: boolean;
  outdated?: string;
  version?: Promise<string | undefined>;
}

function graphPath(repo: BackendRepo) {
  return repo.repoPath ?? repo.path;
}

function listedGraph(list: BackendRepo[] | null, graph: BackendRepo) {
  return list?.find((entry) => sameRepoPath(graphPath(graph), entry.path));
}

/** One lookup per publication. Only verified identity can reconnect the visible graph. */
function resolveAnalysisIdentity({
  data,
  requestedPath,
  displayName,
  publication,
  needsRefresh,
  knownRepos,
  getCurrentRepo,
  getInstalledRepo,
  getAnalysisTarget,
  onIdentityPending,
  pendingRepos,
}: AnalysisIdentityOptions): AnalysisIdentity {
  if (publication?.identity) return { identity: publication.identity };
  const { repoId } = data;
  const repos = knownRepos?.();
  const local = requestedPath
    ? repos?.find((repo) => sameLocalPath(repo.path, requestedPath))
    : undefined;
  // Windows metadata can use different casing from the selector that
  // owns this session. Match against the active and pending selectors.
  const reconnectPath = (path: string) => {
    if (!path) return path;
    const pending = getAnalysisTarget?.()?.previous;
    return (
      [getCurrentRepo?.(), pending?.repoPath ?? pending?.path].find(
        (candidate) => candidate && sameLocalPath(candidate, path),
      ) ?? path
    );
  };
  const byId = (list?: readonly BackendRepo[]) => list?.find((repo) => repo.id === repoId)?.path;
  const download = getAnalysisTarget?.();
  const same = download?.receipt?.repoId === repoId ? download?.previous : undefined;
  const cached = repoId && (byId(repos) ?? same?.repoPath ?? same?.path);
  // Legacy completions without an ID still have the submitted selector.
  // An opaque ID must be checked before falling back to an unverified path.
  const submitted = local?.path ?? requestedPath;
  const path = data.repoPath || cached || (!repoId && submitted);
  const fallback = submitted ?? displayName;
  const picker = !requestedPath && download?.metadata && !download.receipt ? download : undefined;
  // An in-flight picker also needs the published version.
  const checkPicker = picker && cached && sameRepoPath(cached, picker.previous?.path);
  if (!repoId || (path && !checkPicker)) {
    return { identity: Promise.resolve(path ? reconnectPath(path) : displayName) };
  }

  let confirmDestination: (() => void) | undefined;
  let stalePath: string | undefined;
  let confirmListed: ((path: string) => void) | undefined;
  if (publication) {
    publication.listedDestination = new Promise((resolve) => {
      confirmListed = resolve;
    });
  }
  // An explicit local destination remains usable on confirmation
  // when there is no installed graph at risk.
  function waitForLocalConfirmation() {
    if (!requestedPath || getInstalledRepo?.()) return;
    return new Promise<string>((resolve) => {
      confirmDestination = () => resolve(requestedPath);
    });
  }
  const localConfirmation = waitForLocalConfirmation();
  // Both the visible graph and a pending destination can be replaced.
  // A local alias may change the display name as well as the path.
  const candidates = () =>
    [getInstalledRepo?.(), getAnalysisTarget?.()?.previous].filter(
      (repo): repo is BackendRepo =>
        !!repo && (!!requestedPath || !data.repoName || repo.name === displayName),
    );
  // A timestamp proves only that the graph is stale. A visible
  // confirmation must still wait for the exact job identity.
  const refreshOnly = async (path?: string) => {
    // Dismissing the sheet releases an already verified decision,
    // even when the detail or download arrived before dismissal.
    if (publication?.confirmation) await publication.confirmation;
    if (path) stalePath = reconnectPath(path);
    return '';
  };

  // Compare the graph response itself. A row can predate the publication
  // or use a different spelling of the same path.
  function downloadToCompare(published: BackendRepo | undefined) {
    if (!published || !download?.metadata || download !== getAnalysisTarget?.()) return;
    if (picker || (!publication?.confirmation && !needsRefresh(reconnectPath(published.path)))) {
      return download.metadata;
    }
  }

  function compareDownload(
    loaded: BackendRepo,
    published: BackendRepo,
    list: BackendRepo[] | null,
  ) {
    const installed = getInstalledRepo?.();
    if (loaded === installed) return;
    if (
      picker &&
      sameRepoPath(graphPath(loaded), published.path) &&
      (!cached || Date.parse(published.indexedAt) > Date.parse(picker.previous?.indexedAt ?? '')) &&
      Date.parse(loaded.indexedAt) >= Date.parse(published.indexedAt)
    )
      return '';
    // A third publication can hold both graphs. Release them together
    // only if both exact versions are still listed.
    if (
      installed &&
      !needsRefresh(reconnectPath(published.path)) &&
      [installed, loaded].every(
        (graph) => graph.indexedAt && listedGraph(list, graph)?.indexedAt === graph.indexedAt,
      )
    )
      return published.path;
  }

  function candidatePath(active: BackendRepo, check: Verification) {
    const { installed, list, resolved } = check;
    // A distinct listed selector rules out an alias. If the old
    // selector disappeared, verify where it now resolves.
    if (resolved && !requestedPath && (active !== installed || listedGraph(list, active))) return;
    // Agent setup can keep the picker open after installation.
    // Its older list entry cannot date the graph on screen.
    const installedPath = graphPath(active);
    if (installed && active !== installed && sameRepoPath(installedPath, graphPath(installed)))
      return;
    if (!installedPath || !Number.isFinite(Date.parse(active.indexedAt))) {
      check.unavailable = true;
      return;
    }
    return installedPath;
  }

  function recordNewerIndex(active: BackendRepo, detail: BackendRepo, check: Verification) {
    const { installed } = check;
    const installedPath = graphPath(active);
    // A download can already contain the newer version, even when the
    // picker row predates that publication.
    const pending = getAnalysisTarget?.();
    if (pending?.previous === active && pending.metadata) {
      check.version = pending.metadata.then((loaded) => {
        if (!loaded && !pending.receipt) return refreshOnly(installedPath);
        if (!loaded || !sameRepoPath(graphPath(loaded), installedPath)) return;
        const difference = Date.parse(detail.indexedAt) - Date.parse(loaded.indexedAt);
        if (difference > 0) return refreshOnly(installedPath);
        if (difference === 0) return refreshOnly();
      });
      check.unavailable = true;
    } else {
      check.outdated = installedPath;
      if (publication && active === installed) publication.stale = active;
    }
  }

  function matchDetail(active: BackendRepo, detail: BackendRepo | null, check: Verification) {
    const { resolved } = check;
    if (!detail || !graphPath(detail) || !Number.isFinite(Date.parse(detail.indexedAt))) {
      check.unavailable = true;
      return;
    }
    const exact = graphPath(detail);
    if (!candidates().includes(active) || (resolved && !sameRepoPath(exact, resolved))) return;
    const samePath = sameRepoPath(exact, graphPath(active));
    // An exact ID also identifies an already-current index.
    if (!requestedPath && detail.id === repoId && samePath) return 'match';
    if (Date.parse(detail.indexedAt) <= Date.parse(active.indexedAt)) return;
    if (!requestedPath && resolved) return 'match';
    if (requestedPath && sameLocalPath(exact, requestedPath)) return 'match';
    if (!samePath) return;
    if (requestedPath) return 'verify-alias';
    recordNewerIndex(active, detail, check);
  }

  async function verifyCandidates(check: Verification) {
    for (const active of new Set(candidates())) {
      const installedPath = candidatePath(active, check);
      if (!installedPath) continue;
      const detail = await fetchRepoInfo(installedPath).catch(() => null);
      const result = matchDetail(active, detail, check);
      if (result === 'match') return installedPath;
      if (result !== 'verify-alias' || !requestedPath) continue;
      // A different job can have updated the active index. A local alias
      // must resolve to it in the other direction.
      const submitted = await fetchRepoInfo(requestedPath).catch(() => null);
      const submittedPath = submitted?.repoPath ?? submitted?.path;
      if (!submittedPath) check.unavailable = true;
      if (candidates().includes(active) && sameRepoPath(installedPath, submittedPath)) {
        return installedPath;
      }
    }
    // Register the retry before yielding control to another observer.
    return nextDecision(check);
  }

  function nextDecision({ resolved, outdated, unavailable, version }: Verification) {
    // An older installed graph does not identify this job. Check
    // the selected destination first, including its exact ID.
    if (outdated && !unavailable) {
      const refreshed = refreshOnly(outdated);
      if (!publication?.confirmation) return refreshed;
      version = refreshed;
      unavailable = true;
    }
    // Even an exact listing can be an alias for the installed
    // index. Keep it paused until detail can rule that out.
    if (
      !retryIdentity ||
      ((requestedPath || resolved) &&
        (!unavailable || needsRefresh(reconnectPath(resolved ?? fallback))))
    )
      return resolved ?? fallback;
    // The listing proves where to navigate, independently of
    // whether the old graph can safely become interactive again.
    if (resolved) confirmListed?.(resolved);
    // A verified unchanged graph can resume. The open sheet still
    // needs the exact destination, never an ambiguous display name.
    if (!unavailable && !publication?.confirmation) return '';
    const retry = retryIdentity(!unavailable);
    const choices: Promise<string | boolean>[] = [retry];
    if (version) choices.push(version.then<string | boolean>((path) => path ?? retry));
    if (localConfirmation && !getInstalledRepo?.()) choices.push(localConfirmation);
    if (!unavailable && publication?.confirmation) choices.push(publication.confirmation);
    return Promise.race(choices);
  }

  function resolveListing(
    list: BackendRepo[] | null,
    published: BackendRepo | undefined,
    resolved: string | undefined,
    loaded: BackendRepo | undefined,
  ) {
    if (published && loaded) {
      const decision = compareDownload(loaded, published, list);
      if (decision !== undefined) return decision;
    }
    if (resolved && needsRefresh(reconnectPath(resolved))) return resolved;
  }

  const identify = async (): Promise<string> => {
    for (;;) {
      const list = await (pendingRepos?.(repoId, publication) ?? fetchRepos().catch(() => null));
      const published = list?.find((repo) => repo.id === repoId);
      const resolved = published?.path ?? (cached || byId(knownRepos?.()));
      const metadata = downloadToCompare(published);
      const immediate = resolveListing(
        list,
        published,
        resolved,
        metadata ? await metadata : undefined,
      );
      if (immediate !== undefined) return immediate;
      // A cached ID cannot rule out re-registration under another ID.
      // A new destination may only acquire its first verifiable path
      // and timestamp when the graph response arrives.
      const incoming = getAnalysisTarget?.();
      if (incoming && !incoming.previous && incoming.metadata) await incoming.metadata;
      const check: Verification = {
        list,
        resolved,
        installed: getInstalledRepo?.(),
        unavailable: !!incoming && !incoming.previous,
      };
      const decision = await verifyCandidates(check);
      if (decision !== true) return decision || '';
    }
  };

  const identity = identify().then((path) => {
    const target = reconnectPath(path);
    const stale = publication?.stale;
    // A retry identified a sibling. Offer it to the open sheet and
    // keep the stale graph paused until confirmation or dismissal.
    if (target && stale && stale === getInstalledRepo?.() && !needsRefresh(target)) {
      confirmListed?.(target);
      return refreshOnly(stale.repoPath ?? stale.path);
    }
    return target;
  });
  const retryIdentity = onIdentityPending?.(candidates(), identity, publication);
  return {
    identity,
    confirmDestination,
    get stalePath() {
      return stalePath;
    },
  };
}

export const RepoAnalyzer = ({
  variant,
  knownRepos,
  getCurrentRepo,
  getInstalledRepo,
  getAnalysisTarget,
  onIdentityPending,
  pendingRepos,
  isRefreshTarget,
  onSubmit,
  onPendingChange,
  onComplete,
  onCancel,
}: RepoAnalyzerProps) => {
  const { t } = useTranslation(['common', 'errors', 'onboarding']);
  const inputId = useId();
  const [mode, setMode] = useState<InputMode>('github');
  const [uploading, setUploading] = useState(false);
  // Files found so far while walking a dropped folder; null when not reading.
  const [readingCount, setReadingCount] = useState<number | null>(null);
  const [dragActive, setDragActive] = useState(false);
  // `skippedDirs` is set only for a dropped folder: directories the walk left
  // out without enumerating them (a directory count, unlike `dropped`).
  const [uploadSummary, setUploadSummary] = useState<{
    count: number;
    dropped: number;
    skippedDirs?: number;
  } | null>(null);
  const [githubUrl, setGithubUrl] = useState('');
  const [githubBranch, setGithubBranch] = useState('');
  const [githubToken, setGithubToken] = useState('');
  const [gitlabUrl, setGitlabUrl] = useState('');
  const [azureUrl, setAzureUrl] = useState('');
  const [localPath, setLocalPath] = useState('');
  const [phase, setPhase] = useState<InternalPhase>('input');
  const isPending = phase === 'starting' || phase === 'analyzing' || phase === 'done';
  useLayoutEffect(() => {
    if (!isPending || !onPendingChange) return;
    onPendingChange(true);
    return () => onPendingChange(false);
  }, [isPending, onPendingChange]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [progress, setProgress] = useState<JobProgress>({
    phase: 'queued',
    percent: 0,
    message: t('common:analyzePhases.queued'),
  });
  const [completedRepoName, setCompletedRepoName] = useState('');

  const jobIdRef = useRef<string | null>(null);
  const sseControllerRef = useRef<AbortController | null>(null);
  // Owns the in-flight analyze/upload request. The controller doubles as the
  // staleness token: each request captures its own controller in a closure and
  // bails after the await when that controller was aborted, so a resolution
  // arriving after cancellation cannot drive state. Submitted sheet jobs can
  // outlive the form and remain owned by Header.
  const requestControllerRef = useRef<AbortController | null>(null);
  const submitted = useRef<WatchAnalysis | undefined>(undefined);
  const completeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The completion identity may still be resolving (`/api/repos`) when the
  // dwell timer fires; clearing the timer cannot cancel that continuation.
  const unmountedRef = useRef(false);
  const dismissRetry = useRef<(() => void) | null>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  // dragenter/dragleave fire for every child boundary crossed; count them so
  // the highlight does not flicker while the cursor moves over the button.
  const dragDepthRef = useRef(0);

  useEffect(() => {
    // Reset on (re)mount: StrictMode runs cleanup then setup again.
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      dismissRetry.current?.();
      // A typed analysis continues in the background when hidden. Uploads
      // and onboarding requests are still owned by this component.
      if (submitted.current === undefined) {
        sseControllerRef.current?.abort();
        requestControllerRef.current?.abort();
      }
      if (completeTimerRef.current) clearTimeout(completeTimerRef.current);
    };
  }, []);

  // Abort any in-flight analyze/upload request so its settlement can't drive
  // state. Aborting is load-bearing: once a mode switch resets `uploading`,
  // the `uploading || isLoading` re-entry guard no longer covers the stale
  // request — only its aborted signal does.
  const invalidateRequest = (): void => {
    requestControllerRef.current?.abort();
    requestControllerRef.current = null;
  };

  // Invalidate the previous request and hand the caller a fresh controller.
  const renewRequestController = (): AbortController => {
    invalidateRequest();
    const controller = new AbortController();
    requestControllerRef.current = controller;
    return controller;
  };

  // An upload that resolved after invalidation has still created a server-side
  // job; cancel it so the single analyze slot isn't held for the job's full
  // duration. Upload-path only: every upload owns a fresh job (the server
  // stages each upload into a unique dir, never dedup-aliasing), whereas URL
  // analyzes dedup-alias by repo — the returned jobId may belong to a job
  // another session (or this user's own resubmit) is actively watching, so
  // cancelling on that path could kill a live analysis. A stale URL job is
  // left to finish: a same-URL resubmit re-attaches to it via dedup, and the
  // server's job timeout/TTL sweep bounds the slot occupancy.
  const cancelStaleUploadJob = (jobId: string): void => {
    void cancelAnalyze(jobId).catch(() => {});
  };

  const handleModeChange = (m: InputMode) => {
    // ModeTabs fires onChange on every click, including the already-active
    // tab — never abort the user's own in-flight request for a no-op click.
    if (m === mode) return;
    invalidateRequest();
    setMode(m);
    setGithubUrl('');
    setGithubBranch('');
    setGithubToken('');
    setGitlabUrl('');
    setAzureUrl('');
    setLocalPath('');
    setValidationError(null);
    setUploadSummary(null);
    setUploading(false);
    // The aborted controller also stops a folder walk that is still running.
    setReadingCount(null);
    setDragActive(false);
    dragDepthRef.current = 0;
    // An aborted request no longer resolves to move `phase` off 'starting';
    // reset so the new mode's form is immediately usable (also clears a stale
    // 'error' phase). Only reachable while showInput is true.
    setPhase('input');
  };

  // Local-folder mode uploads the selected folder's files (the browser never
  // exposes an absolute path, so the old typed-path/browse approach couldn't
  // work — see handleFolderUpload). A typed server path is also still accepted.

  // A folder walk in progress (readingCount) blocks Analyze as well: starting a
  // request would abort the walk through renewRequestController.
  const source = { github: githubUrl, gitlab: gitlabUrl, azure: azureUrl, local: localPath }[
    mode
  ].trim();
  const valid = sourceValidators[mode](source);
  const inputBorder = sourceBorder(!!validationError && phase === 'error', valid);
  const canSubmit = readingCount === null && valid && (phase === 'input' || phase === 'error');

  const handleAnalyze = async () => {
    if (!valid) {
      setValidationError(
        {
          github: t('errors:invalidGithubUrl'),
          gitlab: 'Please enter a valid GitLab repository URL.',
          azure: t('errors:invalidAzureDevOpsUrl'),
          local: t('errors:missingFolderPath'),
        }[mode],
      );
      return;
    }

    setValidationError(null);
    setPhase('starting');

    // The request controller owns both the late job ID and its progress stream.
    const controller = renewRequestController();
    const target =
      mode === 'local'
        ? knownRepos?.().find((repo) => sameLocalPath(repo.path, source))?.path
        : undefined;
    controller.signal.addEventListener(
      'abort',
      () => {
        submitted.current = undefined;
        sseControllerRef.current?.abort();
      },
      { once: true },
    );
    try {
      const request: Parameters<typeof startAnalyze>[0] =
        mode === 'local' ? { path: source } : { url: source };
      if (mode === 'github') {
        if (githubBranch.trim()) request.branch = githubBranch.trim();
        if (githubToken.trim()) request.token = githubToken.trim();
      }
      submitted.current = onSubmit?.(controller, target, request.url);
      const { jobId } = await startAnalyze(request);
      // Stale resolution: return without cancelling — URL jobIds may be
      // dedup-aliased to a job another session owns (see cancelStaleUploadJob).
      if (controller.signal.aborted) return;

      trackJob(jobId, source, mode === 'local' ? source : undefined);
    } catch (err) {
      if (controller.signal.aborted) return;
      controller.abort();
      setValidationError(formatBackendError(err, t));
      setPhase('error');
    }
  };

  // Drive an already-created analysis job through the SSE progress stream to
  // completion. Shared by the path/URL analyze flow and the folder-upload flow.
  const trackJob = (jobId: string, fallbackNameSource: string | null, requestedPath?: string) => {
    const request = requestControllerRef.current;
    // Uploads join the sheet's publication tracking only after the upload
    // succeeds. The form still owns cancellation of the request and stream.
    const watch: WatchAnalysis =
      submitted.current ?? (request && onSubmit?.(request)) ?? streamAnalyzeProgress;
    jobIdRef.current = jobId;
    setPhase('analyzing');
    const controller = watch(
      jobId,
      (p) => setProgress(p),
      (data, receipt) => {
        if (request?.signal.aborted) return;
        sseControllerRef.current = null;
        // A shared submission releases the request after reading its identity.
        if (!receipt) request?.abort();
        // Display vs identity split: the done screen renders the display name
        // (never an absolute path). Current servers omit repoPath on the
        // unauthenticated SSE terminal frame and send an opaque repoId that
        // selects the exact /api/repos entry (names are not unique).
        // Older servers that still send repoPath keep collision-safe reconnect.
        const displayName =
          data.repoName ??
          (fallbackNameSource
            ? fallbackNameSource.split(/[/\\]/).filter(Boolean).at(-1)
            : undefined) ??
          t('onboarding:repoAnalyzer.defaultRepoName');
        const publication = receipt?.publication;
        const needsRefresh = (repo: string) =>
          isRefreshTarget?.(repo, publication?.publishedSession);
        // A shared job can have several observers. Only the visible sheet
        // owns confirmation, even when a dismissed observer receives it first.
        if (publication && !unmountedRef.current) {
          publication.confirmation = new Promise((resolve) => {
            dismissRetry.current = () => {
              publication.confirmation = undefined;
              resolve(false);
            };
          });
        }
        const resolution = resolveAnalysisIdentity({
          data,
          requestedPath,
          displayName,
          publication,
          needsRefresh,
          knownRepos,
          getCurrentRepo,
          getInstalledRepo,
          getAnalysisTarget,
          onIdentityPending,
          pendingRepos,
        });
        const { identity, confirmDestination } = resolution;
        if (publication) publication.identity = identity;
        setCompletedRepoName(displayName);
        setGithubToken('');
        setPhase('done');
        // The active index was already replaced. Notify its owner as soon as
        // the exact identity resolves, even if the success sheet has closed.
        const destination = identity.then((id) => {
          // A later acknowledgment may still bring a visible observer.
          if (!id) {
            if (publication?.identity === identity) publication.identity = undefined;
            const stalePath = resolution.stalePath;
            if (
              stalePath &&
              receipt &&
              (!publication?.stale || publication.stale === getInstalledRepo?.()) &&
              needsRefresh(stalePath)
            )
              // Keep the server's publication order without claiming the
              // unresolved ID as the identity of this path.
              onComplete(stalePath, true, {
                ...receipt,
                repoId: undefined,
                publication: {
                  pickerRefreshed: publication?.pickerRefreshed,
                  publishedSession: publication?.publishedSession,
                },
              });
            return;
          }
          if (!needsRefresh(id)) return id;
          onComplete(id, unmountedRef.current, receipt);
        });
        // Other destinations require a still-open confirmation screen.
        if (unmountedRef.current) return;
        completeTimerRef.current = setTimeout(() => {
          completeTimerRef.current = null;
          confirmDestination?.();
          const selection = publication?.listedDestination
            ? Promise.race([destination, publication.listedDestination])
            : destination;
          void selection.then((id) => {
            if (id && !unmountedRef.current) {
              if (receipt) onComplete(id, false, receipt);
              else onComplete(id);
            }
          });
        }, 1200);
      },
      (errMsg) => {
        if (request?.signal.aborted) return;
        sseControllerRef.current = null;
        request?.abort();
        setValidationError(errMsg || t('errors:analysisFailed'));
        setPhase('error');
      },
    );
    sseControllerRef.current = controller;
  };

  // Upload a browser-selected folder (webkitdirectory) and start analysis. The
  // upload endpoint returns a jobId, which then joins the normal SSE flow.
  const handleFolderUpload = async (fileList: FileList) => {
    // guard against a concurrent upload or a folder walk still running
    if (uploading || isLoading || readingCount !== null) return;
    await startFolderUpload(filterRepoFiles(fileList), renewRequestController());
  };

  // Shared tail of the picker and drop paths: `filtered` is the client-side
  // filter result, `controller` owns the request, `skippedDirs` is set for a
  // drop and counts the directories the walk left out before reading them
  // (the picker enumerates everything and lets filterRepoFiles drop the files
  // instead, so its count arrives inside `filtered.droppedCount`).
  const startFolderUpload = async (
    filtered: FilterResult,
    controller: AbortController,
    skippedDirs?: number,
  ) => {
    const { files, manifest, droppedCount } = filtered;
    if (files.length === 0) {
      setValidationError(t('onboarding:repoAnalyzer.upload.empty'));
      return;
    }
    setValidationError(null);
    setUploadSummary({ count: files.length, dropped: droppedCount, skippedDirs });
    setUploading(true);
    setPhase('starting');
    // The selected folder's name (manifest entries are `<folder>/<rest>`) is a
    // sensible fallback if the server's complete event omits repoName.
    const folderName = manifest[0]?.split('/')[0] ?? null;
    try {
      const { jobId } = await uploadFolder(files, manifest, controller.signal);
      if (controller.signal.aborted) {
        // The abort raced the response: the server already created the job.
        // (Unmount aborts the controller, so this also covers unmounted.)
        cancelStaleUploadJob(jobId);
        return;
      }
      setUploading(false);
      trackJob(jobId, folderName);
    } catch (err) {
      // An abort surfaces in two shapes — BackendError('Request aborted')
      // when it lands during fetch, raw AbortError when it lands during the
      // response-body read — so branch on the closure controller's signal,
      // never on the error identity. In the second shape the server may have
      // already launched a job whose id we never learn; that orphan is bounded
      // by the server's job timeout and terminal-job TTL sweep.
      if (controller.signal.aborted) return;
      setUploading(false);
      setValidationError(formatBackendError(err, t));
      setPhase('error');
    }
  };

  // Drag and drop a folder onto the upload control. The entries have to be
  // taken from dataTransfer synchronously inside the drop handler (browsers
  // empty `items` once the handler yields). Only a single folder is accepted,
  // mirroring the server's one-top-level-directory rule, and the walk runs
  // under the same request controller as the upload so a mode switch or an
  // unmount aborts both.
  const isDropBlocked = () => uploading || phase === 'starting' || readingCount !== null;

  const handleDragEnter = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    if (isDropBlocked()) return;
    dragDepthRef.current += 1;
    setDragActive(true);
  };

  const handleDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!isFileDrag(e)) return;
    // Without preventDefault the drop never fires and the browser navigates
    // to the dropped file instead, so it is called even while blocked.
    e.preventDefault();
    e.dataTransfer.dropEffect = isDropBlocked() ? 'none' : 'copy';
  };

  const handleDragLeave = () => {
    // No type check here: some engines hand dragleave an empty `types` list,
    // and a stray decrement is harmless because the depth is clamped at 0.
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  };

  const handleDrop = async (e: ReactDragEvent<HTMLDivElement>) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    if (isDropBlocked()) return;
    const controller = renewRequestController();
    setValidationError(null);
    setUploadSummary(null);
    setReadingCount(0);
    try {
      const entries = collectDropEntries(e.dataTransfer); // sync, before any await
      const { files, skipped, oversized } = await readDroppedFolder(entries, {
        signal: controller.signal,
        onProgress: setReadingCount,
      });
      // Only the walk that still owns the request controller may clear the
      // reading mutex. An aborted drop that settles after a later drop started
      // must not steal the live walk's lock (readingCount === null is what
      // unblocks Analyze and a second drop).
      if (requestControllerRef.current === controller) setReadingCount(null);
      if (controller.signal.aborted) return;
      const filtered = filterRepoFiles(files);
      await startFolderUpload(
        { ...filtered, droppedCount: filtered.droppedCount + oversized },
        controller,
        skipped,
      );
    } catch (err) {
      if (requestControllerRef.current === controller) setReadingCount(null);
      if (controller.signal.aborted) return;
      setValidationError(
        err instanceof DropRejection
          ? t(`onboarding:repoAnalyzer.upload.${dropRejectionKey(err.reason)}`, { max: err.max })
          : formatBackendError(err, t),
      );
    }
  };

  const handleCancel = async () => {
    sseControllerRef.current?.abort();
    sseControllerRef.current = null;
    // Defensive: no UI path can reach handleCancel while a request is in
    // flight (the cancel affordance renders only at phase === 'analyzing'),
    // but invalidate it anyway so the guard topology has no holes.
    invalidateRequest();
    if (jobIdRef.current) {
      try {
        await cancelAnalyze(jobIdRef.current);
      } catch {}
      jobIdRef.current = null;
    }
    setGithubToken('');
    setPhase('input');
    setProgress({ phase: 'queued', percent: 0, message: t('common:analyzePhases.queued') });
    setUploading(false);
    setReadingCount(null);
    setUploadSummary(null);
  };

  const isLoading = phase === 'starting';
  const showInput = phase !== 'analyzing' && phase !== 'done';
  const isWindows = IS_WINDOWS;

  return (
    <div className="space-y-4">
      {/* Mode tabs */}
      {showInput && <ModeTabs mode={mode} onChange={handleModeChange} />}

      {/* GitHub URL input */}
      {showInput && mode === 'github' && (
        <div className="space-y-2">
          <label
            htmlFor={inputId}
            className="block text-xs font-medium tracking-wider text-text-secondary uppercase"
          >
            {t('onboarding:repoAnalyzer.githubRepositoryUrl')}
          </label>
          <div
            className={`flex items-center gap-3 rounded-xl border bg-void px-4 py-3.5 transition-all duration-200 ${inputBorder} `}
          >
            <Github className="h-4 w-4 shrink-0 text-text-muted" />
            <input
              id={inputId}
              type="url"
              value={githubUrl}
              onChange={(e) => {
                setGithubUrl(e.target.value);
                if (validationError) setValidationError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canSubmit && !isLoading) {
                  e.preventDefault();
                  handleAnalyze();
                }
              }}
              disabled={isLoading}
              placeholder="https://github.com/owner/repo"
              autoComplete="url"
              spellCheck={false}
              className="flex-1 border-none bg-transparent font-mono text-sm text-text-primary outline-none placeholder:text-text-muted disabled:opacity-50"
            />
            {githubUrl.length > 10 && (
              <div className="shrink-0">
                {valid ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <AlertCircle className="h-3.5 w-3.5 text-text-muted" />
                )}
              </div>
            )}
          </div>

          {/* Optional GitHub Branch */}
          <div className="space-y-1.5 pt-1">
            <label
              htmlFor={`${inputId}-branch`}
              className="block text-xs font-medium tracking-wider text-text-secondary uppercase"
            >
              {t('onboarding:repoAnalyzer.githubBranchLabel')}
            </label>
            <div className="flex items-center gap-3 rounded-xl border border-border-default bg-void px-4 py-3 transition-all duration-200 focus-within:border-accent/40">
              <GitBranch className="h-4 w-4 shrink-0 text-text-muted" />
              <input
                id={`${inputId}-branch`}
                type="text"
                value={githubBranch}
                onChange={(e) => {
                  setGithubBranch(e.target.value);
                  if (validationError) setValidationError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canSubmit && !isLoading) {
                    e.preventDefault();
                    void handleAnalyze();
                  }
                }}
                disabled={isLoading}
                placeholder={t('onboarding:repoAnalyzer.githubBranchPlaceholder')}
                autoComplete="off"
                spellCheck={false}
                className="flex-1 border-none bg-transparent font-mono text-sm text-text-primary outline-none placeholder:text-text-muted disabled:opacity-50"
              />
            </div>
            <p className="text-xs text-text-muted">
              {t('onboarding:repoAnalyzer.githubBranchHelp')}
            </p>
          </div>

          {/* Optional GitHub Personal Access Token for private repos */}
          <div className="space-y-1.5 pt-1">
            <label
              htmlFor={`${inputId}-token`}
              className="block text-xs font-medium tracking-wider text-text-secondary uppercase"
            >
              {t('onboarding:repoAnalyzer.githubTokenLabel')}
            </label>
            <div className="flex items-center gap-3 rounded-xl border border-border-default bg-void px-4 py-3 transition-all duration-200 focus-within:border-accent/40">
              <Key className="h-4 w-4 shrink-0 text-text-muted" />
              <input
                id={`${inputId}-token`}
                type="password"
                value={githubToken}
                onChange={(e) => setGithubToken(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canSubmit && !isLoading) {
                    e.preventDefault();
                    handleAnalyze();
                  }
                }}
                disabled={isLoading}
                placeholder={t('onboarding:repoAnalyzer.githubTokenPlaceholder')}
                autoComplete="off"
                spellCheck={false}
                className="flex-1 border-none bg-transparent font-mono text-sm text-text-primary outline-none placeholder:text-text-muted disabled:opacity-50"
              />
            </div>
            <p className="text-xs text-text-muted">
              {t('onboarding:repoAnalyzer.githubTokenHelp')}
            </p>
          </div>
        </div>
      )}

      {/* GitLab URL input */}
      {showInput && mode === 'gitlab' && (
        <div className="space-y-2">
          <label
            htmlFor={inputId}
            className="block text-xs font-medium tracking-wider text-text-secondary uppercase"
          >
            {t('onboarding:repoAnalyzer.gitlabRepositoryUrl')}
          </label>
          <div
            className={`flex items-center gap-3 rounded-xl border bg-void px-4 py-3.5 transition-all duration-200 ${inputBorder} `}
          >
            <Gitlab className="h-4 w-4 shrink-0 text-text-muted" />
            <input
              id={inputId}
              type="url"
              value={gitlabUrl}
              onChange={(e) => {
                setGitlabUrl(e.target.value);
                if (validationError) setValidationError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canSubmit && !isLoading) {
                  e.preventDefault();
                  handleAnalyze();
                }
              }}
              disabled={isLoading}
              placeholder="https://gitlab.com/owner/repo"
              autoComplete="url"
              spellCheck={false}
              className="flex-1 border-none bg-transparent font-mono text-sm text-text-primary outline-none placeholder:text-text-muted disabled:opacity-50"
            />
            {gitlabUrl.length > 10 && (
              <div className="shrink-0">
                {valid ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <AlertCircle className="h-3.5 w-3.5 text-text-muted" />
                )}
              </div>
            )}
          </div>
          <p className="text-xs text-text-muted">{t('onboarding:repoAnalyzer.gitlabSupported')}</p>
        </div>
      )}

      {/* Azure DevOps URL input */}
      {showInput && mode === 'azure' && (
        <div className="space-y-2">
          <label
            htmlFor={inputId}
            className="block text-xs font-medium tracking-wider text-text-secondary uppercase"
          >
            {t('onboarding:repoAnalyzer.azureDevOpsRepositoryUrl')}
          </label>
          <div
            className={`flex items-center gap-3 rounded-xl border bg-void px-4 py-3.5 transition-all duration-200 ${inputBorder} `}
          >
            <AzureDevops className="h-4 w-4 shrink-0 text-text-muted" />
            <input
              id={inputId}
              type="url"
              value={azureUrl}
              onChange={(e) => {
                setAzureUrl(e.target.value);
                if (validationError) setValidationError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canSubmit && !isLoading) {
                  e.preventDefault();
                  handleAnalyze();
                }
              }}
              disabled={isLoading}
              placeholder="http://azuredevops.example.com/Collection/Project/_git/Repo"
              autoComplete="url"
              spellCheck={false}
              className="flex-1 border-none bg-transparent font-mono text-sm text-text-primary outline-none placeholder:text-text-muted disabled:opacity-50"
            />
            {azureUrl.length > 10 && (
              <div className="shrink-0">
                {valid ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <AlertCircle className="h-3.5 w-3.5 text-text-muted" />
                )}
              </div>
            )}
          </div>
          <p className="text-xs text-text-muted">
            {t('onboarding:repoAnalyzer.azureDevOpsSupported')}
          </p>
        </div>
      )}

      {/* Local folder input. The whole panel is the drop target for a folder:
          a drop that lands on the path input or the label is caught too, and
          the browser's default (navigating to the dropped file) never fires. */}
      {showInput && mode === 'local' && (
        <div
          className="space-y-2"
          data-testid="folder-drop-zone"
          data-drag-active={dragActive || undefined}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <label
            htmlFor={`${inputId}-local`}
            className="block text-xs font-medium tracking-wider text-text-secondary uppercase"
          >
            {t('onboarding:repoAnalyzer.localFolderPath')}
          </label>
          <div
            className={`flex items-center gap-3 rounded-xl border bg-void px-4 py-3.5 transition-all duration-200 ${inputBorder} `}
          >
            <FolderOpen className="h-4 w-4 shrink-0 text-text-muted" />
            <input
              id={`${inputId}-local`}
              type="text"
              value={localPath}
              onChange={(e) => {
                setLocalPath(e.target.value);
                if (validationError) setValidationError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canSubmit && !isLoading) {
                  e.preventDefault();
                  handleAnalyze();
                }
              }}
              disabled={isLoading}
              placeholder={isWindows ? 'C:\\Users\\you\\project' : '/home/you/project'}
              data-testid="local-path-input"
              autoComplete="off"
              spellCheck={false}
              className="flex-1 border-none bg-transparent font-mono text-sm text-text-primary outline-none placeholder:text-text-muted disabled:opacity-50"
            />
            {valid && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
          </div>
          {/* Upload a folder from your computer — no server path or mount needed.
              The browser can't expose an absolute path, so we upload the files.
              Dropping a folder onto this panel walks it with webkitGetAsEntry and
              feeds the same upload path. */}
          <input
            ref={folderInputRef}
            type="file"
            webkitdirectory=""
            multiple
            className="hidden"
            data-testid="folder-upload-input"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                handleFolderUpload(e.target.files);
              }
              e.target.value = '';
            }}
          />
          <button
            type="button"
            data-testid="upload-folder"
            onClick={() => folderInputRef.current?.click()}
            disabled={isLoading || readingCount !== null}
            className={`flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border bg-elevated px-3 py-2 text-xs font-medium transition-all duration-150 hover:bg-hover hover:text-text-primary disabled:opacity-50 ${
              dragActive
                ? 'border-accent/50 text-text-primary shadow-[0_0_0_3px_rgba(124,58,237,0.08)]'
                : 'border-border-subtle text-text-secondary'
            }`}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            {t('onboarding:repoAnalyzer.upload.button')}
          </button>
          {isFolderDropSupported() && !isDropBlocked() && (
            <p className="text-center text-[11px] text-text-muted" data-testid="drop-hint">
              {t(
                dragActive
                  ? 'onboarding:repoAnalyzer.upload.dropActive'
                  : 'onboarding:repoAnalyzer.upload.dropHint',
              )}
            </p>
          )}
          {readingCount !== null && (
            <div role="status" aria-busy="true" data-testid="drop-reading" className="space-y-1">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-elevated">
                <div className="h-full w-1/3 animate-pulse rounded-full bg-accent" />
              </div>
              <p className="text-xs text-text-muted">
                {t('onboarding:repoAnalyzer.upload.reading', { fileCount: readingCount })}
              </p>
            </div>
          )}
          {uploading && (
            <div role="status" aria-busy="true" data-testid="upload-progress" className="space-y-1">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-elevated">
                <div className="h-full w-1/3 animate-pulse rounded-full bg-accent" />
              </div>
              <p className="text-xs text-text-muted">
                {t('onboarding:repoAnalyzer.upload.uploading')}
              </p>
            </div>
          )}
          {uploadSummary && !uploading && phase !== 'error' && (
            <p className="text-xs text-text-muted" data-testid="upload-summary">
              {uploadSummary.skippedDirs === undefined
                ? t('onboarding:repoAnalyzer.upload.selected', {
                    count: uploadSummary.count,
                    fileCount: uploadSummary.count,
                    dropped: uploadSummary.dropped,
                  })
                : t('onboarding:repoAnalyzer.upload.selectedDrop', {
                    count: uploadSummary.count,
                    fileCount: uploadSummary.count,
                    dropped: uploadSummary.dropped,
                    skippedDirs: uploadSummary.skippedDirs,
                  })}
            </p>
          )}
        </div>
      )}

      {/* Error message */}
      {(phase === 'error' || (phase === 'input' && validationError)) && validationError && (
        <p className="flex animate-fade-in items-center gap-1.5 text-xs text-red-400">
          <AlertCircle className="h-3 w-3 shrink-0" />
          {validationError}
        </p>
      )}

      {/* Live progress */}
      {phase === 'analyzing' && (
        <div className="animate-slide-up">
          <AnalyzeProgress progress={progress} onCancel={handleCancel} />
        </div>
      )}

      {/* Done */}
      {phase === 'done' && <DoneState repoName={completedRepoName} />}

      {/* CTA button */}
      {(phase === 'input' || phase === 'starting') && (
        <AnalyzeButton
          canSubmit={canSubmit}
          isLoading={isLoading}
          onClick={handleAnalyze}
          variant={variant}
        />
      )}

      {/* Error retry */}
      {phase === 'error' && (
        <div className="flex items-center gap-3">
          <button
            onClick={() => {
              setValidationError(null);
              setPhase('input');
            }}
            className="flex-1 cursor-pointer rounded-xl border border-border-subtle bg-elevated px-4 py-2.5 text-sm text-text-secondary transition-all duration-200 hover:bg-hover hover:text-text-primary"
          >
            {t('common:actions.tryAgain')}
          </button>
          {onCancel && (
            <button
              onClick={onCancel}
              className="cursor-pointer px-4 py-2.5 text-sm text-text-muted transition-colors hover:text-text-secondary"
            >
              {t('common:actions.dismiss')}
            </button>
          )}
        </div>
      )}

      {/* Dismiss for sheet variant while analyzing */}
      {phase === 'analyzing' && variant === 'sheet' && onCancel && (
        <button
          onClick={onCancel}
          className="w-full cursor-pointer py-1 text-xs text-text-muted transition-colors hover:text-text-secondary"
        >
          {t('onboarding:repoAnalyzer.hideBackground')}
        </button>
      )}
    </div>
  );
};
