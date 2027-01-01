/**
 * Analyze Command
 *
 * Indexes a repository and stores the knowledge graph in .gitnexus/
 *
 * Delegates core analysis to the shared runFullAnalysis orchestrator.
 * This CLI wrapper handles: heap management, progress bar, SIGINT,
 * skill generation (--skills), summary output, and process.exit().
 */

import { isUtf8 } from 'node:buffer';
import {
  type BigIntStats,
  closeSync,
  constants,
  opendirSync,
  openSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import v8 from 'v8';
import { readNodeSizeFlag } from '../lib/node-size-flag.js';
import cliProgress from 'cli-progress';
import { formatAnalyzeFtsSkipSummary } from '../core/search/fts-policy.js';
import { isLbugReady, LbugWipeError } from '../core/lbug/lbug-adapter.js';
import { isStorageWriteRefusal, preflightAnalyzeStorage } from '../core/analyze-write-preflight.js';
import { findUndeclaredRelationPairError } from '../core/lbug/rel-pair-routing.js';
import { causeChain } from '../lib/utils.js';
import {
  getOsPageSize,
  isLbugCheckpointIoError,
  isLbugCheckpointBusyError,
  isLbugPageSizeFrameError,
  isPageSizeAwareLadybug,
  isWalCorruptionError,
  parseWalCheckpointThreshold,
  WAL_RECOVERY_SUGGESTION,
} from '../core/lbug/lbug-config.js';
import {
  getGlobalRegistryPath,
  RegistryNameCollisionError,
  AnalysisNotFinalizedError,
  assertAnalysisFinalized,
  type AnalyzerRunnerIdentity,
} from '../storage/repo-manager.js';
import {
  getGitRoot,
  hasGitDir,
  linkedAnalysisSource,
  getDefaultBranch,
  selfCommitContextFiles,
  snapshotSelfCommitSafety,
} from '../storage/git.js';
import { IndexLockTimeoutError, isIndexLockGuardTimeout } from '../storage/index-lock.js';
import {
  loadAnalyzeConfig,
  mergeAnalyzeOptions,
  resolveDefaultBranch,
  validateBranchName,
  GitNexusRcError,
} from './analyze-config.js';
import type { AnalyzeOptions } from './analyze-options.js';
import { selectedInstructionFiles } from '../instructions/instruction-files.js';
import {
  parseCliPreparedAnalysis,
  receiveCliAnalysisContinuation,
  type CliAnalysisContinuation,
  type CliPreparedAnalysisMessage,
} from './analyze-phase-ipc.js';
import { AnalysisSupervisorRequired } from '../core/analysis-supervision.js';
import {
  analysisMayEmbed,
  analysisMayExportLegacyVectors,
  analysisSupervisorReservation,
  resolveHostAnalysisResources,
} from '../core/analysis-host-resources.js';
import {
  isConstrainedPdgBuild,
  type AnalysisResourceBudget,
} from '../core/analysis-resource-budget.js';
import { hostGlibcVersion } from '../core/lbug/native-check.js';
import { getRuntimeFingerprint } from '../core/platform/capabilities.js';
import { getMaxFileSizeBannerMessage } from '../core/ingestion/utils/max-file-size.js';
import { resolveGlobRoot } from '../core/ingestion/utils/glob-root.js';
import {
  formatInvalidProcessDetectionOverride,
  formatProcessDetectionBudgetBanner,
  parseProcessDetectionBudgetStrings,
  resolveProcessDetectionBudget,
} from '../core/ingestion/process-detection-budget.js';
import { warnMissingOptionalGrammars, getOptionalGrammarExtensions } from './optional-grammars.js';
import { glob } from 'glob';
import fs from 'fs/promises';
import { cliError, cliWarn } from './cli-message.js';
import { IntegerOptionError, parseIntegerOption, parseMemoryBudgetMb } from './int-option.js';
import {
  HEAP_LIMIT_SOURCE_ENV,
  heapCapMbFor,
  memoryAutopilotDisabled,
  type HeapLimitSource,
} from '../core/ingestion/utils/effective-ram.js';
import { EMBEDDING_DIMS_ERROR, normalizeEmbeddingDims } from './embedding-dims.js';
import { formatElapsed } from './format-elapsed.js';
import { isHfDownloadFailure } from '../core/embeddings/hf-env.js';
import { LocalEmbeddingDimensionError } from '../core/embeddings/config.js';
import {
  isHttpEmbeddingDimsError,
  isHttpEmbeddingError,
  isHttpMode,
  safeUrl,
} from '../core/embeddings/http-client.js';
import {
  assessLocalEmbeddingRuntime,
  isLocalEmbeddingRuntimeBlockerMessage,
  isMissingLocalEmbeddingStackMessage,
  localEmbeddingStackMissingMessage,
} from '../core/embeddings/runtime-support.js';
import {
  ANALYZE_EMBEDDING_INSTALL_TIMEOUT_MS,
  getEmbeddingInstallTimeoutMs,
  getEmbeddingRuntimeDir,
  installEmbeddingRuntime,
} from '../core/embeddings/runtime-install.js';
import { warnIfNpm11NpxRisk } from './resolve-invocation.js';

// Capture stderr.write at module load BEFORE anything (LadybugDB native
// init, progress bar, console redirection) can monkey-patch it. The
// fatal handlers below MUST reach the user even when the analyze path
// has redirected console.* through the progress bar's bar.log() — the
// previous behaviour silently swallowed stack traces and made #1169
// indistinguishable from a no-op success on Windows.
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realStdoutWrite = process.stdout.write.bind(process.stdout);

const writeFatalToStderr = (label: string, err: unknown): void => {
  const isErr = err instanceof Error;
  const message = isErr ? err.message : String(err);
  realStderrWrite(`\n  ${label}: ${message}\n`);
  if (isErr && err.stack) realStderrWrite(`${err.stack}\n`);
  // Walk and print the `cause` chain. The phase runner wraps the underlying
  // failure as `new Error("Phase 'X' failed: …", { cause })`, so the original
  // error (e.g. a WorkerPoolDispatchError carrying the worker-side stack from
  // #2068) is only reachable via `.cause`. Without this the user sees the
  // wrapper's main-thread stack and never the real frame. `cause.stack` already
  // begins with the cause's message, so we print the stack alone (not message +
  // stack) to avoid repeating it. `causeChain` owns the traversal and the depth
  // bound that stops a cyclic `cause` looping — this used to be one of four
  // hand-rolled copies that had already drifted apart on both. Uses
  // realStderrWrite so the redirected console.error's ANSI clear-line wrapping
  // can't erase it (#1169). The head is skipped: it was just printed above.
  for (const cause of causeChain(isErr ? (err as { cause?: unknown }).cause : undefined)) {
    realStderrWrite(`\n  Caused by: ${cause.stack ?? cause.message}\n`);
  }
};

let fatalHandlersInstalled = false;

/**
 * Install one-shot `unhandledRejection` / `uncaughtException` handlers
 * that surface the failure to the real stderr (bypassing any console
 * redirection installed by the progress bar) and force a non-zero exit
 * code. Without these, an async error escaping {@link analyzeCommand}'s
 * try/catch was reported as exit 0 with no diagnostic — the silent
 * failure mode tracked in #1169.
 */
const installFatalHandlers = (): void => {
  if (fatalHandlersInstalled) return;
  fatalHandlersInstalled = true;
  process.on('unhandledRejection', (err) => {
    writeFatalToStderr('Analysis failed (unhandled rejection)', err);
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    writeFatalToStderr('Analysis failed (uncaught exception)', err);
    process.exit(1);
  });
};

/**
 * RAM-aware re-exec heap cap (MB) — the formula itself is single-sourced in
 * `core/ingestion/utils/effective-ram.ts` (`heapCapMbFor`), shared with the
 * server's analyze fork. `constrainedBytes` is the cgroup limit or `null`;
 * it is honored only as a real, smaller-than-physical cap, because
 * `process.constrainedMemory()` returns a huge sentinel when UNCONSTRAINED.
 * (Observed rationale: a cap ≥ RAM made V8 collect lazily and swap-thrash —
 * the #2649 worker-timeout cascade on 16 GB boxes.)
 */
export function computeHeapCapMb(totalBytes: number, constrainedBytes: number | null): number {
  const effectiveBytes =
    constrainedBytes !== null && constrainedBytes > 0 && constrainedBytes < totalBytes
      ? constrainedBytes
      : totalBytes;
  return heapCapMbFor(effectiveBytes);
}

function readConstrainedBytes(): number | null {
  if (typeof process.constrainedMemory !== 'function') return null;
  const c = process.constrainedMemory();
  return typeof c === 'number' && c > 0 ? c : null;
}

const HEAP_MB = computeHeapCapMb(os.totalmem(), readConstrainedBytes());
const TEST_RESPAWN_HEAP_MB = Number(process.env.GITNEXUS_TEST_RESPAWN_HEAP_MB);
const RESPAWN_HEAP_MB =
  Number.isFinite(TEST_RESPAWN_HEAP_MB) && TEST_RESPAWN_HEAP_MB > 0
    ? Math.floor(TEST_RESPAWN_HEAP_MB)
    : HEAP_MB;
const HEAP_FLAG = `--max-old-space-size=${RESPAWN_HEAP_MB}`;
/** Larger semi-space (young-gen) cuts minor-GC frequency + promotion churn during
 *  the multi-million-node graph build/emit. Allowed in NODE_OPTIONS (unlike
 *  --stack-size), so it propagates to the re-exec env cleanly. */
const SEMI_SPACE_MB = 128;
const SEMI_FLAG = `--max-semi-space-size=${SEMI_SPACE_MB}`;
/** Increase default stack size (KB) to prevent stack overflow on deep class hierarchies. */
const STACK_KB = 4096;
const STACK_FLAG = `--stack-size=${STACK_KB}`;
const RESPAWN_OUTPUT_TAIL_CHARS = 1024 * 1024;
const RESPAWN_PROGRESS_ENV = 'GITNEXUS_RESPAWN_PROGRESS_TTY';
/** How often analyze prints a progress line when stderr is not a terminal. */
const PLAIN_PROGRESS_INTERVAL_MS = 10_000;

/**
 * A progress label is one line of text, yet it can carry a file name, and a
 * file name can carry escapes or line breaks.
 */
const toProgressLabel = (label: string): string =>
  label.replace(/[\r\n]+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '');

interface CliProgressTerminal {
  cursorSave(): void;
  cursorRestore(): void;
  cursor(enabled: boolean): void;
  lineWrapping(enabled: boolean): void;
  cursorTo(x?: number | null, y?: number | null): void;
  cursorRelative(dx?: number | null, dy?: number | null): void;
  cursorRelativeReset(): void;
  clearRight(): void;
  clearLine(): void;
  clearBottom(): void;
  newline(): void;
  write(s: string, rawWrite?: boolean): void;
  isTTY(): boolean;
  getWidth(): number;
}

const terminalColumns = (): number => {
  const parsed = Number(process.env.COLUMNS);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 80;
};

const ANSI_ESCAPE_PATTERN =
  /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\)|[PX^_][\s\S]*?\x1B\\|[78]|[@-Z\\-_])/y;

interface IntlSegmenterLike {
  segment(input: string): Iterable<{ segment: string }>;
}

type IntlWithOptionalSegmenter = typeof Intl & {
  Segmenter?: new (
    locales?: string | string[],
    options?: { granularity?: 'grapheme' },
  ) => IntlSegmenterLike;
};

const splitGraphemes = (text: string): string[] => {
  const Segmenter = (Intl as IntlWithOptionalSegmenter).Segmenter;
  if (Segmenter) {
    return Array.from(
      new Segmenter(undefined, { granularity: 'grapheme' }).segment(text),
      (s) => s.segment,
    );
  }
  return Array.from(text);
};

