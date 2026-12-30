import { useCallback, useLayoutEffect, useRef } from 'react';
import { useAppState } from './useAppState';

// Capture the graph's lifetime when a request starts. Re-analysis can replace
// the graph without changing the repo path. Unmounted panels can still write
// to shared app state, so invalidate their requests during commit as well.
export const useGraphRequest = () => {
  const { graph, currentRepo, getRepoSession } = useAppState();
  const generation = useRef(0);
  useLayoutEffect(() => {
    return () => {
      generation.current += 1;
    };
  }, [graph, currentRepo]);

  return useCallback(() => {
    const start = generation.current;
    const session = getRepoSession();
    return () => start === generation.current && session === getRepoSession();
  }, [getRepoSession]);
};
