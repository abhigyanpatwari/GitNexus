import { useState, useEffect, useCallback, useRef } from 'react';
import { probeBackendStatus, setBackendUrl as setServiceUrl } from '../services/backend-client';
import { DEFAULT_BACKEND_URL } from '../config/ui-constants';

// ── localStorage keys ────────────────────────────────────────────────────────

const LS_URL_KEY = 'gitnexus-backend-url';

// ── Public interface ─────────────────────────────────────────────────────────

export interface UseBackendResult {
  /** Backend probe succeeded */
  isConnected: boolean;
  /** Currently checking connection */
  isProbing: boolean;
  /**
   * The last probe got a 401 from the public edge's token gate. The deploy is
   * reachable; it just needs an access token. Use it to prompt for one instead
   * of telling the user to start a server that is already running.
   */
  isUnauthorized: boolean;
  /** Current backend URL */
  backendUrl: string;
  /** Start polling for server availability (setTimeout chain, visibility-aware) */
  startPolling: () => void;
  /** Stop polling */
  stopPolling: () => void;
  /** Whether polling is active */
  isPolling: boolean;
}

// ── Hook implementation ──────────────────────────────────────────────────────

export function useBackend(): UseBackendResult {
  const [backendUrl] = useState<string>(() => {
    try {
      return localStorage.getItem(LS_URL_KEY) ?? DEFAULT_BACKEND_URL;
    } catch {
      return DEFAULT_BACKEND_URL;
    }
  });

  const [isConnected, setIsConnected] = useState(false);
  const [isProbing, setIsProbing] = useState(false);
  const [isUnauthorized, setIsUnauthorized] = useState(false);

  // Race-condition guard: monotonically increasing probe ID
  const probeIdRef = useRef(0);
  const invalidateProbe = useCallback(() => {
    ++probeIdRef.current;
  }, []);

  // ── Core probe logic ───────────────────────────────────────────────────────

  const probe = useCallback(async (): Promise<boolean> => {
    const id = ++probeIdRef.current;
    setIsProbing(true);

    try {
      const status = await probeBackendStatus();
      if (id !== probeIdRef.current) return false;
      setIsConnected(status === 'ok');
      setIsUnauthorized(status === 'unauthorized');
      return status === 'ok';
    } catch {
      if (id === probeIdRef.current) {
        setIsConnected(false);
        setIsUnauthorized(false);
      }
      return false;
    } finally {
      if (id === probeIdRef.current) {
        setIsProbing(false);
      }
    }
  }, []);

  const [isPolling, setIsPolling] = useState(false);
  const startPolling = useCallback(() => setIsPolling(true), []);
  const stopPolling = useCallback(() => setIsPolling(false), []);

  // The retry timer and the visibility listener share one polling lifetime.
  // Stopping or unmounting can happen while the probe is awaiting a response.
  useEffect(() => {
    if (!isPolling) return;

    let active = true;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const schedule = () => {
      if (document.hidden) return;
      timer = setTimeout(() => {
        timer = null;
        void poll();
      }, 3_000);
    };

    const poll = async () => {
      if (!active || inFlight || document.hidden) return;
      inFlight = true;
      const ok = await probe();
      inFlight = false;
      if (!active) return;

      if (ok) {
        stopPolling();
      } else {
        schedule();
      }
    };

    const handleVisibility = () => {
      clearTimer();
      if (!document.hidden) void poll();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    schedule();
    return () => {
      active = false;
      clearTimer();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [isPolling, probe, stopPolling]);

  // ── Mount: sync service URL + auto-probe ─────────────────────────────────
  const syncedUrl = useRef<string | null>(null);
  useEffect(() => {
    // Selecting even the same URL cancels App's pending bookmark connection.
    // StrictMode replays the probe, but each mount only needs to select the URL once.
    if (syncedUrl.current !== backendUrl) {
      setServiceUrl(backendUrl);
      syncedUrl.current = backendUrl;
    }
    void probe();
    // Ignore an outstanding response from this mount (including effect replay).
    return invalidateProbe;
  }, [backendUrl, invalidateProbe, probe]);

  return {
    isConnected,
    isProbing,
    isUnauthorized,
    backendUrl,
    startPolling,
    stopPolling,
    isPolling,
  };
}
