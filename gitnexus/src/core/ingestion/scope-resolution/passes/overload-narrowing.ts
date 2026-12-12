/**
 * Overload narrowing — pick candidates from a list of same-named
 * method / function overloads using the call-site's arity and
 * argument-type signals.
 *
 * Used by both `receiver-bound-calls.ts::pickOverload` (explicit
 * receiver member call) and `free-call-fallback.ts::pickImplicitThisOverload`
 * (implicit `this` free-call inside a class-like body). Shared to keep
 * narrowing semantics in lockstep across the two sites.
 *
 * Semantics (first-wins; callers take `result[0]`):
 *   1. If `argCount` is undefined, arity is a pass-through.
 *   2. Exact-required-match wins over variadic. Variadic is detected
 *      via a `parameterTypes` entry equal to `'params'` or starting
 *      with `'params '` (C# `params` / variadic marker).
 *   3. If the arity filter empties the set AND any candidate had
 *      unknown bounds (both `parameterCount` and `requiredParameterCount`
 *      undefined), fall back to the full overload list — the empty
 *      result may be due to missing metadata rather than a real mismatch.
 *      If EVERY rejected candidate had definite arity bounds, trust the
 *      filter and return empty — the call is genuinely arity-incompatible
 *      (e.g., PHP `f(int $req, ...$rest)` called with zero args).
 *   4. If `argTypes` is present, filter further by per-slot type
 *      equality. An empty string in `argTypes[i]` means "unknown" and
 *      counts as a match. Mismatches disqualify. A non-empty typed
 *      result wins; otherwise return the arity-filtered candidates.
 *      Unknown parameter slots may retain candidates whose known slots satisfy
 *      the active exact/conversion stage; they are not exact-match evidence.
 *   4b. When the exact-type filter from step 4 returns empty AND a
 *       `conversionRankFn` is provided (via `hookCtx`), rank candidates
 *       via pairwise dominance comparison (ISO C++ [over.ics.rank]):
 *       F1 beats F2 only when F1 is not worse for every arg and better
 *       for at least one. Non-dominated candidates are returned;
 *       multiple survivors are genuinely ambiguous.
 *   4c. Final per-candidate constraint filter (SFINAE / `requires`).
 *       When `constraintCompatibility` is provided via `hookCtx`, drop
 *       candidates whose template constraints provably fail at the
 *       call site. Three-valued; `'unknown'` keeps the candidate
 *       (monotonicity).
 *   4d. Conservative C++ template partial-order approximation. When
 *       template-placeholder overloads remain tied, prefer a candidate
 *       whose parameter shape is more specialized for the observed
 *       argument shape (`T*` over `T`, `const T&` over `T`). Unknown or
 *       incomparable shapes are left ambiguous.
 *   5. Empty input returns empty output.
 */

import type {
  ArityVerdict,
  Callsite,
  ConstraintContext,
  ParameterTypeClass,
  SymbolDefinition,
} from 'gitnexus-shared';
import type { ResolutionSuppressionReason } from '../resolution-outcome.js';

/**
 * Per-slot conversion-rank function. Returns a numeric cost for
 * converting `argType` to `paramType`:
 *   - 0 = exact match (no conversion)
 *   - 1 = promotion (e.g. char→int, bool→int in C++)
 *   - 2 = standard conversion (e.g. int→double)
 *   - Infinity = incompatible types
 *   - undefined = a non-identity conversion whose viability and rank are
 *     unknown (e.g. between two user types without a hierarchy). Such a
 *     candidate is never pruned as incompatible and never dominates another;
 *     it loses only to a fully ranked candidate with an exact match in that slot.
 *
 * Each language provides its own implementation. The function operates
 * on normalized type strings (output of the language's type normalizer).
 */
