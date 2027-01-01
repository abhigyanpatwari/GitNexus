import { createContext, useCallback, useContext, useLayoutEffect, useRef } from 'react';
import { useAppState } from './useAppState';

export const GraphVerificationContext = createContext(false);

// A same-named sibling may have published. Hold delivery until the original
// graph either resumes or cancels its requests, including streaming replies.
export const useGraphVerification = (
  verifying: boolean,
  verification: { current: Promise<void> | null },
) => {
  useLayoutEffect(() => {
    if (!verifying) return;
    let resume!: () => void;
    verification.current = new Promise<void>((resolve) => {
      resume = resolve;
    });
    return () => {
      verification.current = null;
      resume();
    };
  }, [verifying, verification]);
};

// Capture the graph's lifetime when a request starts. Re-analysis can replace
// the graph without changing the repo path. Unmounted panels can still write
// to shared app state, so invalidate their requests during commit as well.
export const useGraphRequest = () => {
  const { graph, currentRepo, getRepoSession, runQuery, isDatabaseReady } = useAppState();
  const verifying = useContext(GraphVerificationContext);
  const generation = useRef(0);
  const verification = useRef<Promise<void> | null>(null);
  useLayoutEffect(() => {
    return () => {
      generation.current += 1;
    };
  }, [graph, currentRepo]);

  useGraphVerification(verifying, verification);
  const afterVerification = useCallback(async <T>(request: Promise<T>) => {
    try {
      return await request;
    } finally {
      while (verification.current) await verification.current;
    }
  }, []);
  const beginRequest = useCallback(() => {
    if (verification.current) return null;
    const start = generation.current;
    const session = getRepoSession();
    return () => start === generation.current && session === getRepoSession();
  }, [getRepoSession]);
  return {
    beginRequest,
    runQuery: useCallback(
      (cypher: string, onRateLimit?: () => void) => {
        if (!onRateLimit) return afterVerification(runQuery(cypher));
        // The backend cooldown starts at the headers. Hold the panel notification
        // like the result so the caller can check ownership on the verified graph.
        const notify = () => {
          if (verification.current) void verification.current.then(notify);
          else onRateLimit();
        };
        return afterVerification(runQuery(cypher, notify));
      },
      [afterVerification, runQuery],
    ),
    isDatabaseReady: useCallback(
      () => afterVerification(isDatabaseReady()),
      [afterVerification, isDatabaseReady],
    ),
  };
};
