import { resolveDetectChangesScope } from '../core/detect-changes-scope.js';
/**
 * Direct CLI Tool Commands
 *
 * Exposes GitNexus tools (query, context, impact, cypher, check) as direct CLI commands.
 * Bypasses MCP entirely — invokes LocalBackend directly for minimal overhead.
 *
 * Usage:
 *   gitnexus query "authentication flow"
 *   gitnexus context --name "validateUser"
 *   gitnexus impact --target "AuthService" --direction upstream
 *   gitnexus cypher "MATCH (n:Function) RETURN n.name LIMIT 10"
 *
 * Note: Output goes to stdout via fs.writeSync(fd 1), bypassing LadybugDB's
 * native module which captures the Node.js process.stdout stream during init.
 * See the output() function for details (#324).
 */

import { writeSync } from 'node:fs';
import { LocalBackend, VALID_NODE_LABELS } from '../mcp/local/local-backend.js';
import { cliError, cliErrorKey, cliWarnKey } from './cli-message.js';
import { formatDetectChangesResult } from './detect-changes-format.js';
import { IntegerOptionError, parseIntegerOption } from './int-option.js';
import {
  ImpactBudgetExceededError,
  shapeImpactForAgent,
  withImpactAgentDefaults,
} from '../mcp/impact-agent-output.js';
import { resolveMcpMaxTokens } from '../mcp/output-budget.js';
import {
  applyStalePolicy,
  applyStalePolicyProbed,
  reportStalePolicy,
  type IndexedRepo,
} from './stale-policy.js';
import type { StalePolicy } from './stale-policy-choices.js';

let _backend: LocalBackend | null = null;

/** Apply the CLI policy to the index generation this call read. */
type ToolCallContext = Parameters<LocalBackend['callTool']>[2];

async function stalePolicy(
  backend: LocalBackend,
  method: string,
  params: Record<string, unknown>,
  options: { stalePolicy?: StalePolicy } | undefined,
  { catchErrors = false }: { catchErrors?: boolean } = {},
) {
  // Pass a context only when there is one, so a plain call keeps its two arguments.
  const call = (...context: [ToolCallContext?]) =>
    catchErrors
      ? callToolOrError(backend, method, params, ...context)
      : backend.callTool(method, params, ...context);
  if (options?.stalePolicy !== 'error') {
    return applyStalePolicy(await call(), options?.stalePolicy);
  }
  const indexed: IndexedRepo[] = [];
  const result = await call({
    onIndexRead({ repoPath, lastCommit }) {
      indexed.push({ repoPath, lastCommit });
    },
  });
  return applyStalePolicyProbed(result, 'error', indexed);
}

/** `output()` sleeps on this while stdout is full; nothing notifies it. */
const PIPE_FULL_SLEEP = new Int32Array(new SharedArrayBuffer(4));

async function getBackend(): Promise<LocalBackend> {
  if (_backend) return _backend;
  _backend = new LocalBackend();
  const ok = await _backend.init();
  if (!ok) {
    cliErrorKey('tool.noIndexed');
    process.exit(1);
  }
  return _backend;
}

/**
 * Write tool output to stdout using low-level fd write.
 *
 * LadybugDB's native module captures Node.js process.stdout during init,
 * but the underlying OS file descriptor 1 (stdout) remains intact.
 * By using fs.writeSync(1, ...) we bypass the Node.js stream layer
 * and write directly to the real stdout fd (#324).
 *
 * One writeSync is not enough (#3947). When stdout is a pipe or socket, fd 1 is
 * non-blocking on POSIX, so a write larger than the free buffer space stops
 * short, and a full buffer throws EAGAIN. Keep writing the remaining bytes,
 * waiting 1 ms whenever an attempt leaves some unwritten.
 *
 * A consumer that closes early (`| head -1`) raises EPIPE: stop writing and keep
 * the exit code below. Any other write failure falls back to stderr.
 *
 * `render` is for the commands that print prose instead of JSON: they hand over
 * the STRUCTURED result and a formatter, so the payload stays visible to the
 * exit-code test below — pre-formatting it into a string would hide the very
 * fields that test reads.
 */