export type ConversionRankFn = ((
  argType: string,
  paramType: string,
  argTypeClass?: ParameterTypeClass,
  paramTypeClass?: ParameterTypeClass,
) => number | undefined) & {
  /**
   * When true, an unknown (`''`) argument is not an any-match: if candidates
   * declare different parameter types in its slot, that argument may decide
   * which overload applies, so narrowing only drops candidates a known
   * argument rules out and does not pick one by the remaining slots.
   * Eliminating competitors also cannot prove an unranked conversion
   * applicable on the sole survivor.
   */
  readonly unknownArgumentsAreOpaque?: boolean;
  /**
   * When true, ranking reads a candidate's `declaredParameterTypes` (which
   * keep nullability, qualification and generic arguments) instead of the
   * erased `parameterTypes`, so `bool?` and `bool`, or `Left.Item` and
   * `Right.Item`, are not ranked as the same parameter type.
   */
  readonly ranksDeclaredParameterTypes?: boolean;
  /** Provider spelling of a trailing marker that repeats for expanded arguments. */
  readonly variadicParameterMarker?: string;
  /** Order two viable non-identity targets when their preference depends on
   * the pair. Negative favors left, positive favors right, zero ties, and
   * undefined delegates to the individual conversion ranks. */
  readonly compareConversionTargets?: (left: string, right: string) => number | undefined;
};

/**
 * Optional hook bundle for narrowing extension points. Threaded in
 * from `pickOverload` / `pickImplicitThisOverload` so per-language
 * narrowing can layer in conversion-rank scoring (#1606) and
 * constraint filtering (#1579) without changing the call signature
 * at every site. Each hook is independently optional — leaving both
 * undefined preserves the legacy arity + exact-type behavior.
 */
export interface OverloadNarrowingHookCtx {
  /** Shape-preserving per-argument sidecar aligned with `argTypes`. */
  readonly argumentTypeClasses?: ConstraintContext['argumentTypeClasses'];
  /** Conversion-rank scoring fallback (step 4b). Engages when the
   *  exact-type filter rejects every candidate. */
  readonly conversionRankFn?: ConversionRankFn;
  /** Reject an empty conversion set when all argument and parameter slots are
   * known. Used for block-scope declarations that prohibit ADL recovery. */
  readonly incompatibleConversionsAreFinal?: boolean;
  /** Per-language argument-type prefixes whose conversion-rank failures
   *  should suppress genuinely ambiguous multi-overload sets instead of
   *  falling back to arity-only candidates. */
  readonly conversionOnlyArgTypePrefixes?: readonly string[];
  /** Constraint filter (step 4c). Drops candidates whose template
   *  guards (SFINAE `enable_if_t`, C++20 `requires`, future Rust
   *  trait bounds, etc.) provably fail at the call site. Three-valued
   *  — `'unknown'` keeps the candidate (monotonicity). */
  readonly constraintCompatibility?: (
    callsite: Callsite,
    def: SymbolDefinition,
    ctx: ConstraintContext,
  ) => ArityVerdict;
}

