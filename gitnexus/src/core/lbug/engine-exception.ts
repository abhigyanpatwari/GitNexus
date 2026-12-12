import type { EngineFault, FaultClass } from '../fault-class.js';

/** The read pool's wrapping of the engine's message for a statement it could not prepare. */
export const PREPARE_FAILED = 'Prepare failed: ';

/**
 * Fault class of each LadybugDB exception category. The engine reports a
 * failure as a C++ exception of one of these types, and the binding passes on
 * only its message, which the engine starts with the type's name:
 * `<Category> exception: `. That prefix is the error's type, not free text; the
 * set is taken from the `<Category> exception: ` prefixes in @ladybugdb/core's
 * native binary. A message without one of them (some engine errors carry none,
 * or spell it differently) names no recognized category and is the server's.
 * A statement the engine cannot parse, bind, convert or run is the caller's; a
 * storage, buffer, I/O, connection or copy failure is the server's.
 */
const ENGINE_EXCEPTION_FAULTS: ReadonlyMap<string, FaultClass> = new Map([
  ['Parser', 'client'],
  ['Binder', 'client'],
  ['Catalog', 'client'],
  ['Conversion', 'client'],
  ['Runtime', 'client'],
  ['Overflow', 'client'],
  ['IO', 'server'],
  ['Buffer manager', 'server'],
  ['Storage', 'server'],
  ['Connection', 'server'],
  ['Copy', 'server'],
]);

const CATEGORY_PREFIX = /^([A-Za-z ]+?) exception: /;

/** Matches WAL corruption errors from the LadybugDB engine. */
export const WAL_CORRUPTION_RE =
  /corrupt(ed)?\s+wal|invalid\s+wal\s+record|wal.*corrupt|checksum.*wal/i;

/** Matches a LadybugDB storage-version mismatch: the on-disk file was
 *  written by a different @ladybugdb/core build (a different storage
 *  version) than the one currently installed — e.g. an index built by a
 *  newer engine, opened after downgrading the pinned dependency. Example:
 *  "Runtime exception: Trying to read a database file with a different
 *  version. Database file version: 43, Current build storage version: 42" */
export const STORAGE_VERSION_MISMATCH_RE = /database file with a different version/i;

/** Matches a full-text index the engine found inconsistent with its table. */
export const FTS_INCONSISTENCY_SIGNATURE = /^Runtime exception: FTS index '[^']+' is inconsistent:/;

/**
 * `Runtime` exceptions that report the state of the database itself rather
 * than the values a statement computes: a file of another storage version, a
 * corrupted WAL, an inconsistent full-text index. They are the server's.
 */
const RUNTIME_DATABASE_STATE: readonly RegExp[] = [
  STORAGE_VERSION_MISMATCH_RE,
  WAL_CORRUPTION_RE,
  FTS_INCONSISTENCY_SIGNATURE,
];

/**
 * The class an engine error message's category gives it: the category that
 * opens the message, matched exactly against the table. A `Runtime` exception
 * that wraps another known category (`Runtime exception: IO exception: …`)
 * takes the wrapped one, and one that reports the database's own state is a
 * server fault. A message that opens with no known category is
 * `unrecognized`, which classifies as a server fault.
 */
export function engineExceptionFault(message: unknown): EngineFault {
  if (typeof message !== 'string') return 'unrecognized';
  const outer = CATEGORY_PREFIX.exec(message);
  const fault = outer && ENGINE_EXCEPTION_FAULTS.get(outer[1]);
  if (!outer || !fault) return 'unrecognized';
  if (outer[1] === 'Runtime') {
    const inner = CATEGORY_PREFIX.exec(message.slice(outer[0].length))?.[1];
    const wrapped = inner !== undefined ? ENGINE_EXCEPTION_FAULTS.get(inner) : undefined;
    if (wrapped) return wrapped;
    if (RUNTIME_DATABASE_STATE.some((form) => form.test(message))) return 'server';
  }
  return fault;
}

/**
 * Whether `message` is the engine's report of a missing parameter, exactly
 * `Parameter <name> not found.` (after the read pool's prepare wrapping), for
 * one of `names` as the engine spells it.
 */
export function engineMissingParameter(message: unknown, names: readonly string[]): boolean {
  if (typeof message !== 'string') return false;
  const text = message.startsWith(PREPARE_FAILED) ? message.slice(PREPARE_FAILED.length) : message;
  return names.some((name) => text === `Parameter ${name} not found.`);
}