const isZeroWidthCodePoint = (codePoint: number): boolean =>
  codePoint === 0x200d ||
  (codePoint >= 0x0300 && codePoint <= 0x036f) ||
  (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
  (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
  (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
  (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
  (codePoint >= 0xfe20 && codePoint <= 0xfe2f);

const isWideCodePoint = (codePoint: number): boolean =>
  codePoint >= 0x1100 &&
  (codePoint <= 0x115f ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd));

const visibleColumns = (text: string): number => {
  let columns = 0;
  for (const char of Array.from(text)) {
    const codePoint = char.codePointAt(0);
    if (codePoint === undefined || isZeroWidthCodePoint(codePoint)) continue;
    columns += isWideCodePoint(codePoint) ? 2 : 1;
  }
  return columns;
};

const readAnsiEscapeAt = (text: string, index: number): string | undefined => {
  ANSI_ESCAPE_PATTERN.lastIndex = index;
  return ANSI_ESCAPE_PATTERN.exec(text)?.[0];
};

const truncateAnsiToColumns = (text: string, maxColumns: number): string => {
  if (!Number.isFinite(maxColumns) || maxColumns <= 0) return '';

  let output = '';
  let columns = 0;
  let index = 0;

  while (index < text.length) {
    const escape = readAnsiEscapeAt(text, index);
    if (escape) {
      output += escape;
      index += escape.length;
      continue;
    }

    const nextEscapeIndex = text.indexOf('\x1B', index);
    const plainEnd = nextEscapeIndex === -1 ? text.length : nextEscapeIndex;
    const plainText = text.slice(index, plainEnd);

    for (const segment of splitGraphemes(plainText)) {
      const width = visibleColumns(segment);
      if (width > 0 && columns + width > maxColumns) return output;
      output += segment;
      columns += width;
    }

    index = plainEnd;
  }

  return output;
};

const createAnsiPipeTerminal = (stream: NodeJS.WriteStream): CliProgressTerminal => {
  let linewrap = true;
  let dy = 0;
  const write = (s: string): void => {
    stream.write(s);
  };
  const moveVertical = (delta: number): void => {
    if (delta > 0) write(`\x1B[${delta}B`);
    else if (delta < 0) write(`\x1B[${Math.abs(delta)}A`);
  };

  return {
    cursorSave: () => write('\x1B7'),
    cursorRestore: () => write('\x1B8'),
    cursor: (enabled) => write(enabled ? '\x1B[?25h' : '\x1B[?25l'),
    lineWrapping: (enabled) => {
      linewrap = enabled;
      write(enabled ? '\x1B[?7h' : '\x1B[?7l');
    },
    cursorTo: (x = null, y = null) => {
      if (typeof y === 'number' && typeof x === 'number') {
        write(`\x1B[${y + 1};${x + 1}H`);
        return;
      }
      if (typeof x === 'number') {
        write(x === 0 ? '\r' : `\x1B[${x + 1}G`);
      }
    },
    cursorRelative: (dx = null, nextDy = null) => {
      if (typeof dx === 'number' && dx !== 0) {
        write(dx > 0 ? `\x1B[${dx}C` : `\x1B[${Math.abs(dx)}D`);
      }
      if (typeof nextDy === 'number' && nextDy !== 0) {
        dy += nextDy;
        moveVertical(nextDy);
      }
    },
    cursorRelativeReset: () => {
      moveVertical(-dy);
      write('\r');
      dy = 0;
    },
    clearRight: () => write('\x1B[0K'),
    clearLine: () => write('\x1B[2K'),
    clearBottom: () => write('\x1B[0J'),
    newline: () => {
      write('\n');
      dy++;
    },
    write: (s, rawWrite = false) => {
      const width = terminalColumns();
      write(linewrap && rawWrite === false ? truncateAnsiToColumns(s, width) : s);
    },
    isTTY: () => true,
    getWidth: terminalColumns,
  };
};

// The supervisor forwards the child's progress to its own stderr.
const shouldBridgeRespawnProgressTty = (): boolean => process.stderr.isTTY === true;

interface RespawnExit {
  prepared?: CliPreparedAnalysisMessage;
  writerPid?: number;
  status?: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  message?: string;
  forwardedSignal?: NodeJS.Signals;
}

const appendOutputTail = (tail: string, chunk: unknown): string => {
  const text = Buffer.isBuffer(chunk)
    ? chunk.toString('utf8')
    : typeof chunk === 'string'
      ? chunk
      : String(chunk ?? '');
  if (!text) return tail;
  const next = tail + text;
  return next.length > RESPAWN_OUTPUT_TAIL_CHARS ? next.slice(-RESPAWN_OUTPUT_TAIL_CHARS) : next;
};

/**
 * Run the respawned analyzer while teeing child output through to the parent
 * and keeping a bounded tail for crash classification.
 *
 * `execFileSync(..., { stdio: 'inherit' })` preserved live progress but hid
 * stderr/stdout from the parent on abnormal exits. That made every
 * SIGABRT/status-134 child look like an output-less V8 heap OOM, even when the
 * terminal had already shown a native crash such as
 * `libc++abi: ... Napi::Error`. Piped streams plus an explicit tee keeps the UX
 * and gives `childProcessLikelyOom` the evidence it needs.
 */
const runRespawnedAnalyze = (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  continuation?: CliAnalysisContinuation,
): Promise<RespawnExit> =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let forwardedSignal: NodeJS.Signals | undefined;
    let prepared: CliPreparedAnalysisMessage | undefined;
    let phaseError: string | undefined;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(process.execPath, [...args], {
      stdio: ['inherit', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
      env,
    });
    const forwardSignal = (signal: NodeJS.Signals): void => {
      forwardedSignal ??= signal;
      // This is a standalone process, not a native worker thread. A wedged
      // process may be killed after grace; dirty/staged receipts recover it.
      cancelTimer ??= setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 60_000);
      if (child.connected) {
        try {
          child.send({ type: 'cancel' }, () => {
            /* Actual exit remains the release boundary. */
          });
        } catch {
          /* A disconnected child cancels at its next safe point. */
        }
      }
    };
    const forwardSigint = () => forwardSignal('SIGINT');
    const forwardSigterm = () => forwardSignal('SIGTERM');
    const finish = (exit: RespawnExit): void => {
      if (settled) return;
      settled = true;
      clearTimeout(cancelTimer);
      process.removeListener('SIGINT', forwardSigint);
      process.removeListener('SIGTERM', forwardSigterm);
      resolve({
        ...exit,
        ...(phaseError ? { status: 1, message: phaseError } : {}),
        forwardedSignal,
        prepared,
        writerPid: child.pid,
      });
    };

    process.on('SIGINT', forwardSigint);
    process.on('SIGTERM', forwardSigterm);

    child.on('message', (message: unknown) => {
      try {
        const type = (message as { type?: string })?.type;
        if (type === 'graph-prepared') {
          if (continuation || prepared) throw new Error('Unexpected repeated graph phase');
          prepared = parseCliPreparedAnalysis(message);
        } else if (type === 'analysis-continuation-ready' && continuation) {
          child.send(continuation, (error) => {
            if (error) phaseError = error.message;
          });
        } else if (
          (type === 'analysis-ready' || type === 'analysis-watch-ready') &&
          forwardedSignal
        ) {
          // Cancellation may arrive while the child is still loading modules.
          forwardSignal(forwardedSignal);
        }
      } catch (error) {
        // Never kill a native-active child for malformed IPC. Its exit remains
        // the release boundary and a failed projection cannot start a model.
        phaseError = error instanceof Error ? error.message : String(error);
      }
    });

    child.stdout?.on('data', (chunk) => {
      stdout = appendOutputTail(stdout, chunk);
      realStdoutWrite(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendOutputTail(stderr, chunk);
      realStderrWrite(chunk);
    });
    child.on('error', (err) => {
      finish({
        status: 1,
        signal: null,
        stdout,
        stderr,
        message: err instanceof Error ? err.message : String(err),
      });
    });
    child.on('close', (status, signal) => {
      finish({
        status,
        signal,
        stdout,
        stderr,
        message: `Command failed: ${process.execPath} ${args.join(' ')}`,
      });
    });
  });

/**
 * Heuristic for "child re-exec likely died from V8 OOM".
 *
 * Platform-independent detection is best-effort: V8/Node usually emit stable
 * heap-exhaustion phrases in stderr/message across Linux/macOS/Windows (for
 * example "JavaScript heap out of memory" or "Reached heap limit"). When the
 * child produced no output at all, we still treat status 134/SIGABRT as likely
 * heap OOM. If stderr/stdout contains a native crash diagnostic, the output
 * evidence wins and we do not print heap guidance.
 */
const childProcessLikelyOom = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    status?: unknown;
    signal?: unknown;
    stderr?: unknown;
    stdout?: unknown;
    message?: unknown;
  };

  const hasHeapOomSignature = (v: unknown): boolean => {
    const text = (
      Buffer.isBuffer(v) ? v.toString('utf8') : typeof v === 'string' ? v : ''
    ).toLowerCase();
    if (!text) return false;
    return (
      text.includes('javascript heap out of memory') ||
      text.includes('reached heap limit') ||
      text.includes('allocation failed - javascript heap out of memory') ||
      text.includes('fatalprocessoutofmemory')
    );
  };

  const fields = [e.message, e.stderr, e.stdout];
  if (fields.some((v) => hasHeapOomSignature(v))) return true;

  const hasAnyChildOutput = [e.stderr, e.stdout].some(
    (v) => (Buffer.isBuffer(v) && v.length > 0) || (typeof v === 'string' && v.length > 0),
  );
  if (hasAnyChildOutput) return false;

  return e.status === 134 || e.signal === 'SIGABRT';
};

const childProcessLikelyNativeAbort = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    stderr?: unknown;
    stdout?: unknown;
    message?: unknown;
  };
  const hasNativeAbortSignature = (v: unknown): boolean => {
    const text = (
      Buffer.isBuffer(v) ? v.toString('utf8') : typeof v === 'string' ? v : ''
    ).toLowerCase();
    if (!text) return false;
    return (
      text.includes('napi::error') ||
      text.includes('libc++abi: terminating') ||
      text.includes('abort trap') ||
      text.includes('native stack') ||
      text.includes('native worker') ||
      text.includes('native binding')
    );
  };

  return [e.message, e.stderr, e.stdout].some((v) => hasNativeAbortSignature(v));
};

const forceHeapOOMForTestIfEnabled = (): void => {
  if (process.env.GITNEXUS_TEST_FORCE_HEAP_OOM !== '1') return;
  // Allocate JS strings (not Buffers) so pressure lands on V8 heap itself.
  // Buffers can allocate off-heap, which makes OOM triggering less reliable.
  const chunks: string[] = [];
  for (;;) chunks.push('x'.repeat(1024 * 1024));
};

// 64 MiB keeps auto-checkpoint enabled but triggers less frequently than
// Ladybug's stock ~16 MiB threshold, reducing rename/remove churn on large
// runs. Also matches the GitNexus default in `lbug-config.ts`.
//
// IMPORTANT: keep README examples (`README.md`, `gitnexus/README.md`) and
// the `DEFAULT_WAL_CHECKPOINT_THRESHOLD` constant in
// `gitnexus/src/core/lbug/lbug-config.ts` in sync with this value.
const RECOMMENDED_WAL_CHECKPOINT_THRESHOLD = 64 * 1024 * 1024;

/** CLI and watch must preserve the same explicit heap/autopilot opt-outs. */
export function usesManualAnalysisHeap(memoryBudget?: string): boolean {
  return (
    memoryBudget === undefined &&
    (process.env.GITNEXUS_ANALYSIS_MANUAL_HEAP === '1' ||
      (process.env.GITNEXUS_ANALYSIS_SUPERVISED !== '1' &&
        (memoryAutopilotDisabled() ||
          parseMaxOldSpaceMb(process.execArgv) !== null ||
          (ambientMaxOldSpaceMb(process.execArgv, process.env.NODE_OPTIONS ?? '') ?? 0) >=
            RESPAWN_HEAP_MB)))
  );
}

/**
 * How an analyze that will not re-exec itself states its main heap for
 * admission. A pinned `--max-old-space-size` is the operator's reservation and
 * must fit. V8's own default limit (the autopilot declined, nothing pinned) is
 * only a ceiling: reserving it in full refuses every host below about 15.8 GiB.
 */
export function manualHeapAdmission(): { mainHeapMb?: number; mainHeapLimitMb?: number } {
  const limitMb = Math.ceil(v8.getHeapStatistics().heap_size_limit / 1024 ** 2);
  const pinned =
    (readNodeSizeFlag(process.execArgv, 'max-old-space-size') ??
      readNodeSizeFlag(process.env.NODE_OPTIONS ?? '', 'max-old-space-size') ??
      0) > 0;
  return pinned ? { mainHeapMb: limitMb } : { mainHeapLimitMb: limitMb };
}

/**
 * Last `--max-old-space-size` value (MB) in a NODE_OPTIONS string, or `null`
 * when absent/unparseable. Last occurrence wins, matching V8's own
 * later-flag-wins semantics when NODE_OPTIONS repeats a flag.
 */
export function parseMaxOldSpaceMb(nodeOptions: string | readonly string[]): number | null {
  return readNodeSizeFlag(nodeOptions, 'max-old-space-size') || null;
}

/**
 * The NODE_OPTIONS `--max-old-space-size` pin this process runs under: null
 * when absent or zero, or when the command line sets the flag too (even to 0),
 * since Node applies the command-line value last.
 */
function ambientMaxOldSpaceMb(execArgv: readonly string[], nodeOptions: string): number | null {
  return readNodeSizeFlag(execArgv, 'max-old-space-size') === undefined
    ? parseMaxOldSpaceMb(nodeOptions)
    : null;
}

export function forwardedSignalExitCode(signal: NodeJS.Signals, cleanTermination: boolean): number {
  if (cleanTermination) return 0;
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGTERM') return 143;
  return 1;
}

/** Old-space and semi-space flags (MB) that give a child a V8 heap of exactly the budget. */
export interface BudgetHeapSizing {
  oldSpaceMb: number;
  semiSpaceMb: number;
}

/**
 * Size the respawn flags so the child's `heap_size_limit` equals the budget
 * (#3137). V8's limit is old space plus three semi-spaces, and V8 rounds the
 * semi-space up to a power of two (measured on Node 22.18: semi 10 → 16), so
 * the semi-space is budget/25 rounded up the same way, capped at the usual
 * 128MB, and the old space takes the rest: 2000 → 1616 + 3 × 128, 200 → 176 + 3 × 8.
 */
export function budgetHeapSizing(budgetMb: number): BudgetHeapSizing {
  const scaled = Math.max(1, Math.floor(budgetMb / 25));
  const semiSpaceMb = Math.min(SEMI_SPACE_MB, 2 ** Math.ceil(Math.log2(scaled)));
  return { oldSpaceMb: budgetMb - 3 * semiSpaceMb, semiSpaceMb };
}

export interface BudgetHeapInput {
  budgetMb: number;
  execArgv: readonly string[];
  nodeOptions: string;
  /** The RAM-aware auto cap the budget replaces. */
  autoCapMb: number;
  /** `GITNEXUS_MEMORY=off`: names Node's default limit as the one replaced. */
  autopilotDisabled: boolean;
  /** Inherited `GITNEXUS_HEAP_LIMIT_SOURCE`; `budget` marks a budget-respawned child. */
  inheritedSource: string | undefined;
}

export interface BudgetHeapDecision {
  respawn: boolean;
  sizing: BudgetHeapSizing;
  /** At most one warning line for the operator; absent in a budget-respawned child. */
  warning?: string;
}

/**
 * The `--memory-budget` heap decision (#3137), kept pure so every branch is
 * testable without a process. The effective requested old space is the last
 * `--max-old-space-size` in execArgv (an explicit 0 there hides NODE_OPTIONS),
 * else in NODE_OPTIONS (every spelling `parseMaxOldSpaceMb` accepts). Only the
 * budget-respawned child keeps running; anything else respawns once at the
 * budget. The budget's own flags follow the user's in the child, so the child
 * always resolves to "at the budget".
 */
export function resolveBudgetHeap(input: BudgetHeapInput): BudgetHeapDecision {
  const { budgetMb, autoCapMb } = input;
  const sizing = budgetHeapSizing(budgetMb);
  const pinnedMb =
    (readNodeSizeFlag(input.execArgv, 'max-old-space-size') ??
      readNodeSizeFlag(input.nodeOptions, 'max-old-space-size')) ||
    null;
  const semiSpaceMb =
    readNodeSizeFlag(input.execArgv, 'max-semi-space-size') ??
    readNodeSizeFlag(input.nodeOptions, 'max-semi-space-size');
  // Only a budget-respawned child carries both the budget's old space and its
  // semi-space, so only it is exactly at the budget. A pin that merely equals
  // the budget leaves V8's young generation on top (a 2000MB pin is a 2048MB
  // heap), so that process respawns once like any other. The respawning
  // parent already logged; the child stays quiet. The env marker alone is not
  // proof — it is inherited — so both budget flags must be present too.
  if (
    input.inheritedSource === 'budget' &&
    pinnedMb === sizing.oldSpaceMb &&
    semiSpaceMb === sizing.semiSpaceMb
  ) {
    return { respawn: false, sizing };
  }
  const swapWarning =
    budgetMb > autoCapMb
      ? `  --memory-budget ${budgetMb}MB is above the ${autoCapMb}MB this machine's RAM supports — analyze may swap-thrash.\n`
      : '';
  const replaced =
    pinnedMb !== null
      ? `the ${pinnedMb}MB --max-old-space-size heap limit`
      : input.autopilotDisabled
        ? `Node's default heap limit`
        : `the auto-sized ${autoCapMb}MB heap cap`;
  return {
    respawn: true,
    sizing,
    warning:
      `  --memory-budget replaces ${replaced}: re-running analyze with a ${budgetMb}MB heap.\n` +
      swapWarning,
  };
}

/** Re-exec the process with the RAM-aware auto heap cap + larger semi-space/stack
 *  if we're currently below that, or at the `--memory-budget` heap (#3137).
 *
 *  Heap-source precedence (#2649, #3137):
 *  - an explicit `--memory-budget` wins over everything, including
 *    `GITNEXUS_MEMORY=off` and any `--max-old-space-size` pin;
 *  - an explicit per-invocation `--max-old-space-size` (execArgv) wins next;
 *  - `GITNEXUS_MEMORY=off` declines the memory autopilot entirely;
 *  - an ambient NODE_OPTIONS heap >= the auto cap is honored as-is;
 *  - an ambient NODE_OPTIONS heap BELOW the auto cap is treated as an
 *    inherited environment default (devcontainers/CI export one for other
 *    tooling), not a deliberate per-run choice: warn and respawn with the
 *    auto cap. Pre-#2649 this returned early and large repos then OOM'd on
 *    whatever heap the environment happened to specify.
 *
 *  Paths managed by the auto-sizer or `--memory-budget` record the source in
 *  `GITNEXUS_HEAP_LIMIT_SOURCE` (this process when kept, the child env when
 *  respawned) so the parse phase's remedy text advises by source. Explicit
 *  heap pins and `GITNEXUS_MEMORY=off` intentionally leave it unset. */