export function narrowOverloadCandidates(
  overloads: readonly SymbolDefinition[],
  argCount: number | undefined,
  argTypes: readonly string[] | undefined,
  hookCtx?: OverloadNarrowingHookCtx,
): readonly SymbolDefinition[] {
  if (overloads.length === 0) return [];

  const arityMatches: readonly SymbolDefinition[] =
    argCount === undefined
      ? overloads
      : overloads.filter((d) => {
          const max = d.parameterCount;
          const min = d.requiredParameterCount;
          if (max !== undefined && argCount > max) {
            // Variadic marker check is C#-specific (the 'params' keyword).
            // Other languages use their own marker — PHP uses '...' (see
            // `languages/php/arity-metadata.ts:46`), Python uses '*args'-
            // shaped metadata that lives outside `parameterTypes` entirely.
            // This branch is dead code for those languages because they
            // set `parameterCount = undefined` for variadic functions,
            // which keeps `max` undefined and skips this check entirely.
            // Adding new variadic markers here changes behavior for those
            // other languages too — don't extend without auditing each
            // adapter's `arity-metadata.ts`. Finding 9 of PR #1497.
            const variadic =
              d.parameterTypes !== undefined &&
              d.parameterTypes.some((t) => t === 'params' || t.startsWith('params '));
            if (!variadic) return false;
          }
          if (min !== undefined && argCount < min) return false;
          return true;
        });

  // When the arity filter empties the set, only fall back to the full
  // overload list if some candidate had unknown bounds — otherwise the
  // empty result is authoritative (every candidate definitively failed
  // arity, e.g., PHP variadic with required-prefix called with too few
  // args).
  const anyUnknownBounds = overloads.some(
    (d) => d.parameterCount === undefined && d.requiredParameterCount === undefined,
  );
  const candidates = arityMatches.length === 0 && anyUnknownBounds ? overloads : arityMatches;
  let result = argTypes?.length ? narrowByArgumentTypes(candidates, argTypes, hookCtx) : candidates;

  // Constraint filter (step 4c; Tier-A — SFINAE / `requires` clauses).
  // Runs after arity, exact-type, and conversion-rank filters so the
  // hook only sees candidates already viable on the other axes.
  // Three-valued: `'compatible'` and `'unknown'` keep the candidate
  // (monotonicity — adding a predicate must never cause a wrong edge);
  // only `'incompatible'` drops it. Candidates without
  // `templateConstraints` are always kept.
  //
  // No fallback to the unconstrained set when this filter empties the
  // candidate list: a fully-`'incompatible'` verdict is authoritative.
  // The downstream `OVERLOAD_AMBIGUOUS` sentinel still guards the empty
  // case, so a buggy hook that wrongly returns `'incompatible'` for
  // every candidate degrades to today's "suppress edge" behavior rather
  // than emitting a wrong edge.
  if (hookCtx?.constraintCompatibility !== undefined && argCount !== undefined) {
    const callsite: Callsite = { arity: argCount };
    const ctx: ConstraintContext =
      argTypes !== undefined
        ? {
            argumentTypes: argTypes,
            ...(hookCtx.argumentTypeClasses !== undefined
              ? { argumentTypeClasses: hookCtx.argumentTypeClasses }
              : {}),
          }
        : {};
    result = result.filter((def) => {
      if (def.templateConstraints === undefined) return true;
      return hookCtx.constraintCompatibility!(callsite, def, ctx) !== 'incompatible';
    });
  }

  if (result.length > 1 && argTypes !== undefined && argTypes.length > 0) {
    result =
      rankByTemplatePartialOrdering(result, argTypes, hookCtx?.argumentTypeClasses) ?? result;
  }

  return result;
}

function narrowByArgumentTypes(
  candidates: readonly SymbolDefinition[],
  argTypes: readonly string[],
  hookCtx?: OverloadNarrowingHookCtx,
): readonly SymbolDefinition[] {
  const rankFn = hookCtx?.conversionRankFn;
  if (rankFn?.unknownArgumentsAreOpaque && hasDivergentUnknownSlot(candidates, argTypes, rankFn)) {
    return excludeIncompatible(candidates, argTypes, rankFn, hookCtx?.argumentTypeClasses);
  }
  const typed = candidates.filter((d) => {
    const params = rankFn ? rankedParameterTypes(d, rankFn) : d.parameterTypes;
    if (params === undefined) return false;
    for (let i = 0; i < argTypes.length && i < params.length; i++) {
      if (argTypes[i] === '') continue;
      if (
        !exactTypeSlotMatches(
          argTypes[i],
          params[i],
          hookCtx?.argumentTypeClasses?.[i],
          d.parameterTypeClasses?.[i],
          rankFn,
        )
      ) {
        return false;
      }
    }
    return true;
  });
  const result = selectRankedCandidates(candidates, typed, argTypes, hookCtx);
  if (!result.length) return result;
  // Missing parameter slots remain possible, but cannot establish an exact
  // match and bypass conversion ranking for other viable overloads.
  const unknownParameterMatches = candidates.filter((candidate) => {
    const params = candidate.parameterTypes;
    if (!params?.slice(0, argTypes.length).includes('')) return false;
    for (let i = 0; i < argTypes.length && i < params.length; i++) {
      if (argTypes[i] === '' || params[i] === '') continue;
      if (
        exactTypeSlotMatches(
          argTypes[i],
          params[i],
          hookCtx?.argumentTypeClasses?.[i],
          candidate.parameterTypeClasses?.[i],
          rankFn,
        )
      )
        continue;
      if (typed.length > 0) return false;
      const rank = hookCtx?.conversionRankFn?.(
        argTypes[i],
        params[i],
        hookCtx.argumentTypeClasses?.[i],
        candidate.parameterTypeClasses?.[i],
      );
      if (rank === undefined || !Number.isFinite(rank)) return false;
    }
    return true;
  });
  if (!unknownParameterMatches.length) return result;
  const viable = new Set([...result, ...unknownParameterMatches]);
  return candidates.filter((candidate) => viable.has(candidate));
}

