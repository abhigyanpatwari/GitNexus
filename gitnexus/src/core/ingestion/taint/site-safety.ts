/**
 * Taint-site safety validation (#2083 M3 U1, plan KTD2).
 *
 * Mirrors `hasEmitSafeFacts` (cfg/emit.ts): an untrusted `cfgSideChannel`
 * element — possibly from a corrupted durable parsedfile store — must never
 * crash the taint pass or fabricate matches from out-of-range indices. The
 * degradation contract is per-FUNCTION and one-directional: a CFG whose sites
 * fail this check is SKIPPED FOR TAINT ONLY — the BasicBlock/CFG layer and
 * the REACHING_DEF projection (guarded by their own checks) are unaffected.
 *
 * Checked: exactly the indices the taint matcher dereferences — binding
 * indices (`receiver`/`object`/`resultDefs`/arg occurrences) against the
 * function's binding table, and intra-statement site references (`parent`
 * site / via-tags) against the OWNING statement's `sites` array. Site
 * references are statement-local by construction (each statement's
 * FactAccumulator starts at index 0); a cross-statement reference is
 * corruption, not a feature.
 *
 * Lives in `taint/` (not cfg/emit.ts): U4's taint emit path is the only
 * consumer, and the guard must evolve with the matcher that dereferences
 * these fields.
 */
import type {
  BarrierAlias,
  BarrierAliasAccess,
  BarrierEffects,
  BarrierWrite,
} from './value-refinement.js';
import type { FunctionCfg, SiteRecord, StatementFacts } from '../cfg/types.js';

const SITE_KINDS = new Set<SiteRecord['kind']>(['call', 'new', 'member-read']);

/**
 * Every index of the list passes. Unlike `Array.prototype.every`, a hole is read as
 * `undefined` and judged, because the consumers iterate with `for...of`.
 */
function allValid<T>(items: readonly T[], valid: (item: T) => boolean): boolean {
  for (const item of items) if (!valid(item)) return false;
  return true;
}

function validPath(path: unknown): boolean {
  return Array.isArray(path) && allValid(path, (slot) => slot === null || typeof slot === 'string');
}

/** A flag of an alias access is either absent or `true`. */
const flagOk = (flag: unknown): boolean => flag === undefined || flag === true;

function validAccess(access: BarrierAliasAccess | undefined): boolean {
  if (!access || !validPath(access.path)) return false;
  if (!flagOk(access.reaches) || !flagOk(access.within) || !flagOk(access.store)) return false;
  if (access.targetProperty !== undefined)
    return (
      (access.targetProperty === null || typeof access.targetProperty === 'string') &&
      access.copiedExcept === undefined
    );
  return (
    access.copiedExcept === undefined ||
    (Array.isArray(access.copiedExcept) &&
      allValid(access.copiedExcept, (key) => typeof key === 'string'))
  );
}

function validAlias(alias: BarrierAlias, validBinding: (binding: number) => boolean): boolean {
  if (!Array.isArray(alias) || !validBinding(alias[0]) || !validBinding(alias[1])) return false;
  return alias.length === 2 || (alias.length === 3 && validAccess(alias[2]));
}

/** An absolute `[start, end)` source range of the statement that carries the facts. */
function validSpan(span: unknown): span is readonly [number, number] {
  return (
    Array.isArray(span) &&
    span.length === 2 &&
    Number.isSafeInteger(span[0]) &&
    span[0] >= 0 &&
    Number.isSafeInteger(span[1]) &&
    span[1] > span[0]
  );
}

/** A write or call ends after its first character and at most at the end of its statement. */
const endsInSpan = (end: unknown, [start, last]: readonly [number, number]): boolean =>
  Number.isSafeInteger(end) && (end as number) > start && (end as number) <= last;

function validWrite(
  write: BarrierWrite,
  validBinding: (binding: number) => boolean,
  span: readonly [number, number],
): boolean {
  return (
    write &&
    validBinding(write.binding) &&
    endsInSpan(write.end, span) &&
    (write.property === undefined || typeof write.property === 'string') &&
    (write.tail === undefined || validPath(write.tail)) &&
    (write.inside === undefined || write.inside === true)
  );
}

/** Escaped-key pairs: each `[literal, decoded name]` is two strings. */
function validKeys(keys: unknown): boolean {
  return (
    Array.isArray(keys) &&
    allValid(
      keys,
      (key) =>
        Array.isArray(key) &&
        key.length === 2 &&
        typeof key[0] === 'string' &&
        typeof key[1] === 'string',
    )
  );
}

/** Call-site end offsets: a statement-local site index and an absolute offset inside the statement. */
function validCalls(calls: unknown, siteCount: number, bound: readonly [number, number]): boolean {
  return (
    Array.isArray(calls) &&
    allValid(
      calls,
      (c) =>
        Array.isArray(c) &&
        c.length === 2 &&
        Number.isInteger(c[0]) &&
        c[0] >= 0 &&
        c[0] < siteCount &&
        endsInSpan(c[1], bound),
    )
  );
}