export async function ensureHeap(
  options: {
    cleanForwardedTermination?: boolean;
    memoryBudget?: string;
    admittedHeapMb?: number;
    limitMallocArenas?: boolean;
  } = {},
): Promise<boolean> {
  const nodeOpts = process.env.NODE_OPTIONS || '';
  if (
    options.memoryBudget === undefined &&
    options.admittedHeapMb !== undefined &&
    !(Number.isFinite(TEST_RESPAWN_HEAP_MB) && TEST_RESPAWN_HEAP_MB > 0)
  ) {
    const decision = resolveBudgetHeap({
      budgetMb: options.admittedHeapMb,
      execArgv: process.execArgv,
      nodeOptions: nodeOpts,
      autoCapMb: RESPAWN_HEAP_MB,
      autopilotDisabled: false,
      inheritedSource: 'budget',
    });
    if (!decision.respawn) return false;
    const ambient = ambientMaxOldSpaceMb(process.execArgv, nodeOpts);
    if (ambient !== null && process.env.GITNEXUS_ANALYSIS_SUPERVISED !== '1') {
      cliWarn(
        `  NODE_OPTIONS pins the heap to ${ambient}MB. Re-running analyze with the admitted ${options.admittedHeapMb}MB main heap.\n`,
      );
    }
    return respawnWithHeap(
      `--max-old-space-size=${decision.sizing.oldSpaceMb}`,
      `--max-semi-space-size=${decision.sizing.semiSpaceMb}`,
      'auto',
      'Analysis likely ran out of memory in its admitted main heap. Raise --memory-budget and, if needed, --resource-budget within available RAM, or reduce the analysis scope. If this persists, it may be a native crash unrelated to heap size.',
      nodeOpts,
      options,
    );
  }
  // The budget is checked BEFORE the GITNEXUS_MEMORY=off return: an explicit
  // flag is a deliberate per-run choice, which the opt-out does not cover.
  if (options.memoryBudget !== undefined) {
    let budgetMb: number;
    try {
      budgetMb = parseMemoryBudgetMb(options.memoryBudget);
    } catch (error) {
      // The CLI's preAction hook rejects bad values first; this covers
      // programmatic callers.
      if (!(error instanceof IntegerOptionError)) throw error;
      cliError(`  ${error.message}\n`);
      process.exitCode = 1;
      return true;
    }
    const decision = resolveBudgetHeap({
      budgetMb,
      execArgv: process.execArgv,
      nodeOptions: nodeOpts,
      autoCapMb: RESPAWN_HEAP_MB,
      autopilotDisabled: memoryAutopilotDisabled(),
      inheritedSource: process.env[HEAP_LIMIT_SOURCE_ENV],
    });
    if (decision.warning) cliWarn(decision.warning);
    if (!decision.respawn) {
      process.env[HEAP_LIMIT_SOURCE_ENV] = 'budget';
      return false;
    }
    const { oldSpaceMb, semiSpaceMb } = decision.sizing;
    return respawnWithHeap(
      `--max-old-space-size=${oldSpaceMb}`,
      `--max-semi-space-size=${semiSpaceMb}`,
      'budget',
      `  Analysis likely ran out of memory (heap limit set to ${budgetMb}MB by --memory-budget).\n` +
        `  This repository's working set exceeds the budget. Raise it, or omit --memory-budget\n` +
        `  to use the auto-sized cap (a budget above physical RAM causes swap-thrash — use with care):\n` +
        `    gitnexus analyze --memory-budget <MB> [your-args]\n` +
        `  If this persists, it may be a native crash unrelated to heap size.\n`,
      nodeOpts,
      options,
    );
  }

  // Explicit opt-out disables auto-sizing ENTIRELY — both the ambient-pin
  // override and the default v8-limit respawn — and is honored SILENTLY:
  // the operator already made the call, and stderr-sensitive consumers
  // (test harnesses, scripts, supervisors that track a single PID) rely on
  // a quiet, single-process run.
  if (memoryAutopilotDisabled()) return false;
  if (parseMaxOldSpaceMb(process.execArgv) !== null) return false;

  const ambientHeapMb = ambientMaxOldSpaceMb(process.execArgv, nodeOpts);
  if (ambientHeapMb !== null) {
    if (ambientHeapMb >= RESPAWN_HEAP_MB) return false;
    cliWarn(
      `  NODE_OPTIONS pins the heap to ${ambientHeapMb}MB — below the ${RESPAWN_HEAP_MB}MB this machine's RAM supports.\n` +
        `  Re-running analyze with the larger auto-sized cap (set GITNEXUS_MEMORY=off to keep the NODE_OPTIONS value).\n`,
    );
  } else {
    const v8Heap = v8.getHeapStatistics().heap_size_limit;
    if (v8Heap >= HEAP_MB * 1024 * 1024 * 0.9) {
      process.env[HEAP_LIMIT_SOURCE_ENV] = 'auto';
      return false;
    }
  }

  return respawnWithHeap(
    HEAP_FLAG,
    SEMI_FLAG,
    'auto',
    `  Analysis likely ran out of memory (heap cap auto-sized to ${RESPAWN_HEAP_MB}MB ≈ 0.75x RAM).\n` +
      `  This repository's working set exceeds available RAM. Use a machine with more RAM,\n` +
      `  or override the cap (a cap above physical RAM causes swap-thrash — use with care):\n` +
      `    NODE_OPTIONS="--max-old-space-size=<MB>" gitnexus analyze [your-args]\n` +
      `    (Windows: set NODE_OPTIONS=--max-old-space-size=<MB> && gitnexus analyze [your-args])\n` +
      `  If this persists, it may be a native crash unrelated to heap size.\n`,
    nodeOpts,
    options,
  );
}

function applyRespawnExit(
  childExit: RespawnExit,
  oomGuidance: string,
  options: { cleanForwardedTermination?: boolean },
): void {
  if (childExit.forwardedSignal !== undefined) {
    process.exitCode = forwardedSignalExitCode(
      childExit.forwardedSignal,
      options.cleanForwardedTermination === true,
    );
    return;
  }
  if (childExit.status !== 0 || childExit.signal) {
    if (childProcessLikelyOom(childExit)) {
      cliError(oomGuidance, { recoveryHint: 'heap-oom-respawn' });
    } else if (childProcessLikelyNativeAbort(childExit)) {
      cliError(
        `  Analysis aborted in a native worker or native binding path.\n` +
          `  Try one of these recovery paths:\n` +
          `    npm uninstall -g gitnexus && npm install -g gitnexus@latest (rebuilds native bindings)\n` +
          `    Use Node 22 LTS if you are on a newer non-LTS runtime.\n`,
        { recoveryHint: 'native-worker-abort' },
      );
    }
    const status =
      typeof childExit.status === 'number' && childExit.status !== 0 ? childExit.status : 1;
    process.exitCode = status;
  }
}

/** Run the analyze child with the given heap flags and map its exit onto this process. */
export async function respawnWithHeap(
  heapFlag: string | undefined,
  semiFlag: string | undefined,
  source: HeapLimitSource | undefined,
  oomGuidance: string,
  nodeOpts: string,
  options: { cleanForwardedTermination?: boolean; limitMallocArenas?: boolean },
): Promise<boolean> {
  // --stack-size is a V8 flag not allowed in NODE_OPTIONS on Node 24+, so pass it
  // only as a direct CLI argument. --max-semi-space-size IS allowed in NODE_OPTIONS.
  const cliFlags = [heapFlag, semiFlag].filter((flag): flag is string => flag !== undefined);
  if (!nodeOpts.includes('--stack-size')) cliFlags.push(STACK_FLAG);

  // Preserve the parent's node flags (execArgv) — dropping them breaks any
  // loader-launched CLI: `node --import tsx src/cli/index.ts` respawned
  // without `--import tsx` cannot execute TypeScript and dies with a
  // swallowed exit 1 (#2649 review). Our heap/semi/stack flags come AFTER
  // execArgv so V8's later-flag-wins semantics resolve duplicates our way.
  // Inspector flags are the one exception: replaying `--inspect[-brk]` makes
  // the child fight the parent for the debug port and die with EADDRINUSE.
  const preservedExecArgv = process.execArgv.filter((a) => !a.startsWith('--inspect'));
  const childArgs = [...preservedExecArgv, ...cliFlags, ...process.argv.slice(1)];
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: [nodeOpts, heapFlag, semiFlag].filter(Boolean).join(' ').trim(),
    [HEAP_LIMIT_SOURCE_ENV]: source,
    GITNEXUS_ANALYSIS_SUPERVISED: '1',
    // The supervised child exits after analysis, so guard reads need no extra process.
    GITNEXUS_ANALYZER_IDENTITY_IN_PROCESS_GUARDS:
      process.env.GITNEXUS_ANALYZER_IDENTITY_IN_PROCESS_GUARDS ?? '1',
    GITNEXUS_ANALYSIS_MANUAL_HEAP: heapFlag === undefined ? '1' : '0',
    GITNEXUS_ANALYSIS_SUPERVISOR_BYTES:
      process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES ?? String(analysisSupervisorReservation()),
  };
  // glibc reads its arena limit at startup. Apply the default to the first
  // analyze child, which runs the parser pool and the graph writer, unless the
  // operator set an arena policy. The publication/embedding child inherits the
  // caller's policy.
  const limitWriterArenas =
    options.limitMallocArenas &&
    process.platform === 'linux' &&
    childEnv.MALLOC_ARENA_MAX === undefined &&
    !/(?:^|:)glibc\.malloc\.arena_max=/.test(childEnv.GLIBC_TUNABLES ?? '') &&
    hostGlibcVersion() !== null;
  // An inherited value must not make the child redraw in place into a stream
  // the supervisor will not forward to a terminal.
  if (shouldBridgeRespawnProgressTty()) childEnv[RESPAWN_PROGRESS_ENV] = '1';
  else delete childEnv[RESPAWN_PROGRESS_ENV];
  let childExit = await runRespawnedAnalyze(
    childArgs,
    limitWriterArenas ? { ...childEnv, MALLOC_ARENA_MAX: '2' } : childEnv,
  );
  if (
    childExit.status === 0 &&
    !childExit.signal &&
    !childExit.forwardedSignal &&
    childExit.prepared
  ) {
    if (!childExit.writerPid) throw new Error('Graph process did not report its PID');
    childExit = await runRespawnedAnalyze(
      childArgs,
      { ...childEnv, GITNEXUS_ANALYSIS_CONTINUATION: '1' },
      { type: 'continue-analysis', writerPid: childExit.writerPid, prepared: childExit.prepared },
    );
  }
  applyRespawnExit(childExit, oomGuidance, options);
  return true;
}

/**
 * GITNEXUS_* env vars that `analyzeCommand` writes for backward-compatible
 * downstream consumption. Snapshotted at function entry and restored in the
 * finally block so that programmatic callers (tests, long-running hosts)
 * don't see leaked state across invocations. `GITNEXUS_WORKER_POOL_SIZE` is
 * NOT in this list: that knob is threaded through `runFullAnalysis` options
 * (see `workerPoolSize` plumbing) so the CLI never has to mutate `process.env`
 * for it in the first place.
 */
const ANALYZE_CLI_ENV_KEYS = [
  'GITNEXUS_ANALYSIS_MAIN_HEAP_MB',
  'GITNEXUS_ANALYSIS_SUPERVISOR_BYTES',
  HEAP_LIMIT_SOURCE_ENV,
  'GITNEXUS_VERBOSE',
  'GITNEXUS_PROFILE_DEFERRED',
  'GITNEXUS_PROFILE_DEFERRED_SLOW_MS',
  'GITNEXUS_DEBUG_HEAP',
  'GITNEXUS_MAX_FILE_SIZE',
  'GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS',
  'GITNEXUS_WAL_CHECKPOINT_THRESHOLD',
  'GITNEXUS_WAL_MANUAL_CHECKPOINT',
  'GITNEXUS_EMBEDDING_THREADS',
  'GITNEXUS_EMBEDDING_BATCH_SIZE',
  'GITNEXUS_EMBEDDING_SUB_BATCH_SIZE',
  'GITNEXUS_EMBEDDING_DEVICE',
  'GITNEXUS_ANALYZE_PROGRESS_ACTIVE',
  'GITNEXUS_ANALYZER_IDENTITY_IN_PROCESS_GUARDS',
  'GITNEXUS_RESOLVE_DEF_GRAPH_ID_MEMO',
  'GITNEXUS_EMBEDDING_URL',
  'GITNEXUS_EMBEDDING_MODEL',
  'GITNEXUS_EMBEDDING_API_KEY',
  'GITNEXUS_EMBEDDING_DIMS',
] as const;

type AnalyzeEnvSnapshot = Record<(typeof ANALYZE_CLI_ENV_KEYS)[number], string | undefined>;

const snapshotAnalyzeEnv = (): AnalyzeEnvSnapshot => {
  const snap = {} as AnalyzeEnvSnapshot;
  for (const k of ANALYZE_CLI_ENV_KEYS) snap[k] = process.env[k];
  return snap;
};