/** Exact spelling wins unless several erased matches need their declared
 * types compared. An inconclusive conversion walk retains the arity matches. */
function selectRankedCandidates(
  candidates: readonly SymbolDefinition[],
  typed: readonly SymbolDefinition[],
  argTypes: readonly string[],
  hooks?: OverloadNarrowingHookCtx,
): readonly SymbolDefinition[] {
  const rank = hooks?.conversionRankFn;
  if (typed.length) {
    if (typed.length === 1 || !rank?.ranksDeclaredParameterTypes) return typed;
    const ranked = rankByConversion(typed, argTypes, rank, hooks?.argumentTypeClasses);
    return ranked?.length ? ranked : typed;
  }
  if (!rank) return candidates;
  const ranked = rankByConversion(candidates, argTypes, rank, hooks?.argumentTypeClasses);
  if (ranked === undefined) return [];
  if (ranked.length) return ranked;
  if (hooks.incompatibleConversionsAreFinal && allConversionSlotsKnown(candidates, argTypes, rank))
    return [];
  if (
    candidates.length > 1 &&
    hasConversionOnlyArgType(argTypes, hooks.conversionOnlyArgTypePrefixes)
  )
    return [];
  return candidates;
}

function allConversionSlotsKnown(
  candidates: readonly SymbolDefinition[],
  args: readonly string[],
  rank: ConversionRankFn,
): boolean {
  return (
    args.every(Boolean) &&
    candidates.every((def) => {
      const params = def.parameterTypes;
      return (
        params !== undefined && args.every((_, i) => Boolean(parameterTypeAt(params, i, rank)))
      );
    })
  );
}

function hasMissingParameterSlot(
  candidates: readonly SymbolDefinition[],
  args: readonly string[],
  rank: ConversionRankFn,
): boolean {
  return candidates.some((def) => {
    const params = rankedParameterTypes(def, rank);
    return !params || args.some((_, index) => !parameterTypeAt(params, index, rank));
  });
}

/** A missing formal, or an unknown argument with competing parameter types. */
function hasDivergentUnknownSlot(
  candidates: readonly SymbolDefinition[],
  argTypes: readonly string[],
  rankFn: ConversionRankFn,
): boolean {
  if (candidates.length < 2) return false;
  if (hasMissingParameterSlot(candidates, argTypes, rankFn)) return true;
  return argTypes.some((argType, index) => {
    if (argType !== '') return false;
    const slots = new Set(
      candidates.map((d) => {
        const params = rankedParameterTypes(d, rankFn);
        return params === undefined ? undefined : parameterTypeAt(params, index, rankFn);
      }),
    );
    return slots.size > 1;
  });
}

/** Drop only candidates that a known argument cannot convert to. */
function excludeIncompatible(
  candidates: readonly SymbolDefinition[],
  argTypes: readonly string[],
  rankFn: ConversionRankFn,
  argTypeClasses?: readonly ParameterTypeClass[],
): readonly SymbolDefinition[] {
  const applicable = candidates.filter((d) => {
    const params = rankedParameterTypes(d, rankFn);
    if (params === undefined) return true;
    return argTypes.every((argType, index) => {
      const paramType = parameterTypeAt(params, index, rankFn);
      if (!paramType || argType === '') return true;
      const rank = rankFn(
        argType,
        paramType,
        argTypeClasses?.[index],
        parameterTypeClassAt(d.parameterTypeClasses, index),
      );
      return rank === undefined || Number.isFinite(rank);
    });
  });
  return applicable.length > 0 ? applicable : candidates;
}

