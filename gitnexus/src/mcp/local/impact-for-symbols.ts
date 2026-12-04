/**
 * `impact-for-symbols` (#1901): given symbol ids an integration already
 * resolved (for example through `symbols-for-ranges`), report the processes
 * those symbols take part in.
 *
 * Only `direct` mode exists: the processes reached through `STEP_IN_PROCESS`
 * membership of the given symbols themselves. Upstream (caller) traversal is a
 * later mode and is rejected as `unsupported-mode` rather than approximated.
 *
 * This module owns the pure part of the contract: input validation and the
 * grouping/ordering of membership rows. `LocalBackend.impactForSymbols` owns
 * the graph reads.
 */
import { compareCodeUnits } from '../../lib/utils.js';

export const IMPACT_FOR_SYMBOLS_SCHEMA_VERSION = 1;
/** Input cap. Larger requests are rejected, not silently cut. */
export const MAX_INPUT_SYMBOL_IDS = 5_000;
/** Output cap. A cut is reported in `truncation`. */
export const MAX_OUTPUT_PROCESSES = 5_000;
/** Per-id cap: graph ids are far shorter, so a longer one is not an id. */
export const MAX_SYMBOL_ID_LENGTH = 4_096;

export type ImpactMode = 'direct';

export type ImpactInputErrorCode =
  | 'invalid-input'
  | 'empty-symbol-ids'
  | 'too-many-symbol-ids'
  | 'invalid-symbol-id'
  | 'unsupported-mode'
  | 'invalid-expected-commit';

export interface ImpactInputError {
  error: { code: ImpactInputErrorCode; message: string };
}

export interface ParsedImpactRequest {
  mode: ImpactMode;
  /** De-duplicated, in order of first appearance. */
  symbolIds: string[];
  expectedCommit?: string;
}

/** A row as the membership query returns it. */
export interface ProcessMembershipRow {
  nodeId: string;
  pid: string;
  label: string;
  processLabel?: string | null;
  processType: string;
  stepCount: number;
  step: number;
}

export interface ImpactedProcess {
  id: string;
  name: string;
  processType: string;
  stepCount: number;
  changedSteps: { symbolId: string; symbolName: string; step: number }[];
}

const fail = (code: ImpactInputErrorCode, message: string): ImpactInputError => ({
  error: { code, message },
});

/** Validate a request. A problem with the request as a whole returns `{ error }`. */
export function parseImpactForSymbolsRequest(params: {
  symbolIds?: unknown;
  mode?: unknown;
  expectedCommit?: unknown;
}): ParsedImpactRequest | ImpactInputError {
  const { symbolIds, mode, expectedCommit } = params;
  if (!Array.isArray(symbolIds)) {
    return fail('invalid-input', 'Input must be a JSON object with a "symbolIds" array.');
  }
  if (symbolIds.length === 0) {
    return fail('empty-symbol-ids', 'symbolIds must not be empty.');
  }
  if (symbolIds.length > MAX_INPUT_SYMBOL_IDS) {
    return fail(
      'too-many-symbol-ids',
      `Too many symbolIds: ${symbolIds.length} (limit ${MAX_INPUT_SYMBOL_IDS}).`,
    );
  }
  if (mode !== undefined && mode !== 'direct') {
    return fail(
      'unsupported-mode',
      'Only mode "direct" is supported; upstream impact is not implemented yet.',
    );
  }
  if (expectedCommit !== undefined && (typeof expectedCommit !== 'string' || !expectedCommit)) {
    return fail(
      'invalid-expected-commit',
      'expectedCommit must be a non-empty string when present.',
    );
  }
  // A blank id would match corrupt empty-id endpoints (#3931), so it is an error.
  const bad = symbolIds.findIndex(
    (id) => typeof id !== 'string' || id.trim().length === 0 || id.length > MAX_SYMBOL_ID_LENGTH,
  );
  if (bad !== -1) {
    return fail(
      'invalid-symbol-id',
      `symbolIds[${bad}] must be a non-blank string of at most ${MAX_SYMBOL_ID_LENGTH} characters.`,
    );
  }
  const parsed: ParsedImpactRequest = {
    mode: 'direct',
    symbolIds: [...new Set(symbolIds as string[])],
  };
  if (typeof expectedCommit === 'string') parsed.expectedCommit = expectedCommit;
  return parsed;
}

/**
 * Group membership rows by process. Processes sort by id and steps by step then
 * symbol id (code-unit order); exact duplicate (process, symbol, step) rows are
 * dropped. The listing is cut at `cap`; `total` is always the full count.
 */
export function groupProcessRows(
  rows: ProcessMembershipRow[],
  nameById: ReadonlyMap<string, string | null>,
  cap: number = MAX_OUTPUT_PROCESSES,
): { processes: ImpactedProcess[]; total: number } {
  const byProcess = new Map<string, ImpactedProcess>();
  const seen = new Set<string>();
  for (const row of rows) {
    const key = JSON.stringify([row.pid, row.nodeId, row.step]);
    if (seen.has(key)) continue;
    seen.add(key);
    let process = byProcess.get(row.pid);
    if (!process) {
      process = {
        id: row.pid,
        name: row.label || row.processLabel || '',
        processType: row.processType,
        stepCount: row.stepCount,
        changedSteps: [],
      };
      byProcess.set(row.pid, process);
    }
    process.changedSteps.push({
      symbolId: row.nodeId,
      symbolName: nameById.get(row.nodeId) ?? row.nodeId,
      step: row.step,
    });
  }
  const all = [...byProcess.values()].sort((a, b) => compareCodeUnits(a.id, b.id));
  for (const process of all) {
    process.changedSteps.sort(
      (a, b) => a.step - b.step || compareCodeUnits(a.symbolId, b.symbolId),
    );
  }
  return { processes: all.slice(0, cap), total: all.length };
}