const restoreAnalyzeEnv = (snap: AnalyzeEnvSnapshot): void => {
  for (const k of ANALYZE_CLI_ENV_KEYS) {
    const v = snap[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

/**
 * Whether the post-index skill step should run.
 *
 * The gated block does two things in sequence: (1) generates the community
 * skill files from `--skills`, and (2) re-runs `generateAIContextFiles` so
 * AGENTS.md/CLAUDE.md can reference the freshly written skills. Both are
 * suppressed together — `--index-only` drops the entire step, not just the
 * community-skill write. Name retained for the test contract; see call site
 * in `analyzeCommand` for the AGENTS.md/CLAUDE.md re-generation it also gates.
 *
 * Kept as a pure helper so the `--index-only --skills` contract is unit-tested
 * without booting the full analyze pipeline (#742 review).
 */
export const shouldGenerateCommunitySkillFiles = (
  options: Pick<AnalyzeOptions, 'skills' | 'indexOnly'> | undefined,
  pipelineResult: unknown,
): boolean => Boolean(options?.skills && pipelineResult && !options?.indexOnly);

export const analyzeCommand = async (
  inputPath?: string,
  options?: AnalyzeOptions,
  runnerIdentityAtBootstrap?: AnalyzerRunnerIdentity,
) => {
  // Snapshot before ensureHeap: it records GITNEXUS_HEAP_LIMIT_SOURCE on a
  // kept process, which must not leak into a later programmatic call.
  const envSnap = snapshotAnalyzeEnv();

  // Install fatal handlers before admission so any
  // async error that escapes the try/catch below (#1169) surfaces with
  // a stack trace and a non-zero exit code instead of a silent exit 0.
  installFatalHandlers();

  // Snapshot the GITNEXUS_* env vars that the impl writes for downstream
  // consumption, so they don't leak across `analyzeCommand` invocations in
  // programmatic callers (tests, long-running hosts). `process.exit(0)` on
  // the success path bypasses `finally` — intentional: when the process is
  // exiting, restoration is moot. For early-return paths (validation
  // errors) and the alreadyUpToDate fast path the finally restores the
  // pre-call values.
  try {
    await analyzeCommandImpl(inputPath, options, runnerIdentityAtBootstrap);
  } finally {
    restoreAnalyzeEnv(envSnap);
  }
  // If analyzeCommandImpl returned via a soft `process.exitCode = 1` error path
  // while LadybugDB native handles are still open, the event loop won't drain and
  // the process would HANG (#2264 review P1). The full analyze paths skip-close the
  // DB — handles are left open and reclaimed by process.exit — so a soft return
  // after a real analyze must force the exit. The success path never reaches here
  // (analyzeCommandImpl calls process.exit(0) itself); early-validation errors and
  // unit tests that mock runFullAnalysis never open the DB, so isLbugReady() is
  // false and the soft return is preserved.
  if (isLbugReady()) {
    process.exit(typeof process.exitCode === 'number' ? process.exitCode : 1);
  }
};

/** Commander entrypoint used only by the capture-before-import lazy bootstrap. */
export const analyzeCommandWithRunnerIdentity = async (
  runnerIdentityAtBootstrap: AnalyzerRunnerIdentity,
  inputPath?: string,
  options?: AnalyzeOptions,
): Promise<void> => analyzeCommand(inputPath, options, runnerIdentityAtBootstrap);

export async function analyzeOrWatchCommandWithRunnerIdentity(
  runnerIdentityAtBootstrap: AnalyzerRunnerIdentity,
  inputPath?: string,
  options: AnalyzeOptions = {},
): Promise<void> {
  if (options.watch) {
    const target = await resolveAnalyzePath(inputPath, (message) => {
      cliError(`  ${message}`);
      process.exitCode = 1;
      return null;
    });
    if (target === null) return;
    const { watchCommandWithRunnerIdentity } = await import('./analyze-watch.js');
    // Watch always requires Git. Let it report a missing repository at the pinned cwd.
    const repoPath = inputPath === undefined ? (getGitRoot(target) ?? target) : target;
    await watchCommandWithRunnerIdentity(runnerIdentityAtBootstrap, repoPath, options);
    return;
  }
  await analyzeCommandWithRunnerIdentity(runnerIdentityAtBootstrap, inputPath, options);
}

function refuse(message: string): null {
  console.log(`  ${message}\n`);
  process.exitCode = 1;
  return null;
}

const isDot = (part: string) => part === '.' || part === '..';

function resolveWindowsAnalyzePath(inputPath: string, onRefusal: typeof refuse): string | null {
  if (!/^[\\/]{2}/.test(inputPath)) return path.resolve(inputPath);
  // Check the root before Win32 can turn \\host into a local path or
  // collapse empty components in a UNC share or device prefix.
  const [host, ...parts] = inputPath.slice(2).split(/[\\/]/);
  const hasDots = parts.some(isDot);
  // Only the literal \\?\ prefix disables Win32 slash and dot normalization.
  const literal = inputPath.startsWith('\\\\?\\');
  if (literal && (hasDots || inputPath.includes('/')))
    return onRefusal(`Cannot use /, . or .. in a Windows namespace path: ${inputPath}`);

  const device = host === '?' || host === '.';
  const unc = !device || parts[0]?.toUpperCase() === 'UNC';
  if (unc) {
    const server = device ? parts[1] : host;
    const share = device ? parts[2] : parts[0];
    if (!server || !share || isDot(server) || isDot(share))
      return onRefusal(`Not a directory: ${inputPath}`);
    if (!device) return path.resolve(inputPath);
  }

  return resolveWindowsDevicePath(inputPath, parts, { unc, literal, hasDots }, onRefusal);
}

// A named DOS device may point to a directory. Require a target after GLOBALROOT.
function validWindowsDeviceName([name, target]: string[]): boolean {
  return (
    !!name &&
    !isDot(name) &&
    !/[:<>?"|*]/.test(name) &&
    (name.toUpperCase() !== 'GLOBALROOT' || !!target)
  );
}

function resolveWindowsDevicePath(
  inputPath: string,
  parts: string[],
  { unc, literal, hasDots }: { unc: boolean; literal: boolean; hasDots: boolean },
  onRefusal: typeof refuse,
): string | null {
  const drive = /^[a-z]:$/i.test(parts[0]);
  const deviceVolume =
    parts[0]?.toUpperCase() === 'GLOBALROOT' &&
    parts[1]?.toUpperCase() === 'DEVICE' &&
    !!parts[2] &&
    !isDot(parts[2]);
  if (!drive && !unc && !deviceVolume && !validWindowsDeviceName(parts))
    return onRefusal(`Not a directory: ${inputPath}`);

  // \\.\C: opens the volume. \\.\C:\ names its root. Node can strip that
  // separator even in toNamespacedPath, so pass drive roots on as C:\.
  const volume = parts.splice(0, unc || deviceVolume ? 3 : 1);
  if (!unc && !deviceVolume && !parts.some(Boolean)) {
    if (!parts.length) return onRefusal(`Not a directory: ${inputPath}`);
    if (drive) return volume[0] + '\\';
    return '\\\\' + inputPath[2] + '\\' + volume[0] + '\\';
  }
  if (literal) return inputPath;
  if (!hasDots) return path.resolve(inputPath);

  // For \\.\ and slash variants, normalize within the device volume.
  // Resolving the entire string can let .. remove the drive or UNC share.
  const tail = path.win32.normalize('\\' + parts.filter(Boolean).join('\\'));
  if (tail === '\\' && drive) return volume[0] + tail;
  return `\\\\${inputPath[2]}\\${volume.join('\\')}${tail}`;
}

function posixAnalyzePath(target: string) {
  const parts = target.split('/');
  const lastParent = parts.lastIndexOf('..');
  const relative = !path.isAbsolute(target);
  // process.cwd() can cache the old spelling after a parent is renamed.
  // Use the kernel's current location and keep undecodable bytes out of paths.
  const cwdBytes = relative && lastParent < 0 ? realpathSync.native('.', 'buffer') : undefined;
  const cwd = cwdBytes?.toString();
  const lossyCwd = cwdBytes !== undefined && !isUtf8(cwdBytes);
  let display = target;
  if (lastParent < 0 && !parts.includes('.')) {
    // Report the original spelling if Node's cached cwd no longer describes this directory.
    if (!relative || (!lossyCwd && cwd === process.cwd()))
      display = path.resolve(cwd ?? '/', target);
  }
  return { target, display, parts, lastParent, relative, cwd, lossyCwd };
}

type PosixAnalyzePath = ReturnType<typeof posixAnalyzePath>;

function sameAnalyzeDirectory(directory: string, stat: BigIntStats): boolean {
  // Check traversal without opening .git. Use a suffix as long as "/.git" so
  // ENAMETOOLONG triggers a fallback here, before Git discovery can hide it.
  const candidate = statSync(directory + '/././', { bigint: true });
  return stat.dev === candidate.dev && stat.ino === candidate.ino;
}

function analyzePathDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EACCES' || code === 'EPERM';
}

function physicalAnalyzePath(target: string): Buffer {
  let denial: unknown;
  try {
    return realpathSync.native(target, 'buffer');
  } catch (error) {
    if (process.platform !== 'linux' || path.isAbsolute(target) || !analyzePathDenied(error))
      throw error;
    denial = error;
  }
  // realpath may prepend an inaccessible cwd ancestor to a usable relative link.
  // Ask Linux for the opened directory's path and recheck it before use.
  const fd = openSync(target, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    return readlinkSync(`/proc/self/fd/${fd}`, 'buffer');
  } catch {
    throw denial; // Keep the original error when procfs is unavailable.
  } finally {
    closeSync(fd);
  }
}

function matchingAnalyzeAlias(input: PosixAnalyzePath, stat: BigIntStats): string | undefined {
  const { target, relative, cwd } = input;
  // Expanding a symlink can exceed PATH_MAX or reveal a non-UTF-8 parent.
  // Accept a folded .. or decoded cwd only if it reaches the same directory.
  try {
    const alias = path.resolve(relative ? (cwd ?? realpathSync.native('.')) : '/', target);
    if (sameAnalyzeDirectory(alias, stat)) return alias;
  } catch {
    // The lexical path may be inaccessible even when the physical one is usable.
  }
}

function canRetryAnalyzePath(input: PosixAnalyzePath, error: unknown): boolean {
  if ((error as NodeJS.ErrnoException).code === 'ENAMETOOLONG') return true;
  return (input.relative || input.lastParent >= 0) && analyzePathDenied(error);
}

function resolvePosixAnalyzePath(
  input: PosixAnalyzePath,
  stat: BigIntStats,
  onRefusal: typeof refuse,
): string | null {
  const { target, display, parts, lastParent, cwd, lossyCwd } = input;
  const verified = (directory: string) =>
    sameAnalyzeDirectory(directory, stat)
      ? directory
      : onRefusal(`Directory changed while resolving path: ${display}`);

  let physical: Buffer | undefined;
  // An unrepresentable path can still have a usable fallback. A directory
  // mismatch returns null and must stop resolution instead.
  const preferredPath = (): string | null | undefined => {
    if (lastParent >= 0) {
      // A symlink before .. can change the destination. Keep the caller's
      // alias only when folding .. still reaches the same directory.
      const alias = matchingAnalyzeAlias(input, stat);
      if (alias) return alias;

      // Resolve through the final .. only, preserving a trailing symlink.
      const prefix = parts.slice(0, lastParent + 1).join('/');
      const parent = realpathSync.native(prefix, 'buffer');
      if (isUtf8(parent))
        return verified(path.join(parent.toString(), parts.slice(lastParent + 1).join('/')));
      return;
    }
    if (!lossyCwd) return verified(path.resolve(cwd ?? '/', target));

    // A relative symlink may escape to a path representable as UTF-8.
    physical = physicalAnalyzePath(target);
    if (isUtf8(physical)) return verified(physical.toString());
  };

  try {
    const preferred = preferredPath();
    if (preferred !== undefined) return preferred;
  } catch (error) {
    if (!canRetryAnalyzePath(input, error)) throw error;
  }

  if (lossyCwd) {
    const alias = matchingAnalyzeAlias(input, stat);
    if (alias) return alias;
  }
  physical ??= physicalAnalyzePath(target);
  if (!isUtf8(physical)) {
    const origin = lossyCwd ? 'working directory' : 'resolved parent';
    return onRefusal(`Cannot access path (${origin} is not valid UTF-8): ${display}`);
  }
  return verified(physical.toString());
}

async function checkReadableDirectory(target: string): Promise<void> {
  // Opening a directory checks read permission, including ACLs on Windows.
  const directory = await fs.opendir(target);
  await directory.close();
}

async function checkPosixAnalyzeDirectory(
  input: PosixAnalyzePath,
  onRefusal: typeof refuse,
): Promise<string | null> {
  const { target, relative, display } = input;
  // Finish relative POSIX lookups before yielding to a caller that can chdir.
  // Prepending cwd could exceed PATH_MAX, and normalizing could hide missing/..
  // or shorten an overlong path.
  const stat = relative
    ? statSync(target, { bigint: true })
    : await fs.stat(target, { bigint: true });
  if (!stat.isDirectory()) return onRefusal(`Not a directory: ${display}`);
  if (relative) opendirSync(target).closeSync();
  else await checkReadableDirectory(target);
  return resolvePosixAnalyzePath(input, stat, onRefusal);
}

function refuseAnalyzePathError(
  error: unknown,
  target: string,
  display: string,
  onRefusal: typeof refuse,
): null {
  const code = (error as NodeJS.ErrnoException).code;
  // A trailing slash asks stat to require a directory, even for an existing file.
  if (code === 'ENOTDIR' && target.endsWith('/')) return onRefusal(`Not a directory: ${target}`);
  const problem =
    code === 'ENOENT' || code === 'ENOTDIR'
      ? 'Path does not exist'
      : `Cannot access path (${code ?? (error as Error).message})`;
  return onRefusal(`${problem}: ${display}`);
}

// Pin an omitted path before yielding. Callers decide whether to discover a Git root.
async function resolveAnalyzePath(
  inputPath?: string,
  onRefusal: typeof refuse = refuse,
): Promise<string | null> {
  if (inputPath === '') return onRefusal('Path must not be empty.');
  let target = inputPath ?? '.';
  let display = target;
  try {
    if (process.platform === 'win32') {
      if (inputPath === undefined) return process.cwd();
      const resolved = resolveWindowsAnalyzePath(target, onRefusal);
      if (resolved === null) return null;
      target = resolved;
      display = resolved;
      if (!(await fs.stat(resolved)).isDirectory()) return onRefusal(`Not a directory: ${display}`);
      await checkReadableDirectory(resolved);
      return resolved;
    }

    const input = posixAnalyzePath(target);
    display = input.display;
    if (inputPath === undefined && !input.lossyCwd) return input.cwd ?? process.cwd();
    return await checkPosixAnalyzeDirectory(input, onRefusal);
  } catch (error) {
    return refuseAnalyzePathError(error, target, display, onRefusal);
  }
}

const analyzeCommandImpl = async (
  inputPath?: string,
  cliOptions?: AnalyzeOptions,
  runnerIdentityAtBootstrap?: AnalyzerRunnerIdentity,
): Promise<void> => {
  // ── Resolve the target repo root ──────────────────────────────────
  // Resolved FIRST because `.gitnexusrc` is read from the repo root (not the
  // caller's cwd), and config can set defaults that the validation below
  // consumes. `--skip-git` is a CLI-only flag (never a config key), so the raw
  // CLI options are authoritative for repo-root resolution.
  const target = await resolveAnalyzePath(inputPath);
  if (target === null) return;
  // Only an omitted path without --skip-git walks up to a parent repository.
  const repoPath = inputPath === undefined && !cliOptions?.skipGit ? getGitRoot(target) : target;
  if (!repoPath) {
    console.log(
      '  Not inside a git repository.\n  Tip: pass --skip-git to index any folder without a .git directory.\n',
    );
    process.exitCode = 1;
    return;
  }

  const repoHasGit = hasGitDir(repoPath);
  if (!repoHasGit && !cliOptions?.skipGit) {
    console.log(
      '  Not a git repository.\n  Tip: pass --skip-git to index any folder without a .git directory.\n',
    );
    process.exitCode = 1;
    return;
  }
  if (!repoHasGit) {
    console.log(
      '  Warning: no .git directory found — commit-tracking and incremental updates disabled.\n',
    );
  }

  // Validate an explicit `--default-branch` up front so its errors are
  // attributed to the flag (with a CLI-specific recovery hint) rather than to
  // `.gitnexusrc`, which the user may not even have (#1996 tri-review).
  if (cliOptions?.defaultBranch !== undefined) {
    try {
      cliOptions.defaultBranch = validateBranchName(cliOptions.defaultBranch, '--default-branch');
    } catch (err) {
      cliError(`  ${err instanceof Error ? err.message : String(err)}\n`, {
        recoveryHint: 'default-branch-invalid',
      });
      process.exitCode = 1;
      return;
    }
  }

  // Validate the index-branch selector (#2106) the same way, so a malformed
  // `--branch` exits before any expensive analysis starts. Capture the TRIMMED
  // return so a whitespace-padded value (e.g. " feature" from shell completion)
  // normalizes before the checked-out-branch mismatch guard and slug — otherwise
  // it would false-reject on-branch or create a ghost index when detached.
  if (cliOptions?.branch !== undefined) {
    try {
      cliOptions.branch = validateBranchName(cliOptions.branch, '--branch');
    } catch (err) {
      cliError(`  ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
      return;
    }
  }

  // A blank `--name` would reach the registry as is, and the registry's strict
  // reader refuses a row without a name together with the whole file: every
  // later analyze, remove and query on this machine then fails until
  // registry.json is edited by hand. `.gitnexusrc` already refuses an empty
  // `name`; refuse the flag here, before any analysis runs.
  if (cliOptions?.name?.trim() === '') {
    cliError('  --name must not be empty.\n');
    process.exitCode = 1;
    return;
  }

  if (cliOptions?.sourceWorktree !== undefined) {
    try {
      if (cliOptions.sourceWorktree === '') throw new Error('--source-worktree must not be empty');
      if (!cliOptions.branch || !cliOptions.indexOnly)
        throw new Error('--source-worktree requires --branch and --index-only');
      cliOptions.sourceWorktree = linkedAnalysisSource(repoPath, cliOptions.sourceWorktree);
    } catch (err) {
      cliError(
        `  Invalid --source-worktree: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
      return;
    }
  }

  // ── Load .gitnexusrc and merge: CLI flags override config (#243) ───
  // Parse/validate before the progress bar so a malformed config produces an
  // actionable error and exits before any expensive analysis starts.
  let options: AnalyzeOptions;
  let resolvedDefaultBranch: string;
  try {
    const fileConfig = loadAnalyzeConfig(cliOptions?.sourceWorktree ?? repoPath);
    options = mergeAnalyzeOptions(cliOptions ?? {}, fileConfig);

    // Resolve the default branch threaded into generated context:
    //   CLI --default-branch > .gitnexusrc defaultBranch/branch
    //     > auto-detected origin/HEAD > "main".
    // Detect only when generated context or an explicit index-only branch
    // needs the default label to reserve the primary slot.
    const cliBranch = cliOptions?.defaultBranch;
    const configBranch = fileConfig?.defaultBranch;
    const willGenerateContext = !options.indexOnly && !options.skipAgentsMd;
    const willReservePrimary = options.indexOnly && cliOptions?.branch !== undefined;
    let detectedBranch: string | null = null;
    if (
      cliBranch === undefined &&
      configBranch === undefined &&
      repoHasGit &&
      !cliOptions?.skipGit &&
      (willGenerateContext || willReservePrimary)
    ) {
      try {
        detectedBranch = getDefaultBranch(repoPath);
      } catch {
        detectedBranch = null;
      }
    }
    resolvedDefaultBranch = resolveDefaultBranch({ cliBranch, configBranch, detectedBranch });
  } catch (err) {
    const msg =
      err instanceof GitNexusRcError
        ? err.message
        : `Invalid .gitnexusrc: ${err instanceof Error ? err.message : String(err)}`;
    cliError(`  ${msg}\n`, { recoveryHint: 'gitnexusrc-invalid' });
    process.exitCode = 1;
    return;
  }

  if (
    options.deferEmbeddings &&
    (cliOptions?.embeddings === true || options.dropEmbeddings || options.repairFts)
  ) {
    cliError(
      '  --defer-embeddings conflicts with bare --embeddings, --drop-embeddings and --repair-fts. Use --embeddings <limit> to cap deferred work.\n',
    );
    process.exitCode = 1;
    return;
  }

  if (options.verbose) {
    process.env.GITNEXUS_VERBOSE = '1';
  }

  if (options.maxFileSize !== undefined) {
    try {
      process.env.GITNEXUS_MAX_FILE_SIZE = String(
        parseIntegerOption(options.maxFileSize, '--max-file-size', { minimum: 1 }),
      );
    } catch (error) {
      if (!(error instanceof IntegerOptionError)) throw error;
      cliError(`  ${error.message}.\n`);
      process.exitCode = 1;
      return;
    }
  }

  if (options.workerTimeout) {
    const workerTimeoutSeconds = Number(options.workerTimeout);
    if (!Number.isFinite(workerTimeoutSeconds) || workerTimeoutSeconds < 1) {
      cliError('  --worker-timeout must be at least 1 second.\n');
      process.exitCode = 1;
      return;
    }
    // Keep finite seconds finite in the environment so the pool can apply its timer limit.
    process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS = String(
      Math.min(Math.round(workerTimeoutSeconds * 1000), Number.MAX_SAFE_INTEGER),
    );
  }

  if (options.walCheckpointThreshold !== undefined) {
    const parsed = parseWalCheckpointThreshold(options.walCheckpointThreshold);
    if (parsed === undefined) {
      cliError('  --wal-checkpoint-threshold must be an integer >= -1.\n');
      process.exitCode = 1;
      return;
    }
    process.env.GITNEXUS_WAL_CHECKPOINT_THRESHOLD = String(parsed);
  }

  const processDetectionFromFlags = parseProcessDetectionBudgetStrings(
    {
      maxProcesses: options.maxProcesses,
      maxProcessBranching: options.maxProcessBranching,
      maxProcessTraceDepth: options.maxProcessTraceDepth,
      maxEntryPointCandidates: options.maxEntryPointCandidates,
    },
    (flag, raw) => {
      cliWarn(`  ${formatInvalidProcessDetectionOverride(flag, raw)}\n`);
    },
  );
  // Resolved once: the preflight must compare the index against the budget
  // this run will use, not the default.
  const processDetectionBudget = resolveProcessDetectionBudget(processDetectionFromFlags);
  // The run's publication mode; the preflight judges the index under the same one.
  const graphPublication = 'auto' as const;

  // Preflight storage writability before heap respawn, globbing, and pipeline
  // work. A run that may not write skips the probe: on Linux and Windows the
  // index lock needs no write access, so a read-only up-to-date index still
  // reaches the `Already up to date` fast path there. The file lock used on
  // other platforms needs a writable index directory and refuses it.
  if (process.env.GITNEXUS_ANALYSIS_CONTINUATION !== '1') {
    try {
      await preflightAnalyzeStorage(
        repoPath,
        {
          force: options.force,
          skills: options.skills,
          useParseCache: options.parseCache !== false,
          noShare: options.share === false,
          shareWith: options.shareWith,
          branch: cliOptions?.branch,
          sourceWorktree: cliOptions?.sourceWorktree,
          repoHasGit,
        },
        {
          options: {
            force: options.force,
            skills: options.skills,
            repairFts: options.repairFts,
            useParseCache: options.parseCache !== false,
            dropEmbeddings: options.dropEmbeddings,
            graphPublication,
            pdg: options.pdg,
            routeHookConfig: {
              routeFrameworkAliases: options.routeFrameworkAliases,
              routeHandlerWrappers: options.routeHandlerWrappers,
            },
            springActuatorPath: options.springActuator,
            asyncApiSpecPath: options.asyncapiSpec,
          },
          processDetectionBudget,
        },
      );
    } catch (err) {
      if (!isStorageWriteRefusal(err)) throw err;
      cliError(`  ${err.message}\n`);
      process.exitCode = 1;
      return;
    }
  }

  // `--workers` is threaded through `runFullAnalysis` options → PipelineOptions
  // → createWorkerPool, intentionally bypassing the GITNEXUS_WORKER_POOL_SIZE
  // env channel so this CLI surface never mutates `process.env` for pool size.
  // Tests can therefore re-invoke analyzeCommand with different --workers
  // values back-to-back and observe the value they passed, not whatever the
  // previous call leaked.
  let workerPoolSize: number | undefined;
  if (options.workers !== undefined) {
    try {
      workerPoolSize = parseIntegerOption(options.workers, '--workers', { minimum: 1 });
    } catch (error) {
      if (!(error instanceof IntegerOptionError)) throw error;
      cliError(
        '  --workers must be a positive integer (>= 1). ' +
          'GitNexus parses through a worker pool only — there is no sequential ' +
          'mode, so 0 is not allowed. Omit --workers for an auto-sized pool.\n',
      );
      process.exitCode = 1;
      return;
    }
  }

  // Parse `--embeddings [limit]`: `true` → default cap, string → numeric cap
  // (0 disables the cap entirely). Validated up here so failures match the
  // sibling-validation pattern (exit before bar.start() — otherwise
  // process.exit() leaves the progress bar's hidden cursor uncleared).
  let embeddingsNodeLimit: number | undefined;
  if (options.deferEmbeddings && options.embeddings === true) {
    const { DEFAULT_EMBEDDING_NODE_LIMIT } = await import('../core/embedding-mode.js');
    embeddingsNodeLimit = DEFAULT_EMBEDDING_NODE_LIMIT;
  }
  if (typeof options.embeddings === 'string') {
    try {
      embeddingsNodeLimit = parseIntegerOption(options.embeddings, '--embeddings', {
        minimum: 0,
      });
    } catch (error) {
      if (!(error instanceof IntegerOptionError)) throw error;
      cliError(
        `  --embeddings expects a non-negative integer (got "${options.embeddings}"). ` +
          `Pass 0 to disable the safety cap, or omit the value to keep the default.\n`,
      );
      process.exitCode = 1;
      return;
    }
  }
  const embeddingsEnabled = !options.deferEmbeddings && !!options.embeddings;

  const setPositiveEnv = (
    optionName: string,
    envName: string,
    value: string | undefined,
  ): boolean => {
    if (value === undefined) return true;
    try {
      process.env[envName] = String(parseIntegerOption(value, optionName, { minimum: 1 }));
    } catch (error) {
      if (!(error instanceof IntegerOptionError)) throw error;
      cliError(`  ${error.message}.\n`);
      process.exitCode = 1;
      return false;
    }
    return true;
  };

  if (
    !setPositiveEnv(
      '--embedding-threads',
      'GITNEXUS_EMBEDDING_THREADS',
      options.embeddingThreads,
    ) ||
    !setPositiveEnv(
      '--embedding-batch-size',
      'GITNEXUS_EMBEDDING_BATCH_SIZE',
      options.embeddingBatchSize,
    ) ||
    !setPositiveEnv(
      '--embedding-sub-batch-size',
      'GITNEXUS_EMBEDDING_SUB_BATCH_SIZE',
      options.embeddingSubBatchSize,
    )
  ) {
    return;
  }

  // An empty value resolves to the repository root, so `--asyncapi-spec ""`
  // walks the whole tree — defeating the module's own rule that there is no
  // glob-based auto-discovery, and spending the walk budget on `node_modules`.
  // The HTTP entry point already rejects exactly this value; two doors onto one
  // option must not hold different rules.
  if (options.asyncapiSpec !== undefined && options.asyncapiSpec.trim() === '') {
    cliError('  --asyncapi-spec must be a non-empty path.\n');
    process.exitCode = 1;
    return;
  }

  if (options.embeddingDevice) {
    const allowed = new Set(['auto', 'cpu', 'dml', 'cuda', 'wasm']);
    if (!allowed.has(options.embeddingDevice)) {
      cliError('  --embedding-device must be one of: auto, cpu, dml, cuda, wasm.\n');
      process.exitCode = 1;
      return;
    }
    process.env.GITNEXUS_EMBEDDING_DEVICE = options.embeddingDevice;
  }

  // --- Custom HTTP embedding endpoint flags (override GITNEXUS_EMBEDDING_* env vars) ---
  const anyHttpEmbedFlag =
    options.embeddingBaseUrl !== undefined ||
    options.embeddingModel !== undefined ||
    options.embeddingAuthToken !== undefined ||
    options.embeddingDims !== undefined;

  if (options.embeddingBaseUrl !== undefined) {
    const url = options.embeddingBaseUrl.trim();
    if (url.length === 0) {
      cliError('  --embedding-base-url must not be empty.\n');
      process.exitCode = 1;
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      cliError(`  --embedding-base-url is not a valid URL: "${url}".\n`);
      process.exitCode = 1;
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      cliError('  --embedding-base-url must use http:// or https://.\n');
      process.exitCode = 1;
      return;
    }
    // http-client strips trailing slashes; store as given (trimmed).
    process.env.GITNEXUS_EMBEDDING_URL = url;
  }

  if (options.embeddingModel !== undefined) {
    const model = options.embeddingModel.trim();
    if (model.length === 0) {
      cliError('  --embedding-model must not be empty.\n');
      process.exitCode = 1;
      return;
    }
    process.env.GITNEXUS_EMBEDDING_MODEL = model;
  }

  if (options.embeddingAuthToken !== undefined) {
    const token = options.embeddingAuthToken.trim();
    if (token.length === 0) {
      cliError('  --embedding-auth-token must not be empty.\n');
      process.exitCode = 1;
      return;
    }
    // Never log the token value.
    process.env.GITNEXUS_EMBEDDING_API_KEY = token;
  }

  // Validate + normalize dims through the same shared helper the preAction
  // hook uses, so the CLI path, this direct/programmatic-call path, schema.ts
  // (parseInt) and http-client (/^\d+$/) all agree on one canonical value.
  if (options.embeddingDims !== undefined) {
    const dims = normalizeEmbeddingDims(options.embeddingDims);
    if (dims === null) {
      cliError(`  ${EMBEDDING_DIMS_ERROR}\n`);
      process.exitCode = 1;
      return;
    }
    process.env.GITNEXUS_EMBEDDING_DIMS = dims;
  }

  let resources: AnalysisResourceBudget;
  let manualHeap = false;
  let limitMallocArenas = false;
  try {
    const supervisorBytes =
      process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES === undefined
        ? analysisSupervisorReservation()
        : Number(process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES);
    manualHeap = usesManualAnalysisHeap(options.memoryBudget);
    const supervisedHeapMb =
      process.env.GITNEXUS_ANALYSIS_SUPERVISED === '1' &&
      process.env.GITNEXUS_ANALYSIS_MAIN_HEAP_MB !== undefined
        ? Number(process.env.GITNEXUS_ANALYSIS_MAIN_HEAP_MB)
        : undefined;
    const manual = manualHeap && supervisedHeapMb === undefined ? manualHeapAdmission() : {};
    resources = resolveHostAnalysisResources({
      totalMb:
        options.resourceBudget === undefined
          ? undefined
          : parseIntegerOption(options.resourceBudget, '--resource-budget', { minimum: 1 }),
      mainHeapMb:
        options.memoryBudget !== undefined
          ? parseMemoryBudgetMb(options.memoryBudget)
          : (supervisedHeapMb ?? manual.mainHeapMb),
      mainHeapLimitMb: manual.mainHeapLimitMb,
      workers: workerPoolSize,
      includeEmbeddings: await analysisMayEmbed(repoPath, {
        embeddings: embeddingsEnabled,
        force: options.force,
        deferEmbeddings: options.deferEmbeddings,
        dropEmbeddings: options.dropEmbeddings,
        branch: cliOptions?.branch,
      }),
      includeVectorExport: await analysisMayExportLegacyVectors(repoPath, {
        dropEmbeddings: options.dropEmbeddings,
        branch: cliOptions?.branch,
      }),
      supervisorBytes,
    });
    // The two child phases retain the same frontend and heap reservation.
    // Re-measuring either in the child would add another supervisor or trigger
    // a nested heap respawn with a slightly different allocation.
    process.env.GITNEXUS_ANALYSIS_MAIN_HEAP_MB = String(resources.mainHeapMb);
    process.env.GITNEXUS_ANALYSIS_SUPERVISOR_BYTES = String(supervisorBytes);
    // This child runs the parser pool, then the graph writer. Two glibc arenas
    // keep its peak RSS under the guard, also when admission fits several
    // parser workers (see isConstrainedPdgBuild).
    limitMallocArenas = isConstrainedPdgBuild(options.pdg, resources);
    if (
      !manualHeap &&
      (await ensureHeap({
        memoryBudget: options.memoryBudget,
        admittedHeapMb: resources.mainHeapMb,
        limitMallocArenas,
      }))
    )
      return;
    forceHeapOOMForTestIfEnabled();
  } catch (error) {
    cliError(`  ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return;
  }

  // The npm compatibility warning probes subprocesses. Run it only after the
  // heap re-exec guard. A continuation's graph process already emitted it.
  if (process.env.GITNEXUS_ANALYSIS_CONTINUATION !== '1') warnIfNpm11NpxRisk();

  // Custom-endpoint UX, emitting at most ONE message that reflects THIS run's
  // intent (not ambient env). Order matters — the first matching branch wins:
  //   1. flags given but --embeddings absent: the endpoint won't be used, so
  //      say only that (no contradictory "Using…" line).
  //   2. embeddings enabled + a complete endpoint (flags or env): confirm it,
  //      masking the URL via safeUrl() since a base URL may carry credentials
  //      in userinfo (http://user:pass@host) or a query token (?api_key=…)
  //      that must not land in stdout/CI logs. The auth token is never printed.
  //   3. embeddings enabled but only one of URL/MODEL supplied via flags:
  //      http-client.isHttpMode() needs BOTH, so warn about the fallback.
  // Gating on embeddingsEnabled also stops the old behaviour of printing
  // "Using custom embedding endpoint" on every analyze run whenever the env
  // vars happened to be set.
  if (anyHttpEmbedFlag && !embeddingsEnabled) {
    console.log(
      '  Note: --embedding-* flags only apply when --embeddings is also passed; ' +
        'no embeddings will be generated this run.\n',
    );
  } else if (
    embeddingsEnabled &&
    process.env.GITNEXUS_EMBEDDING_URL &&
    process.env.GITNEXUS_EMBEDDING_MODEL
  ) {
    console.log(
      `  Using custom embedding endpoint: ${safeUrl(process.env.GITNEXUS_EMBEDDING_URL)} ` +
        `(model: ${process.env.GITNEXUS_EMBEDDING_MODEL})\n`,
    );
  } else if (
    embeddingsEnabled &&
    anyHttpEmbedFlag &&
    (process.env.GITNEXUS_EMBEDDING_URL || process.env.GITNEXUS_EMBEDDING_MODEL)
  ) {
    console.log(
      '  Note: custom HTTP embeddings require BOTH --embedding-base-url and --embedding-model ' +
        '(or the matching env vars). Falling back to local ONNX embeddings.\n',
    );
  }

  // Reject invalid flag combinations before the embedding runtime setup below,
  // which can download and install packages.
  if (
    options.repairFts &&
    (options.force || options.parseCache === false || options.dropEmbeddings)
  ) {
    cliError(
      '  Cannot combine `--repair-fts` with a full rebuild. ' +
        'Use `--repair-fts` alone for fast FTS-only repair.\n',
    );
    process.exitCode = 1;
    return;
  }

  // Local embeddings: refuse Intel Mac / unloadable prefix before any registry
  // download, then auto-heal a missing stack. Analyze uses a short install
  // timeout so a blackholed proxy cannot stall the index run.
  if (embeddingsEnabled && !isHttpMode()) {
    const assessment = assessLocalEmbeddingRuntime();
    if (assessment.status === 'blocked') {
      cliError(`  ${assessment.message.replace(/\n/g, '\n  ')}\n`, {
        recoveryHint: 'local-embedding-unsupported',
      });
      process.exitCode = 1;
      return;
    }
    // Resolved-but-unloadable (a populated prefix on a Node with no
    // module.registerHooks), or nothing installed on such a Node: fail fast with
    // capability guidance instead of dying mid-pipeline over an unusable prefix
    // or downloading a runtime the loader can't reach. A package-sourced stack
    // never needs the hook, so it is excluded. --embeddings was explicitly
    // requested and this failure is deterministic, so fail fast rather than
    // silently degrading to BM25 (distinct from a transient install timeout).
    if (assessment.status === 'prefix-unloadable') {
      cliError(`  ${assessment.message.replace(/\n/g, '\n  ')}\n`, {
        recoveryHint: 'local-embedding-stack-missing',
      });
      process.exitCode = 1;
      return;
    }
    if (assessment.status === 'needs-install') {
      console.log(
        `  Local embedding runtime is not installed.\n` +
          `  Downloading it now from your npm registry into ${getEmbeddingRuntimeDir()} …\n` +
          `  (one-time; rerun manually anytime with \`gitnexus embeddings install\`)\n`,
      );
      try {
        await installEmbeddingRuntime(
          {},
          getEmbeddingInstallTimeoutMs(ANALYZE_EMBEDDING_INSTALL_TIMEOUT_MS),
        );
        console.log('  Embedding runtime installed.\n');
      } catch (err) {
        cliError(
          `  Could not install the embedding runtime: ${err instanceof Error ? err.message : String(err)}\n\n` +
            `  ${localEmbeddingStackMissingMessage().replace(/\n/g, '\n  ')}\n`,
          { recoveryHint: 'local-embedding-stack-missing' },
        );
        process.exitCode = 1;
        return;
      }
    }
  }

  // `--index-only` is the stronger contract — it suppresses every form of file
  // injection, including community skill writes that `--skills` would normally
  // produce. Surface the override explicitly so users don't wonder why a
  // pipeline re-index ran but no skill files appeared. The pipeline still
  // re-runs (`skills` is passed to runFullAnalysis below); the warning
  // is purely about the dropped post-index write step.
  if (options.indexOnly && options.skills) {
    console.log(
      '  Note: --index-only overrides --skills; community skill files will not be written.\n',
    );
  }

  // If the target repo contains files an optional grammar would parse but
  // that grammar's native binding is absent (or disabled via
  // GITNEXUS_SKIP_OPTIONAL_GRAMMARS), warn before analysis so users learn why
  // those files end up unparsed instead of silently getting a degraded index.
  // The extension set is derived from OPTIONAL_GRAMMARS so it can't drift.
  try {
    const optionalGlobs = getOptionalGrammarExtensions().map((e) => `**/*${e}`);
    const matches = await glob(optionalGlobs, {
      cwd: await resolveGlobRoot(repoPath),
      ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**'],
      dot: false,
      nodir: true,
      absolute: false,
    });
    if (matches.length > 0) {
      const present = new Set<string>();
      for (const m of matches) {
        const ext = path.extname(m).toLowerCase();
        if (ext) present.add(ext);
      }
      warnMissingOptionalGrammars({ context: 'analyze', relevantExtensions: present });
    }
  } catch {
    // Best-effort warning \u2014 never block analyze on the precheck.
  }

  // KuzuDB migration cleanup is handled by runFullAnalysis internally.
  // Note: --skills is handled after runFullAnalysis using the returned pipelineResult.

  if (process.env.GITNEXUS_NO_GITIGNORE) {
    console.log(
      '  GITNEXUS_NO_GITIGNORE is set — skipping .gitignore (still reading .gitnexusignore)\n',
    );
  }

  const maxFileSizeBanner = getMaxFileSizeBannerMessage();
  if (maxFileSizeBanner) {
    console.log(`${maxFileSizeBanner}\n`);
  }
  const processDetectionBanner = formatProcessDetectionBudgetBanner(processDetectionBudget);
  if (processDetectionBanner) {
    console.log(`${processDetectionBanner}\n`);
  }

  // ── CLI progress bar setup ─────────────────────────────────────────
  const barOptions: cliProgress.Options & { terminal?: CliProgressTerminal } = {
    format: '  {bar} {percentage}% | {phase}',
    barCompleteChar: '\u2588',
    barIncompleteChar: '\u2591',
    hideCursor: true,
    barGlue: '',
    autopadding: true,
    clearOnComplete: false,
    stopOnComplete: false,
  };
  const bridgesParentTty =
    process.env[RESPAWN_PROGRESS_ENV] === '1' && process.stderr.isTTY !== true;
  const redrawsInPlace = bridgesParentTty || process.stderr.isTTY === true;
  if (bridgesParentTty) {
    // Heap respawn pipes stderr so the parent can classify native/OOM crashes.
    // The parent was a real TTY when it opted into this env var, so forward
    // ANSI cursor controls through the pipe instead of cli-progress' non-TTY
    // newline mode. That keeps one-line redraw UX while retaining stderr tail
    // capture for diagnostics.
    barOptions.terminal = createAnsiPipeTerminal(process.stderr);
  }
  if (!redrawsInPlace) {
    // When neither stdout nor stderr is a terminal (Docker without -t, CI, both
    // streams redirected), cli-progress prints nothing, so a long run looks
    // hung. Print a plain line on a schedule instead; the phase's elapsed time
    // shows it is alive. Without a line to clear, clearOnComplete only keeps
    // stop() from ending the log on a blank line.
    barOptions.format = '  {percentage}% | {phase}';
    barOptions.noTTYOutput = true;
    barOptions.notTTYSchedule = PLAIN_PROGRESS_INTERVAL_MS;
    barOptions.clearOnComplete = true;
  }
  const bar = new cliProgress.SingleBar(barOptions, cliProgress.Presets.shades_grey);

  bar.start(100, 0, { phase: 'Initializing...' });

  // Signals and IPC only request cancellation. The analysis promise owns its
  // native calls and cleanup; even a repeated interrupt must not exit mid-call.
  const cancellation = new AbortController();
  let cancellationExitCode = 130;
  const requestCancellation = (code: number) => {
    if (cancellation.signal.aborted) return;
    cancellationExitCode = code;
    cancellation.abort(new Error('Analysis cancelled'));
    console.log('\n  Interrupted — waiting for native work to finish...');
  };
  const sigintHandler = () => requestCancellation(130);
  const sigtermHandler = () => requestCancellation(143);
  const cancelMessage = (message: unknown) => {
    if ((message as { type?: string })?.type === 'cancel') requestCancellation(130);
  };
  const disconnected = () => requestCancellation(1);
  process.on('SIGINT', sigintHandler);
  process.on('SIGTERM', sigtermHandler);
  process.on('message', cancelMessage);
  process.on('disconnect', disconnected);
  if (process.env.GITNEXUS_ANALYSIS_SUPERVISED === '1') {
    if (!process.connected || !process.send) disconnected();
    else {
      try {
        process.send({ type: 'analysis-ready' }, (error) => {
          if (error) disconnected();
        });
      } catch {
        disconnected();
      }
    }
  }

  // Route console output through bar.log() to prevent progress bar corruption.
  // This is a deliberate UI pattern (not a logging concern): analyze runs a
  // long-lived progress bar on stderr; any concurrent console.* write would
  // overwrite the bar mid-render. We capture originals, swap to barLog for
  // the lifetime of the run, and restore on completion/error/SIGINT.
  const origLog = console.log.bind(console);
  // eslint-disable-next-line no-console -- intentional console-routing for progress bar UX
  const origWarn = console.warn.bind(console);
  // eslint-disable-next-line no-console -- intentional console-routing for progress bar UX
  const origError = console.error.bind(console);
  let barCurrentValue = 0;
  const barLog = (...args: unknown[]) => {
    // Clearing the bar's line only means something where the bar is redrawn.
    if (redrawsInPlace) process.stdout.write('\x1b[2K\r');
    origLog(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
    bar.update(barCurrentValue);
  };
  console.log = barLog;
  // eslint-disable-next-line no-console -- intentional console-routing for progress bar UX
  console.warn = barLog;
  // eslint-disable-next-line no-console -- intentional console-routing for progress bar UX
  console.error = barLog;
  process.env.GITNEXUS_ANALYZE_PROGRESS_ACTIVE = '1';

  // Track elapsed time per phase
  let lastPhaseLabel = 'Initializing...';
  let phaseStart = Date.now();

  const updateBar = (value: number, rawLabel: string) => {
    const phaseLabel = toProgressLabel(rawLabel);
    barCurrentValue = value;
    if (phaseLabel !== lastPhaseLabel) {
      lastPhaseLabel = phaseLabel;
      phaseStart = Date.now();
    }
    const elapsed = Math.round((Date.now() - phaseStart) / 1000);
    const display = elapsed >= 3 ? `${phaseLabel} (${formatElapsed(elapsed)})` : phaseLabel;
    bar.update(value, { phase: display });
  };

  const elapsedTimer = setInterval(() => {
    const elapsed = Math.round((Date.now() - phaseStart) / 1000);
    if (elapsed >= 3) {
      bar.update({ phase: `${lastPhaseLabel} (${formatElapsed(elapsed)})` });
    }
  }, 1000);

  // ── Run shared analysis orchestrator ───────────────────────────────
  try {
    // The heap supervisor never runs the pipeline. Load it only in the
    // admitted working process, after validation and the re-exec guard.
    const analysis = await import('../core/run-analyze.js');
    const continuation =
      process.env.GITNEXUS_ANALYSIS_CONTINUATION === '1'
        ? await receiveCliAnalysisContinuation(cancellation.signal)
        : undefined;
    cancellation.signal.throwIfAborted();
    const t0 = continuation?.prepared.startedAt ?? Date.now();
    const skipAll = options.indexOnly;
    const skipAgentsMd = skipAll || options.skipAgentsMd;
    const skipSkills = skipAll || options.skipSkills;
    const runOptions = {
      graphPublication,
      resources,
      // The user's own --force only. --skills (skill generation needs a fresh
      // pipelineResult) and --no-parse-cache (bypassing parser output means
      // anything only when the pipeline runs) each force the rebuild inside
      // runFullAnalysis under their own named reason (#3137).
      force: options.force,
      skills: options.skills,
      useParseCache: options.parseCache !== false,
      repairFts: options.repairFts,
      skipFts: options.skipFts,
      embeddings: embeddingsEnabled,
      embeddingsNodeLimit,
      primaryWorktreeBranch: options.indexOnly ? resolvedDefaultBranch : undefined,
      sourceWorktree: cliOptions?.sourceWorktree,
      deferEmbeddings: options.deferEmbeddings,
      dropEmbeddings: options.dropEmbeddings,
      verbose: options.verbose,
      skipGit: options.skipGit,
      skipAgentsMd,
      instructionFile: options.instructionFile,
      refreshCounts: true,
      skipSkills,
      // CFG/PDG substrate opt-in (#2081 M1) — threaded to both sinks downstream.
      pdg: options.pdg === true,
      // Resolved default branch (CLI > .gitnexusrc > auto-detect > "main")
      // threaded into the generated regression-compare example (#243).
      defaultBranch: resolvedDefaultBranch,
      // Index-branch selector (#2106). Read straight from the CLI flag (not
      // the .gitnexusrc-merged options) so the cosmetic defaultBranch config
      // can never change index placement. Undefined → auto-detect in pipeline.
      branch: cliOptions?.branch,
      // commander.js `.option('--no-stats', …)` registers the flag as
      // `options.stats` (boolean, default true; `false` when the user
      // passed --no-stats). Reading `options.noStats` here returns
      // undefined every time, so the flag was a no-op on the markdown
      // rewrite path before this fix. See #1477.
      noStats: options.stats === false,
      registryName: options.name,
      // Registry-collision bypass — its own CLI flag, intentionally NOT
      // overloading --force. A user who hits the collision guard should
      // be able to accept the duplicate name without also paying the
      // cost of a full pipeline re-index. See #829 review round 2.
      allowDuplicateName: options.allowDuplicateName,
      shareWith: options.shareWith,
      noShare: options.share === false,
      // Worker pool size threaded from --workers, replacing the previous
      // GITNEXUS_WORKER_POOL_SIZE env mutation. `undefined` defers to the
      // env / auto-formula fallback inside the pipeline.
      workerPoolSize,
      maxProcesses: processDetectionFromFlags.maxProcesses,
      maxProcessBranching: processDetectionFromFlags.maxProcessBranching,
      maxProcessTraceDepth: processDetectionFromFlags.maxProcessTraceDepth,
      maxEntryPointCandidates: processDetectionFromFlags.maxEntryPointCandidates,
      // Extra fetch-wrapper names from `.gitnexusrc` (#1589/#1852 residual);
      // forwarded to the routes phase consumer scan.
      fetchWrappers: options.fetchWrappers,
      routeHookConfig: {
        routeFrameworkAliases: options.routeFrameworkAliases,
        routeHandlerWrappers: options.routeHandlerWrappers,
      },
      springActuatorPath: options.springActuator,
      asyncApiSpecPath: options.asyncapiSpec,
      // The CLI always process.exit()s after this returns (success path at the
      // end of analyzeCommandImpl, error/interrupt paths via process.exit too),
      // so the finalize close skips the native conn/db close — it can double-free
      // in LadybugDB's ClientContext destructor after --pdg writes (#2264). The
      // CHECKPOINT keeps the index durable; process exit reclaims the handles.
      skipNativeCloseOnExit: true,
    };
    const runCallbacks = {
      signal: cancellation.signal,
      onGraphWork: () => {
        if (process.env.GITNEXUS_ANALYSIS_SUPERVISED !== '1' || !process.connected)
          throw new AnalysisSupervisorRequired();
      },
      onProgress: (_phase, percent, message) => {
        updateBar(percent, message);
      },
      onLog: barLog,
    };
    const bootstrapArgs: [] | [AnalyzerRunnerIdentity] = runnerIdentityAtBootstrap
      ? [runnerIdentityAtBootstrap]
      : [];
    // #2639 review round 2: snapshot which of AGENTS.md/CLAUDE.md are safe to
    // auto-commit BEFORE runFullAnalysis (and the --skills regeneration
    // further down) writes to them, so selfCommitContextFiles can tell a
    // pre-existing unstaged user edit apart from this run's stats refresh
    // and refuse to sweep the former into the latter's commit.
    const contextFiles = selectedInstructionFiles(options.instructionFile);
    const selfCommitSafety = continuation?.prepared.selfCommitSafety
      ? new Map([
          ['AGENTS.md', continuation.prepared.selfCommitSafety.agentsMd],
          ['CLAUDE.md', continuation.prepared.selfCommitSafety.claudeMd],
        ])
      : !continuation && options.selfCommit === true
        ? snapshotSelfCommitSafety(repoPath, contextFiles)
        : undefined;
    const result = continuation
      ? {
          ...continuation.prepared.result,
          stats:
            (
              await analysis.continuePreparedAnalysis(
                continuation.prepared.handoff,
                continuation.writerPid,
                runOptions,
                runCallbacks,
                cancellation.signal,
              )
            ).stats ?? {},
          rebuildReasons: [],
          pipelineResult: undefined,
          preparedGraph: undefined,
          alreadyUpToDate: false,
          ftsRepairedOnly: false,
          graphWriteCollapsed: undefined,
        }
      : await analysis.runFullAnalysis(repoPath, runOptions, runCallbacks, ...bootstrapArgs);
    cancellation.signal.throwIfAborted();

    let preparedMessage: CliPreparedAnalysisMessage | undefined;
    if (result.preparedGraph) {
      const { projectCliPreparedAnalysis, requireCliAnalysisSupervisor } =
        await import('./analyze-phase-ipc.js');
      requireCliAnalysisSupervisor();
      // Validate identity before skill/context writes use the registered name.
      preparedMessage = projectCliPreparedAnalysis(result, repoPath, t0, selfCommitSafety);
    }

    if (result.alreadyUpToDate) {
      // Even the fast path must prove the repo is discoverable. A prior
      // run can write meta.json and then fail before registerRepo(); in
      // that half-finalized state, runFullAnalysis returns alreadyUpToDate
      // on the next invocation unless we check the registry here too.
      await assertAnalysisFinalized(repoPath, result.storagePath);
      // The fast path skips context regeneration, but a changed `.gitnexusrc`
      // defaultBranch / `--default-branch` must still take effect, and so must
      // `--no-stats` on an index that is already up to date (#3618). Surgically
      // refresh the `base_ref` and counts lines in AGENTS.md/CLAUDE.md in place,
      // preserving the rest of the block (incl. --skills community rows). No-op
      // when the values already match, so a routine up-to-date run is silent
      // (#1996 tri-review P2).
      // Only refresh the repo-root AGENTS.md/CLAUDE.md for the flat WORKSPACE
      // index (#2106 R2, #2354). A pinned --branch sub-index's up-to-date
      // analyze must not churn the committed AGENTS.md — this mirrors the
      // in-pipeline `if (!placement.branch)` gate around generateAIContextFiles.
      let baseRefRefreshed: string[] = [];
      let statsRefreshed: string[] = [];
      if (!skipAgentsMd && result.isPrimaryBranch !== false) {
        try {
          const { refreshBaseRefLine, refreshStatsLine } =
            await import('../instructions/ai-context.js');
          baseRefRefreshed = (
            await refreshBaseRefLine(repoPath, resolvedDefaultBranch, {
              skipAgentsMd,
              instructionFile: options.instructionFile,
            })
          ).files;
          statsRefreshed = (
            await refreshStatsLine(repoPath, result.stats, {
              noStats: options.stats === false,
              skipAgentsMd,
              instructionFile: options.instructionFile,
              refreshCounts: true,
            })
          ).files;
        } catch {
          /* best-effort — never fail the fast path over a context refresh */
        }
      }
      clearInterval(elapsedTimer);
      process.removeListener('SIGINT', sigintHandler);
      console.log = origLog;
      // eslint-disable-next-line no-console -- restoring after intentional progress-bar routing
      console.warn = origWarn;
      // eslint-disable-next-line no-console -- restoring after intentional progress-bar routing
      console.error = origError;
      bar.stop();
      console.log('  Already up to date\n');
      if (result.ftsSkipped) {
        console.log(`  ${formatAnalyzeFtsSkipSummary(result.ftsSkipReason)}\n`);
      }
      if (runOptions.registryName) {
        console.log(`  Registry name: ${result.repoName}\n`);
      }
      if (baseRefRefreshed.length > 0) {
        console.log(
          `  Updated regression-review target to "${resolvedDefaultBranch}" in ${baseRefRefreshed.join(', ')}\n`,
        );
      }
      if (statsRefreshed.length > 0) {
        console.log(
          `  ${options.stats === false ? 'Omitted' : 'Updated'} volatile counts in ${statsRefreshed.join(', ')}\n`,
        );
      }
      // #2639: opt-in self-commit of any AGENTS.md/CLAUDE.md churn from this
      // fast path (e.g. a base_ref refresh above). Best-effort — never throws.
      if (options.selfCommit === true && selfCommitSafety) {
        selfCommitContextFiles(repoPath, contextFiles, selfCommitSafety);
      }
      // Safe to return without process.exit(0) — the early-return path in
      // runFullAnalysis never opens LadybugDB, so no native handles prevent exit.
      return;
    }

    if (result.ftsRepairedOnly) {
      clearInterval(elapsedTimer);
      process.removeListener('SIGINT', sigintHandler);
      console.log = origLog;
      // eslint-disable-next-line no-console -- restoring after intentional progress-bar routing
      console.warn = origWarn;
      // eslint-disable-next-line no-console -- restoring after intentional progress-bar routing
      console.error = origError;
      bar.stop();
      console.log('  FTS indexes repaired successfully\n');
      return;
    }

    // Post-finalize invariant (#1169): runFullAnalysis nominally writes
    // meta.json and registers the repo, but on Windows it has been
    // observed to return successfully with neither artifact present
    // (banner-only output, exit 0). Verify both before declaring
    // success so the silent-finalize state surfaces with a non-zero
    // exit code and an actionable error instead of being mistaken for
    // a healthy index.
    if (!preparedMessage) await assertAnalysisFinalized(repoPath, result.storagePath);

    // Skill generation (CLI-only, uses pipeline result from analysis).
    // Gated so `--index-only --skills` skips community skill writes too
    // (`shouldGenerateCommunitySkillFiles` — see unit test).
    if (shouldGenerateCommunitySkillFiles(options, result.pipelineResult)) {
      updateBar(99, 'Generating skill files...');
      try {
        const { generateSkillFiles } = await import('./skill-gen.js');
        const { generateAIContextFiles } = await import('../instructions/ai-context.js');
        const skillResult = await generateSkillFiles(
          repoPath,
          result.repoName,
          result.pipelineResult,
        );
        if (skillResult.skills.length > 0) {
          barLog(`  Generated ${skillResult.skills.length} skill files`);
        }
        // An empty inventory clears links to previously generated community skills.
        await generateAIContextFiles(
          repoPath,
          result.storagePath,
          result.repoName,
          result.stats,
          skillResult.skills,
          {
            skipAgentsMd,
            instructionFile: options.instructionFile,
            refreshCounts: true,
            skipSkills,
            // Same resolved branch as the main run (#243) so the --skills
            // re-generation of AGENTS.md/CLAUDE.md does not revert base_ref
            // to "main".
            defaultBranch: resolvedDefaultBranch,
            // Mirror runFullAnalysis `noStats` bridge (#1477) — same expression;
            // exercised on the `--skills` path by analyze-no-stats-bridge.test.ts.
            noStats: options.stats === false,
            hasPdg: options.pdg === true,
            hasSpringActuator: options.springActuator !== undefined,
          },
        );
      } catch {
        /* best-effort */
      }
    }

    if (preparedMessage) {
      // Skill generation above needs the live graph and stays in this child.
      // Publication, embeddings, the success banner and self-commit belong to
      // the supervisor only after this process has actually exited.
      const { sendCliPreparedAnalysis } = await import('./analyze-phase-ipc.js');
      await sendCliPreparedAnalysis(preparedMessage);
      clearInterval(elapsedTimer);
      process.removeListener('SIGINT', sigintHandler);
      console.log = origLog;
      // eslint-disable-next-line no-console -- restoring progress-bar routing
      console.warn = origWarn;
      // eslint-disable-next-line no-console -- restoring progress-bar routing
      console.error = origError;
      bar.stop();
      process.exitCode = 0;
      return;
    }

    // #2639: opt-in self-commit of any AGENTS.md/CLAUDE.md churn written by
    // this run (the primary generateAIContextFiles call inside
    // runFullAnalysis, and/or the --skills regeneration above). Best-effort
    // — never throws, so a missing git identity etc. can't fail `analyze`.
    if (options.selfCommit === true && selfCommitSafety) {
      selfCommitContextFiles(repoPath, contextFiles, selfCommitSafety);
    }

    const totalTime = ((Date.now() - t0) / 1000).toFixed(1);

    clearInterval(elapsedTimer);
    process.removeListener('SIGINT', sigintHandler);

    console.log = origLog;
    // eslint-disable-next-line no-console -- restoring after intentional progress-bar routing
    console.warn = origWarn;
    // eslint-disable-next-line no-console -- restoring after intentional progress-bar routing
    console.error = origError;

    bar.update(100, { phase: 'Done' });
    bar.stop();

    // ── Summary ────────────────────────────────────────────────────
    const s = result.stats;
    // A collapsed graph write is NOT a successful index. The other incomplete
    // reasons (`incremental-in-progress`, `embedding-checkpoint-pending`)
    // describe a run that did what it said and left work for next time; this
    // one means most of your edges are gone, so every query answers a confident
    // empty and the exit code is the only thing automation reads. Printing
    // "indexed successfully" and exiting 0 here would be the same class of
    // false certainty the check itself was written to remove.
    if (result.graphWriteCollapsed) {
      const { expected, persisted } = result.graphWriteCollapsed;
      console.log(`\n  Repository indexed INCOMPLETELY (${totalTime}s)\n`);
      console.log(
        `  Graph write collapsed: the pipeline produced ${expected.toLocaleString()} relationships\n` +
          `  but only ${persisted.toLocaleString()} are readable from the index. Queries will answer\n` +
          `  with missing edges rather than an error.\n\n` +
          `  The index is recorded INCOMPLETE (graph-write-collapsed). Re-run\n` +
          `  \`gitnexus analyze --force\`; if it recurs, check disk space and run \`gitnexus doctor\`.`,
      );
      console.log(`  ${repoPath}`);
      process.exitCode = 1;
      return;
    }
    console.log(`\n  Repository indexed successfully (${totalTime}s)\n`);
    console.log(
      `  ${(s.nodes ?? 0).toLocaleString()} nodes | ${(s.edges ?? 0).toLocaleString()} edges | ${s.communities ?? 0} clusters | ${s.processes ?? 0} flows`,
    );
    console.log(`  ${repoPath}`);

    // Persistent (non-scrolling) warning when FTS indexing was skipped — the
    // progress-bar log() that fired mid-run has already scrolled away, so the
    // degraded-search state must also appear in the final summary (#1161).
    if (result.ftsSkipped) {
      // Total switch (#2658 L2 + native-abort/tuple-missing): a new skip
      // reason must not inherit the network-install remedy.
      console.log(`\n  ${formatAnalyzeFtsSkipSummary(result.ftsSkipReason)}`);
    }

    try {
      await fs.access(getGlobalRegistryPath());
    } catch {
      console.log('\n  Tip: Run `gitnexus setup` to configure MCP for your editor.');
    }

    console.log('');
  } catch (err: unknown) {
    clearInterval(elapsedTimer);
    process.removeListener('SIGINT', sigintHandler);
    console.log = origLog;
    // eslint-disable-next-line no-console -- restoring after intentional progress-bar routing
    console.warn = origWarn;
    // eslint-disable-next-line no-console -- restoring after intentional progress-bar routing
    console.error = origError;
    bar.stop();

    if (cancellation.signal.aborted) {
      process.exitCode = cancellationExitCode;
      return;
    }

    if (err instanceof AnalysisSupervisorRequired) {
      const sizing = resolveBudgetHeap({
        budgetMb: resources.mainHeapMb,
        execArgv: process.execArgv,
        nodeOptions: process.env.NODE_OPTIONS ?? '',
        autoCapMb: RESPAWN_HEAP_MB,
        autopilotDisabled: false,
        inheritedSource: 'budget',
      }).sizing;
      await respawnWithHeap(
        manualHeap ? undefined : `--max-old-space-size=${sizing.oldSpaceMb}`,
        manualHeap ? undefined : `--max-semi-space-size=${sizing.semiSpaceMb}`,
        manualHeap ? (process.env[HEAP_LIMIT_SOURCE_ENV] as HeapLimitSource | undefined) : 'auto',
        'Analysis exceeded its resource budget.',
        process.env.NODE_OPTIONS ?? '',
        { limitMallocArenas },
      );
      return;
    }

    const msg = err instanceof Error ? err.message : String(err);

    // Registry name-collision from --name (#829) — surface as an
    // actionable error rather than a generic stack-trace.
    if (err instanceof RegistryNameCollisionError) {
      cliError(
        `\n  Registry name collision:\n` +
          `    "${err.registryName}" is already used by "${err.existingPath}".\n\n` +
          `  Options:\n` +
          `    • Pick a different alias:  gitnexus analyze --name <alias>\n` +
          `    • Allow the duplicate:     gitnexus analyze --allow-duplicate-name  (leaves "-r ${err.registryName}" ambiguous)\n`,
        { registryName: err.registryName, existingPath: err.existingPath },
      );
      process.exitCode = 1;
      return;
    }

    // Another analyze held the index lock past the configured wait ceiling
    // (#2658, GITNEXUS_INDEX_LOCK_TIMEOUT_MS). The on-disk index is being
    // refreshed by the holder — this is a clean, expected condition, not a
    // crash, so render the message without a stack trace.
    if (err instanceof IndexLockTimeoutError) {
      if (isIndexLockGuardTimeout(err)) {
        cliError(err.message, {
          recoveryHint: 'index-lock-guard-recovery',
          guardPath: err.guardPath,
        });
        process.exitCode = 1;
        return;
      }
      cliError(
        `  Another gitnexus analyze (pid ${err.holder.pid} on ${err.holder.hostname}) is ` +
          `already refreshing this index and did not finish within the wait window.\n` +
          `  The on-disk index is being updated by that run. Retry later, or raise\n` +
          `  GITNEXUS_INDEX_LOCK_TIMEOUT_MS to wait longer.\n`,
        { recoveryHint: 'index-lock-timeout', holderPid: err.holder.pid },
      );
      process.exitCode = 1;
      return;
    }

    // Finalize invariant failure (#1169) — keep the rich actionable
    // message intact and write through realStderrWrite so it can't be
    // erased by a leftover bar refresh on slow terminals.
    if (err instanceof AnalysisNotFinalizedError) {
      writeFatalToStderr('Analysis did not finalize', err);
      // For a missing registry entry the message names the way out: a re-run
      // fails the same way, and there is no aborted write to look for. Keep
      // only the step for reporting it if that way out fails too.
      realStderrWrite(
        err.missing === 'registry-entry'
          ? `\n  If that does not clear it, run with\n` +
              `  NODE_OPTIONS="--max-old-space-size=8192 --trace-exit" and attach the trace\n` +
              `  to the GitNexus issue tracker.\n\n`
          : `\n  Diagnostic checklist:\n` +
              `    1. Re-run "gitnexus analyze" - transient native errors often clear on retry.\n` +
              `    2. Inspect ${err.storagePath} - a leftover lbug.wal indicates an aborted write.\n` +
              `    3. If the failure persists, run with NODE_OPTIONS="--max-old-space-size=8192 --trace-exit"\n` +
              `       and attach the trace to the GitNexus issue tracker.\n\n`,
      );
      process.exitCode = 1;
      return;
    }

    // An extracted edge whose FROM→TO label pair is missing from GitNexus's own
    // relation DDL (#2789). `checkDeclaredPair` fails the run, with every such
    // pair (#2797), rather than let the bulk COPY fail late and silently drop the
    // edge, so the user sees a failure inside GitNexus internals with nothing to
    // act on. Name the pair, the relationship and the file that produced it, and
    // say plainly that a re-run cannot help — this is deterministic for the same
    // input.
    // Checked by TYPE (repo norm, #2385) BEFORE the message-text heuristics
    // below, and through the `cause` chain because the ingestion phase runner
    // rewraps every phase failure as `Phase 'X' failed: …`.
    const undeclaredPair = findUndeclaredRelationPairError(err);
    if (undeclaredPair !== undefined) {
      // Render the error's OWN message indented — same idiom as the
      // `LbugWipeError` and page-size branches below. `UndeclaredRelationPairError`
      // builds a fully self-contained message (pair, relationship type, both node
      // ids, source file, issue URL, `.gitnexusignore` workaround) precisely
      // because `gitnexus serve` forwards only `err.message` over worker IPC.
      // Re-rendering those fields here would be a second copy of one string, free
      // to drift from the first — and the actionable half would reach CLI users
      // only. `undeclaredPair.message`, not the outer `msg`: the real error may be
      // several `cause` levels below the phase wrapper `msg` came from.
      cliError(`  ${undeclaredPair.message.replace(/\n/g, '\n  ')}\n`, {
        recoveryHint: 'undeclared-relation-pair',
        labelPair: undeclaredPair.pairKey,
        labelPairs: undeclaredPair.pairs.map((pair) => pair.pairKey),
        relationType: undeclaredPair.relationType,
        sourceFile: undeclaredPair.sourceFile,
      });
      process.exitCode = 1;
      return;
    }

    // WAL corruption — the index file is unreadable. Give a clear recovery
    // path without a confusing stack trace (the native error message alone
    // is enough signal).
    if (isWalCorruptionError(err) || msg.includes('LadybugDB WAL corruption')) {
      cliError(
        `  The GitNexus index has a corrupted WAL file.\n` +
          `  This usually happens when a previous analysis was interrupted mid-write.\n` +
          `  ${WAL_RECOVERY_SUGGESTION}\n`,
        { recoveryHint: 'wal-corruption' },
      );
      process.exitCode = 1;
      return;
    }

    if (isLbugCheckpointIoError(err)) {
      // #2599: when the checkpoint IO error also looks busy/locked, another
      // handle holds the store open — name that actionable cause alongside the
      // threshold hint (the original error is preserved so the hint still fires).
      const heldOpen = isLbugCheckpointBusyError(err)
        ? `  Another process may hold the store open (a running \`gitnexus mcp\` server, or a\n` +
          `  stale reader) — close other GitNexus processes on this repo, then retry.\n`
        : '';
      cliError(
        `  LadybugDB failed while rotating/removing WAL checkpoint files.\n` +
          // Keep the failing path and native reason alongside the recovery hint.
          `  ${msg.replace(/\n/g, '\n  ')}\n` +
          heldOpen +
          `  This can happen when auto-checkpoint runs at the default threshold (~16MB).\n` +
          `  Retry with a larger checkpoint threshold to reduce checkpoint frequency:\n` +
          `    gitnexus analyze --wal-checkpoint-threshold ${RECOMMENDED_WAL_CHECKPOINT_THRESHOLD}\n` +
          `    (or set GITNEXUS_WAL_CHECKPOINT_THRESHOLD=${RECOMMENDED_WAL_CHECKPOINT_THRESHOLD})\n` +
          `    (Try 33554432 = 32 MiB on small-disk / CI runners.)\n`,
        { recoveryHint: 'wal-checkpoint-threshold' },
      );
      process.exitCode = 1;
      return;
    }

    // DB-family wipe failure (#2409, tri-review 4669518496 P2-4): the rebuild
    // could not verify the LadybugDB file family was removed — usually another
    // process (MCP server, serve worker, antivirus) holding the index open.
    // Keyed on the error *type* (repo norm from #2385), never message text.
    // The message itself is fully self-contained (survivor paths + stop-MCP /
    // AV-exclusion / re-run guidance) because the serve worker forwards only
    // `err.message` over IPC — this branch just renders it without the
    // raw-stack fallback below.
    if (err instanceof LbugWipeError) {
      cliError(`  ${msg.replace(/\n/g, '\n  ')}\n`, {
        recoveryHint: 'lbug-wipe-failed',
      });
      process.exitCode = 1;
      return;
    }

    // Buffer-manager frame-release failure on non-4K-page kernels (#1231).
    // LadybugDB <= 0.17.x assumed 4 KiB OS pages when releasing evicted
    // frames; Raspberry Pi 5 (16 KiB kernel pages) and other arm64 systems
    // crash mid-COPY with a raw native message. 0.18.0 detects the page size
    // at runtime, so the actionable fix depends on which side of that
    // boundary the installed @ladybugdb/core is.
    if (isLbugPageSizeFrameError(err)) {
      const pageSize = getOsPageSize();
      const ladybug = getRuntimeFingerprint().ladybugdb;
      const pageLine =
        pageSize !== undefined && pageSize !== 4096
          ? `  Detected OS page size: ${pageSize} bytes (non-4K — e.g. Raspberry Pi 5 16K kernel, Asahi Linux).\n`
          : '';
      // The upgrade variant must not assert version facts about an unknown
      // version — mirror the doctor-side wording rule (#2424 review R2).
      const upgradeIntro =
        ladybug === undefined
          ? `  The installed @ladybugdb/core version is unknown — it may predate the\n` +
            `  runtime OS-page-size detection added in 0.18.0.\n`
          : `  The installed @ladybugdb/core (${ladybug}) assumes 4 KiB pages in its buffer\n` +
            `  manager.\n`;
      const guidance = isPageSizeAwareLadybug(ladybug)
        ? `  The installed @ladybugdb/core (${ladybug}) already detects the OS page size at runtime,\n` +
          `  so this configuration was expected to work. Please report it:\n` +
          `    https://github.com/abhigyanpatwari/GitNexus/issues/1231\n` +
          `  and include: gitnexus --version, node --version, getconf PAGE_SIZE, uname -a,\n` +
          `  and the full error message above.\n`
        : upgradeIntro +
          `  Upgrade GitNexus to a release that bundles @ladybugdb/core >= 0.18.0\n` +
          `  (gitnexus >= 1.6.9), which detects the OS page size at runtime:\n` +
          `    npm install -g gitnexus@latest\n` +
          `  Last-resort workaround on Raspberry Pi 5: boot the 4 KiB-page kernel\n` +
          `  (config.txt: kernel=kernel8.img), at the cost of Pi 5 optimizations.\n`;
      // Embed the raw native text (indented, no stack) so "the full error
      // message above" is fulfillable — same idiom as the LbugWipeError
      // branch. The errno suffix and the 0.18.0 guard's frame/granule numbers
      // are the discriminating triage content (#2424 review P2).
      cliError(
        `  LadybugDB's buffer manager failed to release frame memory.\n` +
          `    ${msg.replace(/\n/g, '\n    ')}\n` +
          pageLine +
          guidance,
        { recoveryHint: 'lbug-page-size', pageSize, ladybugVersion: ladybug },
      );
      process.exitCode = 1;
      return;
    }

    // Local embedding runtime unsupported on this platform (macOS Intel ships no
    // darwin/x64 ONNX native binding, #1515). The guard threw before importing
    // transformers.js, so this is a clean, actionable GitNexus message. Checked
    // before the network-heuristic isHfDownloadFailure branch below (and before
    // the generic module-not-found "installation may be corrupt" hint) so the
    // explicit platform message always takes priority.
    if (isLocalEmbeddingRuntimeBlockerMessage(msg)) {
      cliError(`  ${msg.replace(/\n/g, '\n  ')}\n`, {
        recoveryHint: 'local-embedding-unsupported',
      });
      process.exitCode = 1;
      return;
    }

    // The optional embedding stack (@huggingface/transformers → onnxruntime-node)
    // was pruned at install time — usually a proxy-blocked NuGet download during
    // onnxruntime-node's postinstall (#2370). Checked before the generic
    // module-not-found "installation may be corrupt" hint below, which would
    // otherwise misdiagnose a deliberate optional-dependency skip.
    if (isMissingLocalEmbeddingStackMessage(msg)) {
      cliError(`  ${msg.replace(/\n/g, '\n  ')}\n`, {
        recoveryHint: 'local-embedding-stack-missing',
      });
      process.exitCode = 1;
      return;
    }

    // Malformed GITNEXUS_EMBEDDING_DIMS env var (#2385). readConfig() throws a
    // plain Error (a config mistake, not an endpoint failure), surfacing here from
    // httpEmbed()->readConfig() inside the analysis run. Show a clean config
    // message rather than a raw stack dump. The --embedding-dims CLI flag is
    // validated up front (EMBEDDING_DIMS_ERROR); this covers the env-var path.
    // Checked before the endpoint/HF branches: it is a plain Error, so
    // isHttpEmbeddingError() is false and the HF network heuristic must not claim it.
    if (isHttpEmbeddingDimsError(msg)) {
      cliError(`  ${msg.replace(/\n/g, '\n  ')}\n`, {
        recoveryHint: 'embedding-dims-invalid',
      });
      process.exitCode = 1;
      return;
    }

    if (isStorageWriteRefusal(err)) {
      cliError(`  ${err.message}\n`);
      process.exitCode = 1;
      return;
    }

    // A custom local model returned another width than GITNEXUS_EMBEDDING_DIMS:
    // the message names the value to set, so no stack dump.
    if (err instanceof LocalEmbeddingDimensionError) {
      cliError(`  ${msg}\n`, { recoveryHint: 'embedding-dims-invalid' });
      process.exitCode = 1;
      return;
    }

    // Custom HTTP embedding endpoint failure (#2385). When a `--embedding-base-url`
    // is configured, HTTP mode never downloads a model — so a failure talking to
    // that endpoint must NOT show the huggingface-download guidance. Keyed on the
    // error *type* (HttpEmbeddingError), not its message text, so it stays correct
    // regardless of locale or wording. Checked before the HF branch, whose network
    // heuristic (`fetch failed` / `ECONNREFUSED`) would otherwise also match a
    // wrapped endpoint-connection error. The header is deliberately neutral: this
    // type covers both never-reached failures (connection/timeout/DNS) and
    // reached-but-failed ones (4xx/5xx, dimension/shape mismatch), so it must not
    // assert "unreachable". The thrown `msg` carries the specific reason (and the
    // masked URL where one applies), so it is surfaced verbatim.
    if (isHttpEmbeddingError(err)) {
      cliError(
        `  The custom embedding endpoint request failed.\n` +
          `  ${msg.replace(/\n/g, '\n  ')}\n` +
          `  Suggestions:\n` +
          `    1. Verify the endpoint URL is reachable and running ` +
          `(--embedding-base-url / GITNEXUS_EMBEDDING_URL: host, port, /v1 path).\n` +
          `    2. Confirm the model name and embedding dimensions match what the endpoint serves.\n` +
          `    3. Re-run without --embeddings to index without vectors.\n`,
        { recoveryHint: 'http-embedding-endpoint-error' },
      );
      process.exitCode = 1;
      return;
    }

    // isHttpMode() is a pure presence probe (URL+MODEL) that never throws — a
    // malformed GITNEXUS_EMBEDDING_DIMS is handled by the dims branch above — so
    // no defensive try/catch is needed here (#2385).
    const inHttpMode = isHttpMode();

    // HF download failure — show clean guidance without the raw stack trace.
    // Checked before writeFatalToStderr so the user sees one focused message
    // rather than a stack-trace dump followed by a second remediation block.
    // Gated on !inHttpMode: with a custom endpoint configured no model download
    // is ever attempted, so a network error there is the endpoint's, handled by
    // the HttpEmbeddingError branch above — never HF's (#2385).
    if (
      (isHfDownloadFailure(msg) || msg.includes('Failed to download embedding model')) &&
      !inHttpMode
    ) {
      cliError(
        `  The embedding model could not be downloaded.\n` +
          `  huggingface.co may be unreachable from your network\n` +
          `  (e.g. behind a corporate proxy or a regional firewall).\n` +
          `  Suggestions:\n` +
          `    1. Set HF_ENDPOINT to a mirror and retry:\n` +
          `         HF_ENDPOINT=https://hf-mirror.com npx gitnexus analyze --embeddings\n` +
          `         (Windows: set HF_ENDPOINT=https://hf-mirror.com && npx gitnexus analyze --embeddings)\n` +
          `    2. Check your proxy / VPN settings.\n` +
          `    3. Once downloaded the model is cached — future runs work offline.\n`,
        { recoveryHint: 'hf-endpoint-unreachable' },
      );
      process.exitCode = 1;
      return;
    }

    // Bypass the redirected console.error and write the full stack to
    // the real stderr captured at module load. The redirected
    // console.error wraps every line with `\\x1b[2K\\r` (ANSI clear-line)
    // and forces a bar.update() afterwards, which on some Windows
    // terminals visually erases the failure message — the canonical
    // shape of the silent-exit symptom in #1169.
    writeFatalToStderr('Analysis failed', err);

    // Provide helpful guidance for known failure modes
    if (
      msg.includes('Maximum call stack size exceeded') ||
      msg.includes('call stack') ||
      msg.includes('Map maximum size') ||
      msg.includes('Invalid array length') ||
      msg.includes('Invalid string length') ||
      msg.includes('allocation failed') ||
      msg.includes('heap out of memory') ||
      msg.includes('JavaScript heap')
    ) {
      cliError(
        `  This error typically occurs on very large repositories.\n` +
          `  Suggestions:\n` +
          `    1. Add large vendored/generated directories to .gitnexusignore\n` +
          `    2. Increase Node.js heap: NODE_OPTIONS="--max-old-space-size=16384"\n` +
          `    3. Increase stack size: NODE_OPTIONS="--stack-size=4096"\n`,
        { recoveryHint: 'large-repo' },
      );
    } else if (msg.includes('ERESOLVE') || msg.includes('Could not resolve dependency')) {
      // Note: the original arborist "Cannot destructure property 'package' of
      // 'node.target'" crash happens inside npm *before* gitnexus code runs,
      // so it can't be caught here.  This branch handles dependency-resolution
      // errors that surface at runtime (e.g. dynamic require failures).
      cliError(
        `  This looks like an npm dependency resolution issue.\n` +
          `  Suggestions:\n` +
          `    1. Clear the npm cache:    npm cache clean --force\n` +
          `    2. Update npm:             npm install -g npm@latest\n` +
          `    3. Reinstall gitnexus:     npm install -g gitnexus@latest\n` +
          `    4. Or try npx directly:    npx gitnexus@latest analyze\n`,
        { recoveryHint: 'npm-resolution' },
      );
    } else if (
      msg.includes('MODULE_NOT_FOUND') ||
      msg.includes('Cannot find module') ||
      msg.includes('ERR_MODULE_NOT_FOUND')
    ) {
      cliError(
        `  A required module could not be loaded. The installation may be corrupt.\n` +
          `  Suggestions:\n` +
          `    1. Reinstall:   npm install -g gitnexus@latest\n` +
          `    2. Clear cache: npm cache clean --force && npx gitnexus@latest analyze\n`,
        { recoveryHint: 'module-not-found' },
      );
    }

    process.exitCode = 1;
    return;
  } finally {
    clearInterval(elapsedTimer);
    process.removeListener('SIGINT', sigintHandler);
    process.removeListener('SIGTERM', sigtermHandler);
    process.removeListener('message', cancelMessage);
    process.removeListener('disconnect', disconnected);
  }

  // LadybugDB's native module holds open handles that prevent Node from exiting.
  // ONNX Runtime also registers native atexit hooks that segfault on some
  // platforms (#38, #40). Force-exit to ensure clean termination.
  process.exit(0);
};