function hasConversionOnlyArgType(
  argTypes: readonly string[],
  prefixes: readonly string[] | undefined,
): boolean {
  if (prefixes === undefined || prefixes.length === 0) return false;
  return argTypes.some((type) => prefixes.some((prefix) => type.startsWith(prefix)));
}

function exactTypeSlotMatches(
  argType: string,
  paramType: string,
  argTypeClass?: ParameterTypeClass,
  paramTypeClass?: ParameterTypeClass,
  rank?: ConversionRankFn,
): boolean {
  if (argType !== paramType) return false;
  // The same declared spelling can bind different types in two lexical scopes.
  if (
    rank?.ranksDeclaredParameterTypes &&
    rank(argType, paramType, argTypeClass, paramTypeClass) !== 0
  )
    return false;
  // C++ normalizes away pointer markers (`int*` -> `int`). When both sides
  // provide shape sidecars, do not let that collapse make `int` exactly match
  // `int*`. Unknown sidecar evidence preserves the previous string-only path.
  if (argTypeClass === undefined || paramTypeClass === undefined) return true;
  if (argTypeClass.indirection === 'unknown' || paramTypeClass.indirection === 'unknown') {
    return true;
  }
  return isPointerShape(argTypeClass) === isPointerShape(paramTypeClass);
}

function isPointerShape(typeClass: ParameterTypeClass): boolean {
  return typeClass.indirection === 'pointer' && typeClass.pointerDepth > 0;
}

/**
 * Pairwise dominance comparison (ISO C++ [over.ics.rank]).
 *
 * F1 is a better match than F2 when F1's conversion rank is **not
 * worse** for every argument AND **strictly better** for at least one.
 * Candidates dominated by any other viable candidate are removed.
 * If more than one non-dominated candidate remains, they are genuinely
 * ambiguous — callers suppress the edge rather than picking arbitrarily.
 *
 * Candidates with at least one `Infinity`-ranked slot (incompatible
 * type) are excluded before pairwise comparison begins.
 *
 * A slot ranked `undefined` is a non-identity conversion of unknown rank
 * and viability. Its candidate is kept but cannot dominate, and another
 * candidate dominates it only with an exact (rank 0) match in that slot.
 */
function rankByConversion(
  candidates: readonly SymbolDefinition[],
  argTypes: readonly string[],
  rankFn: ConversionRankFn,
  argTypeClasses?: readonly ParameterTypeClass[],
): readonly SymbolDefinition[] | undefined {
  // Step 1: compute per-slot ranks and exclude non-viable candidates.
  const viable: RankedOverload[] = [];
  for (const def of candidates) {
    const params = rankedParameterTypes(def, rankFn);
    if (!params) continue;
    const ranks = conversionRanks(def, params, argTypes, rankFn, argTypeClasses);
    if (ranks) viable.push({ def, params, ranks });
  }
  if (
    viable.length === 1 &&
    rankFn.unknownArgumentsAreOpaque &&
    viable[0].ranks.includes(undefined)
  )
    return candidates.length === 1 ? undefined : candidates;
  if (viable.length <= 1) return viable.map((v) => v.def);
  if (rankFn.compareConversionTargets) {
    // A pairwise preference need not be transitive. A single undominated
    // candidate can still tie a competitor that a third candidate beats.
    const winner = viable.find((a) =>
      viable.every((b) => a === b || dominatesWithUnranked(a, b, rankFn)),
    );
    return winner ? [winner.def] : viable.map((v) => v.def);
  }
  if (viable.some((v) => v.ranks.includes(undefined))) {
    return viable
      .filter((b) => !viable.some((a) => a !== b && dominatesWithUnranked(a, b, rankFn)))
      .map((v) => v.def);
  }
  return undominatedRankedOverloads(viable as readonly FullyRankedOverload[]);
}