/** The bound of write and call offsets: the statement span, or none needed when no offset is recorded. */
function offsetBound(value: BarrierEffects): readonly [number, number] | undefined {
  const { span, writes, calls } = value;
  if (validSpan(span)) return span;
  return span === undefined && writes === undefined && calls === undefined ? [0, 0] : undefined;
}

function safeEffects(value: BarrierEffects, count: number, siteCount: number): boolean {
  const validBinding = (b: number) => Number.isInteger(b) && b >= 0 && b < count;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.simpleCondition !== undefined && value.simpleCondition !== true) return false;
  const { aliases, writes, calls, keys } = value;
  // Offsets are only meaningful against the statement they came from.
  const bound = offsetBound(value);
  if (!bound) return false;
  if (keys !== undefined && !validKeys(keys)) return false;
  if (calls !== undefined && !validCalls(calls, siteCount, bound)) return false;
  if (
    aliases !== undefined &&
    !(Array.isArray(aliases) && allValid(aliases, (alias) => validAlias(alias, validBinding)))
  )
    return false;
  return (
    writes === undefined ||
    (Array.isArray(writes) && allValid(writes, (write) => validWrite(write, validBinding, bound)))
  );
}

function safeStatementSites(statement: StatementFacts | undefined, bindingCount: number): boolean {
  const sites = statement?.sites;
  const effects = statement?.refinement?.barrier;
  if (effects !== undefined && !safeEffects(effects, bindingCount, sites?.length ?? 0))
    return false;
  return sites === undefined || (bindingCount >= 0 && isSafeSiteList(sites, bindingCount));
}

/**
 * Whether a structurally-valid CFG's M3 `sites` annotations are safe to feed
 * to the taint matcher/propagator. `true` when no statement carries sites
 * (pre-M3 channel, or no calls) — absence is the well-formed empty case.
 */
export const hasTaintSafeSites = (cfg: FunctionCfg): boolean => {
  // Sites carry binding indices — a channel with sites but no binding table
  // has nothing to range-check them against: reject (checked per statement).
  const bindingCount = Array.isArray(cfg.bindings) ? cfg.bindings.length : -1;
  for (const block of cfg.blocks) {
    const stmts = block.statements;
    if (stmts === undefined) continue;
    if (!Array.isArray(stmts)) return false;
    if (!stmts.every((s) => safeStatementSites(s, bindingCount))) return false;
  }
  return true;
};

function safeArgPositions(positions: unknown, accept: (entry: unknown) => boolean): boolean {
  if (!Array.isArray(positions)) return false;
  for (const position of positions) {
    if (!Array.isArray(position)) return false;
    for (const entry of position) {
      if (!accept(entry)) return false;
    }
  }
  return true;
}

const isSafeSiteList = (sites: unknown, bindingCount: number): boolean => {
  if (!Array.isArray(sites)) return false;
  const siteCount = sites.length;
  const bindingInRange = (i: unknown): boolean =>
    Number.isInteger(i) && (i as number) >= 0 && (i as number) < bindingCount;
  const siteInRange = (i: unknown): boolean =>
    Number.isInteger(i) && (i as number) >= 0 && (i as number) < siteCount;
  const occurrenceInRange = (entry: unknown): boolean =>
    bindingInRange(entry) ||
    (Array.isArray(entry) &&
      entry.length === 2 &&
      bindingInRange(entry[0]) &&
      siteInRange(entry[1]));

  for (const site of sites as ReadonlyArray<Partial<SiteRecord> | null | undefined>) {
    if (site === null || typeof site !== 'object') return false;
    if (typeof site.kind !== 'string' || !SITE_KINDS.has(site.kind)) return false;
    if (site.callee !== undefined && typeof site.callee !== 'string') return false;
    if (site.receiver !== undefined && !bindingInRange(site.receiver)) return false;
    if (site.requireArg !== undefined && typeof site.requireArg !== 'string') return false;
    if (site.template !== undefined && typeof site.template !== 'boolean') return false;
    if (
      site.spread !== undefined &&
      (!Number.isInteger(site.spread) || (site.spread as number) < 0)
    ) {
      return false;
    }
    if (site.parent !== undefined) {
      const p = site.parent;
      if (!Array.isArray(p) || p.length !== 2) return false;
      if (!siteInRange(p[0])) return false;
      if (!Number.isInteger(p[1]) || (p[1] as number) < 0) return false;
    }
    if (site.resultDefs !== undefined) {
      if (!Array.isArray(site.resultDefs) || !allValid(site.resultDefs, bindingInRange))
        return false;
    }
    if (site.args !== undefined && !safeArgPositions(site.args, occurrenceInRange)) return false;
    // Bare-arg positions are binding-index lists (no via-tags).
    if (site.argBare !== undefined && !safeArgPositions(site.argBare, bindingInRange)) return false;
    if (site.argDynamic !== undefined && !safeArgPositions(site.argDynamic, bindingInRange))
      return false;
    if (site.kind === 'member-read') {
      // The matcher dereferences both unconditionally on member reads.
      if (!bindingInRange(site.object) || typeof site.property !== 'string') return false;
    } else {
      if (site.object !== undefined && !bindingInRange(site.object)) return false;
      if (site.property !== undefined && typeof site.property !== 'string') return false;
    }
  }
  return true;
};
