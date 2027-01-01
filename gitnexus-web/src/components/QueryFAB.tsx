import { useState, useRef, useEffect, useCallback, useId } from 'react';
import {
  Terminal,
  Play,
  X,
  ChevronDown,
  ChevronUp,
  Loader2,
  Sparkles,
  Table,
} from '@/lib/lucide-icons';
import { BackendError } from '../services/backend-client';
import { useAppState } from '../hooks/useAppState';
import { useGraphRequest } from '../hooks/useGraphRequest';
import { useTranslation } from 'react-i18next';

const EXAMPLE_QUERIES = [
  {
    labelKey: 'functions',
    query: `MATCH (n:Function) RETURN n.id AS id, n.name AS name, n.filePath AS path LIMIT 50`,
  },
  {
    labelKey: 'classes',
    query: `MATCH (n:Class) RETURN n.id AS id, n.name AS name, n.filePath AS path LIMIT 50`,
  },
  {
    labelKey: 'interfaces',
    query: `MATCH (n:Interface) RETURN n.id AS id, n.name AS name, n.filePath AS path LIMIT 50`,
  },
  {
    labelKey: 'calls',
    query: `MATCH (a:File)-[r:CodeRelation {type: 'CALLS'}]->(b:Function) RETURN a.id AS id, a.name AS caller, b.name AS callee LIMIT 50`,
  },
  {
    labelKey: 'imports',
    query: `MATCH (a:File)-[r:CodeRelation {type: 'IMPORTS'}]->(b:File) RETURN a.id AS id, a.name AS from, b.name AS imports LIMIT 50`,
  },
];