type FullyRankedOverload = { def: SymbolDefinition; ranks: readonly number[] };

function undominatedRankedOverloads(
  ranked: readonly FullyRankedOverload[],
): readonly SymbolDefinition[] {
  const dominated = new Set<number>();
  for (let i = 0; i < ranked.length; i++) {
    if (dominated.has(i)) continue;
    for (let j = i + 1; j < ranked.length; j++) {
      if (dominated.has(j)) continue;
      const cmp = pairwiseCompare(ranked[i].ranks, ranked[j].ranks);
      if (cmp < 0)
        dominated.add(j); // i dominates j
      else if (cmp > 0) dominated.add(i); // j dominates i
    }
  }
  return ranked.filter((_, idx) => !dominated.has(idx)).map((v) => v.def);
}

interface RankedOverload {
  readonly def: SymbolDefinition;
  readonly params: readonly string[];
  readonly ranks: readonly (number | undefined)[];
}

function conversionRanks(
  def: SymbolDefinition,
  params: readonly string[],
  argTypes: readonly string[],
  rankFn: ConversionRankFn,
  argClasses?: readonly ParameterTypeClass[],
): (number | undefined)[] | undefined {
  const ranks: (number | undefined)[] = [];
  for (const [i, arg] of argTypes.entries()) {
    const param = parameterTypeAt(params, i, rankFn);
    if (param === undefined) return undefined;
    const rank =
      arg === ''
        ? 0
        : rankFn(arg, param, argClasses?.[i], parameterTypeClassAt(def.parameterTypeClasses, i));
    if (rank !== undefined && !Number.isFinite(rank)) return undefined;
    ranks.push(rank);
  }
  return ranks;
}

/** Only an identity is definitely better than an unranked conversion. */
function dominatesWithUnranked(
  a: RankedOverload,
  b: RankedOverload,
  rankFn: ConversionRankFn,
): boolean {
  let better = false;
  for (const i of a.ranks.keys()) {
    const order = compareRankedSlot(a, b, i, rankFn);
    if (order === undefined || order > 0) return false;
    if (order < 0) better = true;
  }
  return better;
}

function compareRankedSlot(
  a: RankedOverload,
  b: RankedOverload,
  i: number,
  rankFn: ConversionRankFn,
): number | undefined {
  const left = a.ranks[i];
  const right = b.ranks[i];
  if (left === undefined) return undefined;
  if (right === undefined) return left === 0 ? -1 : undefined;
  if (left === 0 || right === 0) return left - right;
  if (!rankFn.compareConversionTargets) return left - right;
  const leftType = parameterTypeAt(a.params, i, rankFn);
  const rightType = parameterTypeAt(b.params, i, rankFn);
  if (leftType === undefined || rightType === undefined) return undefined;
  return rankFn.compareConversionTargets(leftType, rightType) ?? left - right;
}

function rankedParameterTypes(
  def: SymbolDefinition,
  rankFn: ConversionRankFn,
): readonly string[] | undefined {
  if (rankFn.ranksDeclaredParameterTypes === true) {
    return def.declaredParameterTypes ?? def.parameterTypes;
  }
  return def.parameterTypes;
}

function parameterTypeAt(
  params: readonly string[],
  argIndex: number,
  rankFn?: ConversionRankFn,
): string | undefined {
  if (argIndex < params.length) return params[argIndex];
  const last = params.at(-1);
  return last === '...' || last === rankFn?.variadicParameterMarker ? last : undefined;
}

function parameterTypeClassAt(
  params: readonly ParameterTypeClass[] | undefined,
  argIndex: number,
): ParameterTypeClass | undefined {
  if (params === undefined) return undefined;
  if (argIndex < params.length) return params[argIndex];
  return params[params.length - 1]?.base === '...' ? params[params.length - 1] : undefined;
}