function output<T>(data: T, render?: (data: T) => string): void {
  const text = render
    ? render(data)
    : typeof data === 'string'
      ? data
      : // Indent for a terminal only: agents and pipes re-read this output, and
        // indentation made impact results ~45% larger with no added information.
        JSON.stringify(data, null, process.stdout.isTTY ? 2 : undefined);
  const bytes = Buffer.from(text + '\n');
  let written = 0;
  try {
    while (written < bytes.length) {
      try {
        written += writeSync(1, bytes, written);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') throw err;
      }
      // ponytail: fixed 1 ms poll — about 1000 wakeups/s while a reader stalls;
      // switch to a capped backoff if that ever shows up in a profile.
      if (written < bytes.length) Atomics.wait(PIPE_FULL_SLEEP, 0, 0, 1);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPIPE') {
      // Fallback: stderr (previous behavior, works on all platforms). Part of
      // the result already on stdout is an incomplete result there: fail.
      process.stderr.write(text + '\n');
      if (written > 0) process.exitCode = 1;
    }
  }
  // Every tool command routes its result through here, so this is the one place
  // that keeps scripted callers honest — `gitnexus impact … && <edit>` and
  // `gitnexus detect-changes && git commit` must stop on any of these results.
  //
  //   • `error` — a backend failure, returned as a payload rather than thrown
  //     (#2469).
  //   • `partial` — a step failed and was SWALLOWED (#2915), so the counts and
  //     risk level are lower bounds a caller would otherwise read as clean. It
  //     is cross-tool vocabulary, not detect_changes' private flag: `query`
  //     raises it for degraded enrichment or a partial FTS failure, and `impact`
  //     for an interrupted traversal or capped per-symbol enrichment — a short
  //     caller set and an under-ranked risk, on the tool AGENTS.md makes a MUST
  //     gate before every edit.
  //
  //   • `process_coverage` — detection hit a limit or the current graph's
  //     coverage could not be verified, even if the diff itself is complete.
  //
  // NOT here: `truncated`, where only the LISTING is capped while the counts and
  // risk are computed over the full set — the verdict is sound, so failing on it
  // would fire on every large-but-healthy diff. Nor `partialProbe`, a narrower
  // per-candidate flag on ambiguous impact targets.
  if (data && typeof data === 'object') {
    const payload = data as {
      error?: unknown;
      partial?: unknown;
      process_coverage?: { status?: unknown };
    };
    const failed =
      (typeof payload.error === 'string' && payload.error.trim().length > 0) ||
      payload.partial === true ||
      payload.process_coverage?.status === 'incomplete' ||
      payload.process_coverage?.status === 'unknown';
    if (failed) process.exitCode = 1;
  }
}

/**
 * Some `callTool` failures throw instead of returning an `error` payload: an
 * unknown `--repo`, or a `--branch` that was never indexed. Uncaught, they end
 * the command on a Node stack trace. Report them as that payload, which
 * `output()` prints and fails on like any other backend error.
 */
async function callToolOrError(
  backend: LocalBackend,
  method: string,
  params: Record<string, unknown>,
  context?: ToolCallContext,
): ReturnType<LocalBackend['callTool']> {
  try {
    return await (context
      ? backend.callTool(method, params, context)
      : backend.callTool(method, params));
  } catch (error) {
    // `output()` fails only on a non-blank `error`.
    const message = error instanceof Error ? error.message : String(error);
    return { error: message.trim() ? message : `${method} failed` };
  }
}

/**
 * Parse a `--limit` CLI option into a positive row cap, or `undefined` when the
 * flag is absent, non-numeric, zero, or negative.
 *
 * Treating invalid / 0 / negative input as "no limit" — rather than the old
 * `options.limit ? Math.max(0, parseInt(...)) : undefined` path, where a string
 * like `"abc"` is truthy and yields `NaN`, then `slice(0, NaN)` silently EMPTIES
 * the result with exit 0 — keeps the guardrail commands (impact / context /
 * detect-changes) honest: a bad `--limit` shows everything, never nothing.
 */