export const QueryFAB = () => {
  const { t } = useTranslation(['common', 'graph']);
  const {
    setHighlightedNodeIds,
    setQueryResult,
    queryResult,
    clearQueryHighlights,
    graph,
    captureConnection,
    queryReadiness,
    serverDisconnected,
    serverBaseUrl,
    currentRepo,
  } = useAppState();
  const { beginRequest, runQuery, isDatabaseReady } = useGraphRequest();

  const [isExpanded, setIsExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [showExamples, setShowExamples] = useState(false);
  const [showResults, setShowResults] = useState(true);

  // Completed diagnostics belong to the loaded graph across heartbeat outages.
  useEffect(() => {
    setError(null);
  }, [graph, currentRepo, serverBaseUrl]);

  // A stale response must not overwrite another connection's results or errors.
  const requestId = useRef<symbol | null>(null);
  useEffect(() => {
    setIsRunning(false);
    return () => {
      // Only an interrupted Run leaves a superseded table behind. A heartbeat
      // outage alone does not invalidate completed results for this graph.
      if (requestId.current) clearQueryHighlights();
      requestId.current = null;
    };
  }, [graph, currentRepo, serverBaseUrl, serverDisconnected, clearQueryHighlights]);

  useEffect(() => {
    if (
      (serverDisconnected || queryReadiness === 'ready') &&
      error instanceof BackendError &&
      error.code === 'rate_limited'
    ) {
      setError(null);
    }
  }, [serverDisconnected, queryReadiness, error]);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const readinessMessageId = useId();
  let readinessMessage: string | null = null;
  if (queryReadiness === 'checking') readinessMessage = t('graph:queryFab.checkingReadiness');
  else if (queryReadiness === 'unavailable') readinessMessage = t('graph:queryFab.dbNotReady');

  useEffect(() => {
    if (isExpanded && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [isExpanded]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setShowExamples(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isExpanded) {
        setIsExpanded(false);
        setShowExamples(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isExpanded]);

  const handleRunQuery = useCallback(async () => {
    if (!query.trim() || isRunning || queryReadiness !== 'ready') return;

    if (!graph) {
      setError(new Error(t('graph:queryFab.noProject')));
      return;
    }

    const isCurrent = beginRequest();
    if (!isCurrent) return;
    const id = Symbol();
    requestId.current = id;
    const current = captureConnection();
    const ownsRequest = () => requestId.current === id && isCurrent() && current();
    setIsRunning(true);
    setError(null);

    try {
      const ready = await isDatabaseReady();
      if (!ownsRequest()) return;
      if (!ready) {
        clearQueryHighlights();
        // Recovery only checks readiness. The user must submit again.
        setError(new Error(t('graph:queryFab.notSent')));
        return;
      }
      const startTime = performance.now();
      const rows = await runQuery(query, () => {
        // The 429 is final. Readiness gates the next Run while the error body loads.
        if (!ownsRequest()) return;
        clearQueryHighlights();
        setError(new BackendError(t('graph:queryFab.throttled'), 429, 'rate_limited'));
        setIsRunning(false);
      });
      if (!ownsRequest()) return;
      const executionTime = performance.now() - startTime;

      // Extract node IDs from results - handles various formats
      // 1. Array format: first element if it looks like a node ID
      // 2. Object format: any field ending with 'id' (case-insensitive)
      // 3. Values matching node ID pattern: Label:path:name
      const nodeIdPattern = /^(File|Function|Class|Method|Interface|Folder|CodeElement):/;

      const nodeIds = rows
        .flatMap((row) => {
          const ids: string[] = [];

          if (Array.isArray(row)) {
            // Array format - check all elements for node ID patterns
            row.forEach((val) => {
              if (typeof val === 'string' && (nodeIdPattern.test(val) || val.includes(':'))) {
                ids.push(val);
              }
            });
          } else if (typeof row === 'object' && row !== null) {
            // Object format - check fields ending with 'id' and values matching patterns
            Object.entries(row).forEach(([key, val]) => {
              const keyLower = key.toLowerCase();
              if (typeof val === 'string') {
                // Field name contains 'id'
                if (keyLower.includes('id') || keyLower === 'id') {
                  ids.push(val);
                }
                // Value matches node ID pattern
                else if (nodeIdPattern.test(val)) {
                  ids.push(val);
                }
              }
            });
          }

          return ids;
        })
        .filter(Boolean)
        .filter((id, index, arr) => arr.indexOf(id) === index);

      setQueryResult({ rows, nodeIds, executionTime });
      setHighlightedNodeIds(new Set(nodeIds));
    } catch (err) {
      if (!ownsRequest()) return;
      setError(err instanceof Error ? err : new Error(t('graph:queryFab.executionFailed')));
      setQueryResult(null);
      setHighlightedNodeIds(new Set());
    } finally {
      if (requestId.current === id) {
        // A disconnect may release the probe before the effect cleanup runs.
        if (current()) requestId.current = null;
        setIsRunning(false);
      }
    }
  }, [
    query,
    isRunning,
    queryReadiness,
    graph,
    beginRequest,
    captureConnection,
    isDatabaseReady,
    clearQueryHighlights,
    runQuery,
    setHighlightedNodeIds,
    setQueryResult,
    t,
  ]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      handleRunQuery();
    }
  };

  const handleSelectExample = (exampleQuery: string) => {
    setQuery(exampleQuery);
    setShowExamples(false);
    textareaRef.current?.focus();
  };

  const dismissQueryOutput = () => {
    // A 429 can still be reading its body after the header alert is dismissed.
    if (error instanceof BackendError && error.code === 'rate_limited') requestId.current = null;
    clearQueryHighlights();
    setError(null);
  };

  const handleClose = () => {
    setIsExpanded(false);
    setShowExamples(false);
    dismissQueryOutput();
  };

  const handleClear = () => {
    setQuery('');
    dismissQueryOutput();
    textareaRef.current?.focus();
  };

  if (!isExpanded) {
    return (
      <button
        onClick={() => {
          setIsExpanded(true);
          if (queryReadiness === 'unavailable') void isDatabaseReady();
        }}
        className="group absolute bottom-4 left-4 z-20 flex items-center gap-2 rounded-xl bg-gradient-to-r from-cyan-500 to-teal-500 px-4 py-2.5 text-sm font-medium text-white shadow-[0_0_20px_rgba(6,182,212,0.4)] transition-all duration-200 hover:-translate-y-0.5 hover:shadow-[0_0_30px_rgba(6,182,212,0.6)]"
      >
        <Terminal className="h-4 w-4" />
        <span>{t('graph:queryFab.query')}</span>
        {queryResult && queryResult.nodeIds.length > 0 && (
          <span className="ml-1 rounded-md bg-white/20 px-1.5 py-0.5 text-xs font-semibold">
            {queryResult.nodeIds.length}
          </span>
        )}
      </button>
    );
  }

  return (
    <div
      ref={panelRef}
      className="absolute bottom-4 left-4 z-20 w-[480px] max-w-[calc(100%-2rem)] animate-fade-in rounded-xl border border-cyan-500/30 bg-deep/95 shadow-[0_0_40px_rgba(6,182,212,0.2)] backdrop-blur-md"
    >
      <div className="flex items-center justify-between border-b border-border-subtle px-4 py-3">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-cyan-500 to-teal-500">
            <Terminal className="h-4 w-4 text-white" />
          </div>
          <span className="text-sm font-medium">{t('graph:queryFab.cypherQuery')}</span>
        </div>
        <button
          aria-label={t('common:actions.close')}
          onClick={handleClose}
          className="rounded-md p-1.5 text-text-muted transition-colors hover:bg-hover hover:text-text-primary"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="p-3">
        <div className="relative">
          <textarea
            ref={textareaRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="MATCH (n:Function) RETURN n.name, n.filePath LIMIT 10"
            rows={3}
            className="w-full resize-none rounded-lg border border-border-subtle bg-surface px-3 py-2.5 font-mono text-sm text-text-primary transition-all outline-none placeholder:text-text-muted focus:border-cyan-500/50 focus:ring-2 focus:ring-cyan-500/20"
          />
        </div>

        <div className="mt-3 flex items-center justify-between">
          <div className="relative">
            <button
              onClick={() => setShowExamples(!showExamples)}
              className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs text-text-secondary transition-colors hover:bg-hover hover:text-text-primary"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>{t('graph:queryFab.examples')}</span>
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform ${showExamples ? 'rotate-180' : ''}`}
              />
            </button>

            {showExamples && (
              <div className="absolute bottom-full left-0 mb-2 w-64 animate-fade-in rounded-lg border border-border-subtle bg-surface py-1 shadow-xl">
                {EXAMPLE_QUERIES.map((example) => (
                  <button
                    key={example.labelKey}
                    onClick={() => handleSelectExample(example.query)}
                    className="w-full px-3 py-2 text-left text-sm text-text-secondary transition-colors hover:bg-hover hover:text-text-primary"
                  >
                    {t(`graph:queryFab.exampleLabels.${example.labelKey}`)}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            {query && (
              <button
                onClick={handleClear}
                className="rounded-md px-3 py-1.5 text-xs text-text-secondary transition-colors hover:bg-hover hover:text-text-primary"
              >
                {t('graph:queryFab.clear')}
              </button>
            )}
            <button
              onClick={handleRunQuery}
              disabled={!query.trim() || isRunning || queryReadiness !== 'ready'}
              aria-describedby={readinessMessage ? readinessMessageId : undefined}
              className="flex items-center gap-1.5 rounded-md bg-gradient-to-r from-cyan-500 to-teal-500 px-4 py-1.5 text-sm font-medium text-white shadow-[0_0_15px_rgba(6,182,212,0.3)] transition-all hover:shadow-[0_0_20px_rgba(6,182,212,0.5)] disabled:cursor-not-allowed disabled:opacity-50 disabled:shadow-none"
            >
              {isRunning ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              <span>{t('graph:queryFab.run')}</span>
              <kbd className="ml-1 rounded bg-white/20 px-1 py-0.5 text-[10px]">⌘↵</kbd>
            </button>
          </div>
        </div>
        {readinessMessage && (
          <div className="mt-2 flex items-center justify-between gap-2 text-xs text-amber-400">
            <output id={readinessMessageId}>{readinessMessage}</output>
            {queryReadiness === 'unavailable' && !serverDisconnected && (
              <button onClick={() => void isDatabaseReady()} className="shrink-0 underline">
                {t('graph:queryFab.checkAgain')}
              </button>
            )}
          </div>
        )}
      </div>

      {error && (
        <div className="border-t border-red-500/20 bg-red-500/10 px-4 py-2">
          <p role="alert" className="font-mono text-xs text-red-400">
            {error.message}
          </p>
        </div>
      )}

      {queryResult && !error && (
        <div className="border-t border-cyan-500/20">
          <div className="flex items-center justify-between bg-cyan-500/5 px-4 py-2.5">
            <div className="flex items-center gap-3 text-xs">
              <span className="text-text-secondary">
                <span className="font-semibold text-cyan-400">{queryResult.rows.length}</span>{' '}
                {t('graph:queryFab.rows')}
              </span>
              {queryResult.nodeIds.length > 0 && (
                <span className="text-text-secondary">
                  <span className="font-semibold text-cyan-400">{queryResult.nodeIds.length}</span>{' '}
                  {t('graph:queryFab.highlighted')}
                </span>
              )}
              <span className="text-text-muted">{queryResult.executionTime.toFixed(1)}ms</span>
            </div>
            <div className="flex items-center gap-2">
              {queryResult.nodeIds.length > 0 && (
                <button
                  onClick={clearQueryHighlights}
                  className="text-xs text-text-muted transition-colors hover:text-text-primary"
                >
                  {t('graph:queryFab.clear')}
                </button>
              )}
              <button
                onClick={() => setShowResults(!showResults)}
                className="flex items-center gap-1 text-xs text-text-muted transition-colors hover:text-text-primary"
              >
                <Table className="h-3 w-3" />
                {showResults ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronUp className="h-3 w-3" />
                )}
              </button>
            </div>
          </div>

          {showResults && queryResult.rows.length > 0 && (
            <div className="scrollbar-thin max-h-48 overflow-auto border-t border-border-subtle">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-surface">
                  <tr>
                    {Object.keys(queryResult.rows[0]).map((key) => (
                      <th
                        key={key}
                        className="border-b border-border-subtle px-3 py-2 text-left font-medium text-text-muted"
                      >
                        {key}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {queryResult.rows.slice(0, 50).map((row, i) => (
                    <tr key={i} className="transition-colors hover:bg-hover/50">
                      {Object.values(row).map((val, j) => (
                        <td
                          key={j}
                          className="max-w-[200px] truncate border-b border-border-subtle/50 px-3 py-1.5 font-mono text-text-secondary"
                        >
                          {typeof val === 'object' ? JSON.stringify(val) : String(val ?? '')}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {queryResult.rows.length > 50 && (
                <div className="border-t border-border-subtle bg-surface px-3 py-2 text-xs text-text-muted">
                  {t('graph:queryFab.showingRows', { count: queryResult.rows.length })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