/**
 * Compare two per-slot rank vectors.
 * Returns  -1 if `a` dominates `b` (not worse everywhere, better somewhere),
 *          +1 if `b` dominates `a`,
 *           0 if neither dominates (incomparable or equal).
 */
function pairwiseCompare(a: readonly number[], b: readonly number[]): -1 | 0 | 1 {
  let aBetter = false;
  let bBetter = false;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] < b[i]) aBetter = true;
    else if (b[i] < a[i]) bBetter = true;
    if (aBetter && bBetter) return 0; // incomparable — early exit
  }
  if (aBetter && !bBetter) return -1;
  if (bBetter && !aBetter) return 1;
  return 0;
}

/**
 * Closed-table approximation of C++ function-template partial ordering.
 *
 * Full `[temp.func.order]` requires template argument deduction. GitNexus
 * keeps this graph-safe by recognizing only syntactic placeholder shapes
 * that the C++ parameter sidecar already preserves:
 *   - `T*` is more specialized than `T` for pointer arguments.
 *
 * Anything with unknown argument shape, non-template parameter spelling, or
 * incomparable specialized shapes stays ambiguous so callers suppress. The
 * placeholder detector is intentionally narrow: lowercase template parameters
 * are left ambiguous rather than guessed.
 */
function rankByTemplatePartialOrdering(
  candidates: readonly SymbolDefinition[],
  argTypes: readonly string[],
  argTypeClasses?: readonly ParameterTypeClass[],
): readonly SymbolDefinition[] | undefined {
  if (argTypeClasses === undefined) return undefined;

  const viable: Array<{ def: SymbolDefinition; ranks: number[] }> = [];
  for (const def of candidates) {
    const params = def.parameterTypes;
    const paramClasses = def.parameterTypeClasses;
    if (params === undefined || paramClasses === undefined) continue;

    const ranks: number[] = [];
    let sawTemplateSlot = false;
    let ok = true;
    for (let i = 0; i < argTypes.length; i++) {
      const paramType = parameterTypeAt(params, i);
      const paramClass = parameterTypeClassAt(paramClasses, i);
      const argClass = argTypeClasses[i];
      if (paramType === undefined || paramClass === undefined || argClass === undefined) {
        ok = false;
        break;
      }

      const rank = templatePartialOrderSlotRank(paramType, paramClass, argClass);
      if (rank === undefined) {
        ok = false;
        break;
      }
      sawTemplateSlot ||= isTemplatePlaceholder(paramType);
      ranks.push(rank);
    }
    if (ok && sawTemplateSlot) viable.push({ def, ranks });
  }
  if (viable.length === 0) return undefined;
  if (viable.length !== candidates.length) return [];
  if (viable.length <= 1) return viable.map((v) => v.def);

  const dominated = new Set<number>();
  for (let i = 0; i < viable.length; i++) {
    if (dominated.has(i)) continue;
    for (let j = i + 1; j < viable.length; j++) {
      if (dominated.has(j)) continue;
      const cmp = compareSpecializationRanks(viable[i].ranks, viable[j].ranks);
      if (cmp < 0) dominated.add(j);
      else if (cmp > 0) dominated.add(i);
    }
  }
  return viable.filter((_, idx) => !dominated.has(idx)).map((v) => v.def);
}

function templatePartialOrderSlotRank(
  paramType: string,
  paramClass: ParameterTypeClass,
  argClass: ParameterTypeClass,
): number | undefined {
  if (!isTemplatePlaceholder(paramType)) return undefined;
  if (argClass.indirection === 'unknown' || paramClass.indirection === 'unknown') {
    return undefined;
  }
  if (isPointerShape(paramClass)) {
    return isPointerShape(argClass) ? 3 : undefined;
  }
  if (paramClass.indirection === 'value') return 1;
  return undefined;
}

function isTemplatePlaceholder(typeName: string): boolean {
  return /^[A-Z]\w*$/.test(typeName);
}

/**
 * Higher specialization rank is better. Returns -1 when `a` dominates `b`,
 * +1 when `b` dominates `a`, and 0 for ties / incomparable vectors.
 */