function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * Parse an `--offset` CLI option into a non-negative pagination start, or
 * `undefined` when the flag is absent or invalid. Mirrors {@link parseLimit};
 * offset `0` is valid ("start at the beginning"), so the guard is `>= 0`.
 */
function parseOffset(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

export async function queryCommand(
  queryText: string | undefined,
  options?: {
    query?: string;
    repo?: string;
    branch?: string;
    context?: string;
    goal?: string;
    limit?: string;
    content?: boolean;
    stalePolicy?: StalePolicy;
  },
): Promise<void> {
  const resolvedQuery = queryText?.trim() || options?.query?.trim();
  if (!resolvedQuery) {
    cliErrorKey('tool.usage.query');
    process.exit(1);
  }

  const backend = await getBackend();
  try {
    const staled = await stalePolicy(
      backend,
      'query',
      {
        // #2175: canonical param is search_query; the backend still accepts legacy "query".
        search_query: resolvedQuery,
        task_context: options?.context,
        goal: options?.goal,
        limit: parseLimit(options?.limit),
        include_content: options?.content ?? false,
        repo: options?.repo,
        branch: options?.branch,
      },
      options,
      { catchErrors: true },
    );
    output(staled.result);
    reportStalePolicy(staled);
  } finally {
    // A local embedding query may start the sidecar. Direct CLI commands are
    // one-shot, so leaving the backend connected keeps that child (and Node's
    // event loop) alive after the complete result has already been printed.
    try {
      await backend.disconnect();
    } finally {
      _backend = null;
    }
  }
}

export async function contextCommand(
  name: string,
  options?: {
    repo?: string;
    branch?: string;
    file?: string;
    uid?: string;
    limit?: string;
    content?: boolean;
    stalePolicy?: StalePolicy;
  },
): Promise<void> {
  // Reject a `--`-prefixed uid swallowed from a following flag (see impactCommand).
  if (options?.uid?.startsWith('--')) {
    cliErrorKey('tool.usage.context');
    process.exit(1);
  }
  if (!name?.trim() && !options?.uid) {
    cliErrorKey('tool.usage.context');
    process.exit(1);
  }

  const limit = parseLimit(options?.limit);
  const backend = await getBackend();
  const staled = await stalePolicy(
    backend,
    'context',
    {
      name: name || undefined,
      uid: options?.uid,
      file_path: options?.file,
      include_content: options?.content ?? false,
      repo: options?.repo,
      branch: options?.branch,
    },
    options,
    { catchErrors: true },
  );
  const result = staled.result;
  if (limit !== undefined) {
    // Bound every array-valued category under incoming/outgoing (calls, accesses,
    // imports, extends, uses, …) — categorize() buckets by relType, so the prior
    // hardcoded calls/accesses missed the rest (e.g. incoming.accesses) — plus
    // typed_properties and processes, so --limit caps the whole context payload.
    for (const dir of [result.incoming, result.outgoing] as Array<
      Record<string, unknown> | undefined
    >) {
      if (!dir) continue;
      for (const key of Object.keys(dir)) {
        const bucket = dir[key];
        if (Array.isArray(bucket)) dir[key] = bucket.slice(0, limit);
      }
    }
    if (Array.isArray(result.typed_properties))
      result.typed_properties = result.typed_properties.slice(0, limit);
    if (Array.isArray(result.processes)) result.processes = result.processes.slice(0, limit);
  }
  output(result);
  reportStalePolicy(staled);
}

/** Parse a numeric tool flag before loading an index or running a tool. */
function parsePositiveToolInteger(
  raw: string | undefined,
  flag: '--depth' | '--line',
  usage: 'tool.usage.impact' | 'tool.usage.trace',
): number | undefined {
  if (raw === undefined) return undefined;
  try {
    // Preserve the CLI's existing acceptance of zero-padded decimal values.
    const normalized = raw.trim().replace(/^0+(?=\d)/, '');
    return parseIntegerOption(normalized, flag, { minimum: 1 });
  } catch (err) {
    if (!(err instanceof IntegerOptionError)) throw err;
    // English reason as for analyze's integer flags; the usage line stays localized.
    cliError(err.message);
    cliErrorKey(usage);
    process.exit(1);
  }
}

export async function impactCommand(
  target?: string,
  options?: {
    direction?: string;
    mode?: string;
    line?: string;
    repo?: string;
    branch?: string;
    uid?: string;
    file?: string;
    kind?: string;
    depth?: string;
    includeTests?: boolean;
    limit?: string;
    offset?: string;
    summaryOnly?: boolean;
    maxTokens?: string;
    stalePolicy?: StalePolicy;
  },
): Promise<void> {
  // A `--`-prefixed uid means Commander swallowed a following flag as the uid
  // value (e.g. `impact --uid --file x` → uid === '--file'). Reject it rather
  // than forwarding a garbage uid that would silently resolve to not-found.
  if (options?.uid?.startsWith('--')) {
    cliErrorKey('tool.usage.impact');
    process.exit(1);
  }
  // Target is an optional positional: a uid alone is enough to resolve (parity
  // with `context [name]`). Only error when neither a target nor a uid is given.
  if (!target?.trim() && !options?.uid) {
    cliErrorKey('tool.usage.impact');
    process.exit(1);
  }
  const maxDepth = parsePositiveToolInteger(options?.depth, '--depth', 'tool.usage.impact');
  const line = parsePositiveToolInteger(options?.line, '--line', 'tool.usage.impact');
  // Soft-validate --kind: an unknown kind is a no-op hint (the backend scores
  // it but it matches nothing), so warn and proceed rather than rejecting —
  // parity with the lenient MCP surface and forward-compatible with new labels.
  if (options?.kind && !VALID_NODE_LABELS.has(options.kind)) {
    cliWarnKey('tool.warn.unknownKind', { kind: options.kind });
  }

  let staled: Awaited<ReturnType<typeof stalePolicy>> | undefined;
  try {
    const backend = await getBackend();
    const parsedLimit = parseLimit(options?.limit);
    const parsedOffset = parseOffset(options?.offset);
    const maxTokens = resolveMcpMaxTokens('impact', { maxTokens: options?.maxTokens }, {});
    const impactArgs = withImpactAgentDefaults({
      target: target || undefined,
      target_uid: options?.uid,
      file_path: options?.file,
      kind: options?.kind,
      direction: options?.direction || 'upstream',
      // Forward the engine selector; backend validates the enum (callgraph/pdg)
      // and treats the default 'callgraph' identically to an omitted mode.
      mode: options?.mode,
      // PDG-only statement anchor — forwarded only when --line was given.
      ...(line !== undefined ? { line } : {}),
      maxDepth,
      includeTests: options?.includeTests ?? false,
      repo: options?.repo,
      branch: options?.branch,
      limit: parsedLimit,
      offset: parsedOffset,
      summaryOnly: options?.summaryOnly ?? undefined,
    });
    staled = await stalePolicy(backend, 'impact', impactArgs, options);
    const result = staled.result;
    // Client-side cap of the affected-list payload to --limit (parity with the
    // other tool commands). The backend already paginates byDepth per level to
    // the same limit, so byDepth needs no client-side re-slice.
    if (parsedLimit !== undefined) {
      if (Array.isArray(result.affected_processes))
        result.affected_processes = result.affected_processes.slice(0, parsedLimit);
      if (Array.isArray(result.affected_modules))
        result.affected_modules = result.affected_modules.slice(0, parsedLimit);
      if (Array.isArray(result.affected_routes))
        result.affected_routes = result.affected_routes.slice(0, parsedLimit);
    }
    const shaped = shapeImpactForAgent(result, maxTokens);
    // The budget is measured on compact JSON, even when stdout is a terminal.
    output(shaped, maxTokens === undefined ? undefined : (data) => JSON.stringify(data));
    reportStalePolicy(staled);
  } catch (err: unknown) {
    if (err instanceof ImpactBudgetExceededError) {
      output(err.toJSONText());
      process.exitCode = 1;
      // The result was read before the budget check, so its index can still fail the policy.
      if (staled) reportStalePolicy(staled);
      return;
    }
    // Belt-and-suspenders: catch infrastructure failures (getBackend, callTool transport)
    // The backend's impact() already returns structured errors for graph query failures
    output({
      error:
        (err instanceof Error ? err.message : String(err)) || 'Impact analysis failed unexpectedly',
      target: { name: target },
      direction: options?.direction || 'upstream',
      suggestion: 'Try reducing --depth or using gitnexus context <symbol> as a fallback',
    });
    process.exit(1);
  }
}

export async function cypherCommand(
  query: string,
  options?: {
    repo?: string;
    branch?: string;
    limit?: string;
    stalePolicy?: StalePolicy;
  },
): Promise<void> {
  if (!query?.trim()) {
    cliErrorKey('tool.usage.cypher');
    process.exit(1);
  }

  const limit = parseLimit(options?.limit);
  const backend = await getBackend();
  const staled = await stalePolicy(
    backend,
    'cypher',
    {
      // #2175: canonical param is statement; the backend still accepts legacy "query".
      statement: query,
      repo: options?.repo,
      branch: options?.branch,
    },
    options,
    { catchErrors: true },
  );
  const result = staled.result;
  if (limit !== undefined) {
    if (Array.isArray(result)) {
      // Non-tabular result: a raw row array.
      result.splice(limit);
    } else if (result && typeof result === 'object' && typeof result.row_count === 'number') {
      // Tabular result: { markdown, row_count }. The markdown is a table built as
      // [header, separator, ...dataRows].join('\n'), so slice it to `limit` data
      // rows (keeping the 2 header lines) and report a row_count that matches what
      // is actually printed — otherwise `--limit 2` over 50 rows prints all 50 but
      // claims row_count: 2.
      if (typeof result.markdown === 'string' && result.row_count > limit) {
        result.markdown = result.markdown
          .split('\n')
          .slice(0, 2 + limit)
          .join('\n');
      }
      result.row_count = Math.min(result.row_count, limit);
    }
  }
  output(result);
  reportStalePolicy(staled);
}

export async function detectChangesCommand(options?: {
  scope?: string;
  baseRef?: string;
  repo?: string;
  branch?: string;
  limit?: string;
  stalePolicy?: StalePolicy;
}): Promise<void> {
  const selection = resolveDetectChangesScope(options?.scope, options?.baseRef);
  if ('error' in selection) {
    output(selection, formatDetectChangesResult);
    return;
  }
  const limit = parseLimit(options?.limit);
  const backend = await getBackend();
  const staled = await stalePolicy(
    backend,
    'detect_changes',
    {
      scope: selection.scope,
      base_ref: options?.baseRef,
      repo: options?.repo,
      branch: options?.branch,
    },
    options,
    { catchErrors: true },
  );
  const result = staled.result;
  const coverageStatus = result.process_coverage?.status;
  if (!['complete', 'incomplete', 'unknown'].includes(coverageStatus)) {
    result.process_coverage = { status: 'unknown', reason: 'missing' };
  }
  if (limit !== undefined) {
    if (Array.isArray(result.changed_symbols))
      result.changed_symbols = result.changed_symbols.slice(0, limit);
    if (Array.isArray(result.affected_processes))
      result.affected_processes = result.affected_processes.slice(0, limit);
  }
  // Hand over the structured result plus its formatter, not the formatted text:
  // `output()` reads `error` / `partial` off the payload to set the exit code.
  output(result, formatDetectChangesResult);
  reportStalePolicy(staled);
}

export async function checkCommand(options?: {
  cycles?: boolean;
  json?: boolean;
  repo?: string;
  branch?: string;
  stalePolicy?: StalePolicy;
}): Promise<void> {
  if (!options?.cycles) {
    process.stderr.write('Usage: gitnexus check --cycles [--json]\n');
    process.exitCode = 1;
    return;
  }

  try {
    const backend = await getBackend();
    const staled = await stalePolicy(
      backend,
      'check',
      {
        cycles: true,
        repo: options.repo,
        branch: options.branch,
      },
      options,
    );
    const result = staled.result;
    // A rendering guard, not an exit-code decision — `output()` owns that. An
    // error payload carries no `cycles` array, so the prose branch below would
    // throw on it; print the structured payload and stop.
    if (result?.error) {
      output(result);
      return;
    }
    if (options.json) {
      output(result);
    } else if (result.status === 'clean') {
      output('No circular imports found.');
    } else {
      output(
        result.cycles.map((cycle: { files: string[] }) => cycle.files.join(' -> ')).join('\n'),
      );
      // Past the enumeration cap the tool reports one representative cycle per
      // component instead of every elementary cycle. Say so, or the short list
      // reads as the whole truth on exactly the repositories where it is not.
      if (result.enumeration === 'component-representatives') {
        // Phrased to need no plural: `checkCommand` predates the `t()` i18n
        // layer and none of its output goes through it, so inventing a plural
        // here by hand would be the only one in the file.
        output(
          `\n(showing one representative cycle per circular component — ` +
            `${result.componentCount} in total; the full enumeration exceeded the safety limit.)`,
        );
      }
    }
    // Policy, not degradation: a clean run that FOUND cycles is `check` failing
    // its own check, so `output()` — which fails closed on `error` and `partial`
    // — deliberately knows nothing about it.
    //
    // Keyed on `status`, NOT on `cycleCount`. Past the enumeration cap the
    // report carries `cycleCount: null` on purpose, because a partial count must
    // not read as a real one — and `null > 0` is false, so counting here would
    // exit 0 on precisely the repositories with the most cycles. `status`
    // answers "were any found" in both enumeration modes.
    if (result.status === 'cycles_found') process.exitCode = 1;
    // After the prose or JSON is printed, so `error` reports a stale index in
    // both modes without changing what either prints.
    reportStalePolicy(staled);
  } catch (error) {
    output({ error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  }
}

export async function traceCommand(
  from?: string,
  to?: string,
  options?: {
    fromUid?: string;
    file?: string;
    fromFile?: string;
    toUid?: string;
    toFile?: string;
    depth?: string;
    repo?: string;
    branch?: string;
    includeTests?: boolean;
    stalePolicy?: StalePolicy;
  },
): Promise<void> {
  if (options?.fromUid?.startsWith('--') || options?.toUid?.startsWith('--')) {
    cliErrorKey('tool.usage.trace');
    process.exit(1);
  }
  if (
    options?.file !== undefined &&
    options?.fromFile !== undefined &&
    options.file !== options.fromFile
  ) {
    cliErrorKey('tool.usage.trace');
    process.exit(1);
  }
  if ((!from?.trim() && !options?.fromUid) || (!to?.trim() && !options?.toUid)) {
    cliErrorKey('tool.usage.trace');
    process.exit(1);
  }
  const maxDepth = parsePositiveToolInteger(options?.depth, '--depth', 'tool.usage.trace');

  try {
    const backend = await getBackend();
    const fromFile = options?.fromFile ?? options?.file;
    const staled = await stalePolicy(
      backend,
      'trace',
      {
        from: from || undefined,
        from_uid: options?.fromUid,
        from_file: fromFile,
        to: to || undefined,
        to_uid: options?.toUid,
        to_file: options?.toFile,
        maxDepth,
        includeTests: options?.includeTests ?? false,
        repo: options?.repo,
        branch: options?.branch,
      },
      options,
    );
    output(staled.result);
    reportStalePolicy(staled);
  } catch (err: unknown) {
    output({
      status: 'error',
      error:
        (err instanceof Error ? err.message : String(err)) || 'Trace analysis failed unexpectedly',
      from: { name: from },
      to: { name: to },
      suggestion:
        'Try gitnexus context <symbol> to see connections, or check if an interface bridges them.',
    });
    process.exit(1);
  }
}
