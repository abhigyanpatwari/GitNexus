import { useEffect, useRef, useState } from 'react';
import {
  BackendError,
  fetchAnalyzeJobs,
  getAnalyzeStatus,
  type ActiveAnalyzeJob,
} from '../services/backend-client';

/**
 * `GET /api/analyze` allows 60 requests/min per IP. Only the focused window
 * polls, so a browser makes 20/min at 3s however many tabs are open.
 */
export const ACTIVE_ANALYZE_POLL_MS = 3_000;

/** Pause after a 429 that carries no Retry-After: the limiter's window length. */
const RATE_LIMIT_FALLBACK_MS = 60_000;

/**
 * Poll the server's running analyze jobs while `enabled` (#1584).
 *
 * `readyRepoIds` marks repos whose newest analysis, since polling first ran,
 * completed. Outcomes come from two places: jobs this tab saw running and then
 * looked up, and the server's newest finished job per repo, which also covers
 * a job that started and ended between polls or while the switcher was closed.
 * State survives `enabled` toggling (the dropdown closing).
 */
export function useActiveAnalyzeJobs(enabled: boolean, onJobComplete?: () => void) {
  const [jobs, setJobs] = useState<ActiveAnalyzeJob[]>([]);
  const [readyRepoIds, setReadyRepoIds] = useState<string[]>([]);
  // When the poll behind `jobs` was sent, so callers can tell a snapshot that
  // predates an event (e.g. a 409) from one taken after it.
  const [jobsAsOf, setJobsAsOf] = useState(0);
  const onJobCompleteRef = useRef(onJobComplete);
  onJobCompleteRef.current = onJobComplete;
  const seenRef = useRef<ActiveAnalyzeJob[]>([]);
  // Jobs that left the list but whose outcome lookup failed; retried next poll.
  const unconfirmedRef = useRef<ActiveAnalyzeJob[]>([]);
  const pausedUntilRef = useRef(0);
  // Per repo, the newest job whose outcome has been applied. A result from an
  // older job (a retried lookup landing late) can't overwrite it, and the same
  // job's outcome is applied only once. `fromLatest` marks an outcome the
  // server's snapshot chose: it alone orders jobs that started in the same
  // millisecond, so a lookup can't replace it on a tie.
  const appliedRef = useRef(
    new Map<string, { jobId: string; startedAt: number; fromLatest: boolean }>(),
  );
  // The first snapshot's outcomes are a baseline: analyses that finished
  // before polling began don't mark repos Ready.
  const baselineTakenRef = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let inFlight = false;

    const applyOutcome = (
      repoId: string | undefined,
      jobId: string,
      startedAt: number,
      complete: boolean,
      fromLatest: boolean,
    ) => {
      const shown = repoId ? appliedRef.current.get(repoId) : undefined;
      if (shown?.jobId === jobId) return; // already applied
      if (complete) onJobCompleteRef.current?.(); // any newly seen completion refreshes repos
      if (!repoId) return;
      const older =
        shown !== undefined &&
        (startedAt < shown.startedAt ||
          (startedAt === shown.startedAt && shown.fromLatest && !fromLatest));
      if (older) return;
      appliedRef.current.set(repoId, { jobId, startedAt, fromLatest });
      // A failed or cancelled newest run clears an earlier Ready.
      setReadyRepoIds((ids) => {
        const others = ids.filter((id) => id !== repoId);
        if (!complete) return others;
        return ids.includes(repoId) ? ids : [...others, repoId];
      });
    };

    const poll = async () => {
      // Only the focused window polls, so several open tabs or windows stay
      // under the route's per-IP limit; a window catches up when it regains focus.
      if (inFlight || document.hidden || !document.hasFocus()) return;
      if (Date.now() < pausedUntilRef.current) return;
      inFlight = true;
      try {
        const requestedAt = Date.now();
        const snapshot = await fetchAnalyzeJobs().catch((err) => {
          // On a 429, wait out the server's Retry-After instead of polling into
          // the limit again; the first poll after it refreshes the state.
          if (err instanceof BackendError && err.code === 'rate_limited') {
            pausedUntilRef.current = Date.now() + (err.retryAfterMs ?? RATE_LIMIT_FALLBACK_MS);
          }
          return null;
        });
        if (cancelled || !snapshot) return;
        const current = snapshot.jobs;
        for (const outcome of snapshot.latest) {
          if (baselineTakenRef.current) {
            const { repoId, jobId, startedAt, status } = outcome;
            applyOutcome(repoId, jobId, startedAt, status === 'complete', true);
          } else {
            appliedRef.current.set(outcome.repoId, {
              jobId: outcome.jobId,
              startedAt: outcome.startedAt,
              fromLatest: true,
            });
          }
        }
        baselineTakenRef.current = true;
        const finished = [
          ...unconfirmedRef.current,
          ...seenRef.current.filter((job) => !current.some((c) => c.id === job.id)),
        ];
        seenRef.current = current;
        unconfirmedRef.current = [];
        setJobs(current);
        setJobsAsOf(requestedAt);
        // A job that left the list either completed or failed; look it up in
        // case the server's snapshot can't place it (no repo ID yet).
        const results = await Promise.allSettled(finished.map((job) => getAnalyzeStatus(job.id)));
        // Closed while looking up: keep them for the next time polling starts.
        if (cancelled) {
          unconfirmedRef.current.push(...finished);
          return;
        }
        results.forEach((result, index) => {
          const job = finished[index];
          if (result.status === 'rejected') {
            // A 404 means the job is gone (TTL sweep or server restart): drop it.
            const gone =
              result.reason instanceof BackendError && result.reason.code === 'not_found';
            if (!gone) unconfirmedRef.current.push(job);
            return;
          }
          const final = result.value;
          const repoId = final.repoId ?? job.repoId;
          applyOutcome(repoId, job.id, job.startedAt, final.status === 'complete', false);
        });
      } finally {
        inFlight = false;
      }
    };

    const pollNow = () => void poll();
    pollNow();
    const timer = setInterval(pollNow, ACTIVE_ANALYZE_POLL_MS);
    window.addEventListener('focus', pollNow);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('focus', pollNow);
      setJobs([]);
    };
  }, [enabled]);

  return { jobs, jobsAsOf, readyRepoIds };
}