function compareSpecializationRanks(a: readonly number[], b: readonly number[]): -1 | 0 | 1 {
  let aBetter = false;
  let bBetter = false;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] > b[i]) aBetter = true;
    else if (b[i] > a[i]) bBetter = true;
    if (aBetter && bBetter) return 0;
  }
  if (aBetter && !bBetter) return -1;
  if (bBetter && !aBetter) return 1;
  return 0;
}

/**
 * Detect when >1 candidate share identical `parameterTypes` after the
 * per-language normalizer has collapsed distinct underlying types. This
 * signals "the resolver cannot pick the right overload — the
 * normalization that helps single-candidate flows now hides a real
 * ambiguity" and lets callers suppress the edge rather than pick
 * arbitrarily.
 *
 * Concrete trigger (PR #1520 review follow-up plan U2, Claude review
 * Finding 5): the C++ `arity-metadata.ts` normalizer collapses `int`,
 * `long`, `short`, `unsigned`, and `size_t` to `'int'`. Without this
 * check, `process(int)` and `process(long)` both end up with
 * `parameterTypes === ['int']`, and `pickOverload` arbitrarily picks
 * the first — emitting a false CALLS edge to the wrong overload.
 *
 * Returns false when:
 *   - 0 or 1 candidates (no ambiguity to detect)
 *   - any candidate has undefined `parameterTypes` (can't compare)
 *   - candidates differ in arity or in any parameter-type slot
 *
 * Other languages: this check is a precondition gate, not a behavior
 * change for normal narrowing. Languages whose normalizers do not
 * collapse distinct types (verified by grep over `*-arity-metadata.ts`
 * — no `int → int` collapse outside C++) will never produce >1
 * candidate with identical `parameterTypes` from genuinely distinct
 * declarations, so this returns false for them. The branch is
 * effectively C++-only in practice.
 */
export function isOverloadAmbiguousAfterNormalization(
  candidates: readonly SymbolDefinition[],
  argCount?: number,
): boolean {
  if (candidates.length < 2) return false;
  const first = candidates[0].parameterTypes;
  if (first === undefined) return false;
  // When argCount is provided, compare only the first `argCount` slots —
  // this catches default-argument ambiguity: `void f(int); void f(int, int = 0);`
  // called with `f(1)` (argCount=1) leaves both candidates viable because
  // default args make them arity-compatible, and their first slot is
  // identical even though full parameterTypes lengths differ.
  // Without argCount, fall back to full-sequence comparison (the original
  // int/long normalization-collapse case).
  const compareUpTo = argCount !== undefined ? argCount : first.length;
  if (compareUpTo === 0) return false;
  if (first.length < compareUpTo) return false;
  for (let i = 1; i < candidates.length; i++) {
    const p = candidates[i].parameterTypes;
    if (p === undefined) return false;
    if (p.length < compareUpTo) return false;
    for (let j = 0; j < compareUpTo; j++) {
      if (p[j] !== first[j]) return false;
    }
    // When argCount is NOT provided, also require length equality so
    // distinct-arity candidates that happen to share a prefix don't
    // collapse to ambiguous (preserves the original int/long contract).
    if (argCount === undefined && p.length !== first.length) return false;
  }
  return true;
}

export function suppressionReasonForOverload(
  candidates: readonly SymbolDefinition[],
  arity: number | undefined,
  ctx: {
    readonly conversionRankFn?: ConversionRankFn;
    readonly argumentTypes?: readonly string[];
  },
): ResolutionSuppressionReason {
  const { conversionRankFn, argumentTypes } = ctx;
  if (
    conversionRankFn?.unknownArgumentsAreOpaque &&
    argumentTypes?.length &&
    hasMissingParameterSlot(candidates, argumentTypes, conversionRankFn)
  ) {
    return 'overload-unknown';
  }
  if (isOverloadAmbiguousAfterNormalization(candidates, arity)) {
    return 'overload-ambiguous-normalization';
  }
  return conversionRankFn && argumentTypes?.length ? 'conversion-rank-tied' : 'overload-ambiguous';
}
