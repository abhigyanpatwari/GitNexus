/**
 * Shared messages for the server and auto-sync launchers and their forked
 * analysis worker. Keep this contract type-only so a parent can use it
 * without importing the worker entry point or loading the analysis engine.
 */
import type { AnalyzeOptions, AnalyzeResult } from './run-analyze.js';
import type { AnalysisPhaseProgress } from './analysis-progress.js';
import type { PreparedAnalysisHandoff } from './analysis-phase-supervisor.js';

/**
 * The JSON-safe subset of `AnalyzeResult` that crosses the analyze-worker IPC
 * boundary. A `Pick` allowlist — NOT `Omit<…, 'pipelineResult'>`. With `Pick`
 * the allowlist IS the type, so the projection is exhaustive by construction:
 * `projectAnalyzeResultForIpc`'s return literal must name exactly these keys
 * (omitting one is a compile error), and a new field added to `AnalyzeResult`
 * is simply absent from the wire until it is *deliberately* added here. `Omit`
 * couldn't give that guarantee — it kept every other field, including OPTIONAL
 * ones (e.g. `isPrimaryBranch?`), so an optional non-serializable field could be
 * advertised by the type yet silently dropped by the runtime allowlist.
 *
 * `isPrimaryBranch` IS on the wire, under exactly the rule this comment used to
 * cite for excluding it: a server-side consumer now needs it. `analyze-launch.ts`
 * settles the index the run actually wrote, and only the worker knows whether
 * core chose the flat slot or a `branches/<slug>/` sub-slot. It is a boolean, so
 * it is JSON-safe by construction.
 */
export type AnalyzeResultIpc = Pick<
  AnalyzeResult,
  | 'repoName'
  | 'repoPath'
  | 'stats'
  | 'alreadyUpToDate'
  | 'ftsRepairedOnly'
  | 'ftsSkipped'
  | 'graphWriteCollapsed'
  | 'isPrimaryBranch'
  | 'storagePath'
>;

/** Parent → child: start one analysis run. */
export interface StartMessage {
  type: 'start';
  repoPath: string;
  options: AnalyzeOptions;
}

/** A new process may continue only after the graph writer actually exited. */
export interface ContinueMessage {
  type: 'continue';
  repoPath: string;
  options: AnalyzeOptions;
  writerPid: number;
  prepared: GraphPreparedMessage;
}

export interface GraphVisibleMessage {
  type: 'graph-visible';
}

/** Parent → child: request safe cancellation at the next JS-visible checkpoint. */
export interface CancelMessage {
  type: 'cancel';
}

export type ParentMessage = StartMessage | ContinueMessage | CancelMessage | GraphVisibleMessage;

export interface ProgressMessage extends AnalysisPhaseProgress {
  type: 'progress';
  phase: string;
  percent: number;
  message: string;
}

export interface CompleteMessage {
  type: 'complete';
  // JSON-safe projection (no `pipelineResult` / live KnowledgeGraph). This
  // channel is default-JSON child_process IPC — see analyze-worker-ipc.ts.
  result: AnalyzeResultIpc;
}

/** Nonterminal: the graph process still owns its native allocations. */
export interface GraphPreparedMessage {
  type: 'graph-prepared';
  handoff: PreparedAnalysisHandoff;
  result: AnalyzeResultIpc;
}

/** Wait for the serving parent to refresh readers before making paid requests. */
export interface GraphReadyMessage {
  type: 'graph-ready';
}

export interface ErrorMessage {
  type: 'error';
  message: string;
  /**
   * Machine-readable failure code for a parent that wants to branch instead of
   * only surfacing the string. `index-lock-timeout` (#2658 review M2) means
   * acquisition waited past a wait ceiling. Ordinary lock contention is
   * transient (`retryable: true`). An orphan acquisition/reclaim guard
   * (`IndexLockTimeoutError.guardPath` set) is not — retries re-hit the 30s
   * cap and need quiesced recovery (RUNBOOK.md), so `retryable` is false.
   * Absent for a generic failure.
   */
  code?: 'index-lock-timeout';
  /**
   * True when the failure is expected to clear on retry (e.g. lock contention).
   * False when `code` is `index-lock-timeout` because of guard contention.
   */
  retryable?: boolean;
}

/** Child → parent IPC messages. Shared with the parent-side launcher. */
export type WorkerMessage =
  | ProgressMessage
  | GraphPreparedMessage
  | GraphReadyMessage
  | CompleteMessage
  | ErrorMessage;
