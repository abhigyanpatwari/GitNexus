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
 * Narrowing stages (selection also requires a resolved conversion):
 *   1. If `argCount` is undefined, arity is a pass-through.
 *   2. Exact-required-match wins over variadic. Variadic is detected
 *      via a `parameterTypes` entry equal to `'params'` or starting
 *      with `'params '` (C# `params` / variadic marker).
 *   3. If no candidate matches, exclude explicit provider rejections from
 *      the fallback. Keep the remaining candidates if at least one of them
 *      lacks both `parameterCount` and `requiredParameterCount`. Otherwise
 *      the result is empty, even if a provider-rejected candidate lacked bounds.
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
 *       an unresolved conversion can keep a candidate possible without
 *       proving that it matches or ties another candidate.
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
 *   - NaN = unresolved shape, retained for diagnostics
 *   - undefined = unranked conversion, which only an exact match can displace
 *
 * Each language provides its own implementation. The function operates
 * on normalized type strings (output of the language's type normalizer).
 */
export interface ConversionRankFn {
  (
    argType: string,
    paramType: string,
    argTypeClass?: ParameterTypeClass,
    paramTypeClass?: ParameterTypeClass,
  ): number | undefined;
  /**
   * When true, an unknown (`''`) argument cannot prove applicability.
   * Narrowing only drops candidates a known argument rules out and
   * does not pick one by the remaining slots.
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
  /** The provider checks sole receiver methods in their declaration scope.
   * Its conversion costs are only meaningful when comparing overloads. */
  readonly rankOverloadedReceiversOnly?: boolean;
  /** Effective signatures for the normal and expanded forms of a variadic call.
   * Each view retains its declaration's nodeId. */
  readonly variadicOverloads?: (
    candidates: readonly SymbolDefinition[],
    args: readonly string[],
  ) => readonly SymbolDefinition[];
  /** Order two viable non-identity targets when their preference depends on
   * the pair. Negative favors left, positive favors right, zero ties, and
   * undefined delegates to the individual conversion ranks. */
  readonly compareConversionTargets?: (left: string, right: string) => number | undefined;
  /** Compare two viable conversions of the same argument. Zero leaves them tied. */
  compare?: (
    leftRank: number,
    rightRank: number,
    argument?: ParameterTypeClass,
    leftParameter?: ParameterTypeClass,
    rightParameter?: ParameterTypeClass,
  ) => number;
  /** A known mismatch can rule out a sole candidate even when arity matches. */
  rejects?: (argument: ParameterTypeClass, parameter: ParameterTypeClass) => boolean;
}

/**
 * Providers can independently refine argument binding with `providerArity`,
 * score conversions (#1606) and filter constraints (#1579). Without hooks,
 * `pickOverload` and `pickImplicitThisOverload` use the default arity and
 * exact-type checks.
 */
export interface OverloadNarrowingHookCtx {
  /** A language can resolve argument binding that a count alone cannot express. */
  readonly providerArity?: (definition: SymbolDefinition) => ArityVerdict | undefined;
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

interface RankedCandidates {
  readonly candidates: readonly SymbolDefinition[];
  /** Only surviving candidates matter after the constraint filter. */
  readonly unresolved?: ReadonlySet<SymbolDefinition>;
}

/** All remaining possibilities. Callers selecting a target with conversion
 * ranking must also check the outcome via narrowOverloadCandidatesOrUnknown. */
export function narrowOverloadCandidates(
  overloads: readonly SymbolDefinition[],
  argCount: number | undefined,
  argTypes: readonly string[] | undefined,
  hookCtx?: OverloadNarrowingHookCtx,
): readonly SymbolDefinition[] {
  return narrowOverloads(overloads, argCount, argTypes, hookCtx).candidates;
}

/** An unresolved conversion cannot authorize a call or prove the candidates inapplicable. */
export function narrowOverloadCandidatesOrUnknown(
  overloads: readonly SymbolDefinition[],
  argCount: number | undefined,
  argTypes: readonly string[] | undefined,
  hookCtx?: OverloadNarrowingHookCtx,
): readonly SymbolDefinition[] | undefined {
  const result = narrowOverloads(overloads, argCount, argTypes, hookCtx);
  return result.unresolved ? undefined : result.candidates;
}

/** Report the same surviving set for selection and suppressed-call diagnostics. */
export function narrowOverloads(
  overloads: readonly SymbolDefinition[],
  argCount: number | undefined,
  argTypes: readonly string[] | undefined,
  hookCtx?: OverloadNarrowingHookCtx,
): { candidates: readonly SymbolDefinition[]; unresolved: boolean } {
  const candidates = candidatesByArity(overloads, argCount, hookCtx?.providerArity);
  const ranked: RankedCandidates = argTypes?.length
    ? rankArgumentViews(candidates, argTypes, hookCtx)
    : { candidates };
  let result = ranked.candidates;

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

  const unknown = ranked.unresolved;
  if (unknown && result.some((def) => unknown.has(def))) {
    return { candidates: result, unresolved: true };
  }
  if (result.length > 1 && argTypes !== undefined && argTypes.length > 0) {
    const partiallyOrdered = rankByTemplatePartialOrdering(
      result,
      argTypes,
      hookCtx?.argumentTypeClasses,
    );
    if (partiallyOrdered !== undefined) result = partiallyOrdered;
  }

  return { candidates: result, unresolved: false };
}

export function candidatesByArity(
  overloads: readonly SymbolDefinition[],
  argCount: number | undefined,
  providerArity?: OverloadNarrowingHookCtx['providerArity'],
): readonly SymbolDefinition[] {
  let providerRejected: Set<SymbolDefinition> | undefined;
  const arityMatches: readonly SymbolDefinition[] =
    argCount === undefined
      ? overloads
      : overloads.filter((d) => {
          const max = d.parameterCount;
          const min = d.requiredParameterCount;
          const verdict = providerArity?.(d);
          if (verdict === 'incompatible') {
            providerRejected ??= new Set();
            providerRejected.add(d);
            return false;
          }
          if (verdict === 'compatible') return true;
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

  if (arityMatches.length > 0) return arityMatches;
  // Missing bounds cannot reinstate an explicit provider rejection.
  const providerEligible = providerRejected
    ? overloads.filter((candidate) => !providerRejected.has(candidate))
    : overloads;
  const anyUnknownBounds = providerEligible.some(
    (d) => d.parameterCount === undefined && d.requiredParameterCount === undefined,
  );
  return anyUnknownBounds ? providerEligible : [];
}

function allConversionSlotsKnown(
  candidates: readonly SymbolDefinition[],
  args: readonly string[],
  rank: ConversionRankFn,
): boolean {
  return (
    args.every(Boolean) &&
    candidates.every((def) => {
      const params = rankedParameterTypes(def, rank);
      return params !== undefined && args.every((_, i) => Boolean(parameterTypeAt(params, i)));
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
    return !params || args.some((_, index) => !parameterTypeAt(params, index));
  });
}

/** A missing formal, or an unknown argument with competing parameter types. */
function hasDivergentUnknownSlot(
  candidates: readonly SymbolDefinition[],
  argTypes: readonly string[],
  rankFn: ConversionRankFn,
): boolean {
  if (hasMissingParameterSlot(candidates, argTypes, rankFn)) return true;
  return argTypes.some((argType, index) => {
    if (argType !== '') return false;
    const slots = new Set(
      candidates.map((d) => {
        const params = rankedParameterTypes(d, rankFn);
        return params === undefined ? undefined : parameterTypeAt(params, index);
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
): RankedCandidates {
  const unresolved = new Set<SymbolDefinition>();
  const applicable = candidates.filter((d) => {
    const params = rankedParameterTypes(d, rankFn);
    return argTypes.every((argType, index) => {
      const paramType = params && parameterTypeAt(params, index);
      // A missing argument still needs proof, even
      // after a different slot has ruled out every other declaration.
      if (!paramType || argType === '') {
        unresolved.add(d);
        return true;
      }
      const rank = rankFn(
        argType,
        paramType,
        argTypeClasses?.[index],
        parameterTypeClassAt(d.parameterTypeClasses, index),
      );
      if (rank === undefined || Number.isNaN(rank)) unresolved.add(d);
      return rank !== Infinity;
    });
  });
  return { candidates: applicable, unresolved };
}

function candidatesByConversion(
  candidates: readonly SymbolDefinition[],
  argTypes: readonly string[],
  hookCtx?: OverloadNarrowingHookCtx,
): RankedCandidates {
  if (!hookCtx?.conversionRankFn) return { candidates };
  const ranked = rankByConversion(
    candidates,
    argTypes,
    hookCtx.conversionRankFn,
    hookCtx.argumentTypeClasses,
  );
  if (ranked.candidates.length > 0) return ranked;
  if (
    (hookCtx.incompatibleConversionsAreFinal ||
      singleCandidateHasTypeEvidence(candidates, argTypes, hookCtx)) &&
    allConversionSlotsKnown(candidates, argTypes, hookCtx.conversionRankFn)
  )
    return ranked;
  if (
    candidates.length > 1 &&
    hasConversionOnlyArgType(argTypes, hookCtx.conversionOnlyArgTypePrefixes)
  )
    return ranked;
  return { candidates };
}

/** Missing parameter slots cannot prove an exact match or exclude a candidate.
 * Known slots must still satisfy the current exact or conversion stage. */
function partialParameterMatch(
  candidate: SymbolDefinition,
  argTypes: readonly string[],
  exact: boolean,
  hookCtx?: OverloadNarrowingHookCtx,
): 'none' | 'possible' | 'unresolved' {
  const params = rankedParameterTypes(candidate, hookCtx?.conversionRankFn)?.slice(
    0,
    argTypes.length,
  );
  if (!params?.includes('')) return 'none';
  let unresolved = false;
  const possible = params.every((param, i) => {
    const arg = argTypes[i];
    if (!arg) return true;
    if (!param) {
      unresolved = true;
      return true;
    }
    const argumentClass = hookCtx?.argumentTypeClasses?.[i];
    const parameterClass = candidate.parameterTypeClasses?.[i];
    if (exactTypeSlotMatches(arg, param, argumentClass, parameterClass, hookCtx?.conversionRankFn))
      return true;
    if (exact || !hookCtx?.conversionRankFn) return false;
    const rank = conversionSlotRank(
      hookCtx.conversionRankFn,
      arg,
      param,
      argumentClass,
      parameterClass,
    );
    if (rank === undefined || Number.isNaN(rank)) unresolved = true;
    return rank !== Infinity;
  });
  if (!possible) return 'none';
  return unresolved ? 'unresolved' : 'possible';
}

function selectRankedCandidates(
  candidates: readonly SymbolDefinition[],
  typed: readonly SymbolDefinition[],
  args: readonly string[],
  hooks?: OverloadNarrowingHookCtx,
): RankedCandidates {
  if (!typed.length) return candidatesByConversion(candidates, args, hooks);
  const rank = hooks?.conversionRankFn;
  if (typed.length > 1 && rank?.ranksDeclaredParameterTypes) {
    const result = rankByConversion(typed, args, rank, hooks?.argumentTypeClasses);
    if (result.candidates.length) return result;
  }
  return { candidates: typed };
}

/** Rank provider views, then return the original declarations so the
 * call-specific parameter list never escapes into dispatch or the graph. */
function rankArgumentViews(
  candidates: readonly SymbolDefinition[],
  args: readonly string[],
  hooks?: OverloadNarrowingHookCtx,
): RankedCandidates {
  const views = hooks?.conversionRankFn?.variadicOverloads?.(candidates, args);
  if (!views || views === candidates) return candidatesByArgumentTypes(candidates, args, hooks);
  const ranked = candidatesByArgumentTypes(views, args, hooks);
  const selected = new Map(
    ranked.candidates.map((view) => [view.nodeId, ranked.unresolved?.has(view)]),
  );
  const declarations = candidates.filter((def) => selected.has(def.nodeId));
  return {
    candidates: declarations,
    unresolved:
      ranked.unresolved && new Set(declarations.filter((def) => selected.get(def.nodeId))),
  };
}

function candidatesByArgumentTypes(
  candidates: readonly SymbolDefinition[],
  argTypes: readonly string[],
  hookCtx?: OverloadNarrowingHookCtx,
): RankedCandidates {
  const rank = hookCtx?.conversionRankFn;
  if (
    rank?.unknownArgumentsAreOpaque &&
    (argTypes.includes('') || hasMissingParameterSlot(candidates, argTypes, rank))
  ) {
    return excludeIncompatible(candidates, argTypes, rank, hookCtx?.argumentTypeClasses);
  }
  const typed = candidates.filter((candidate) =>
    rankedParameterTypes(candidate, rank)
      ?.slice(0, argTypes.length)
      .every(
        (param, i) =>
          argTypes[i] === '' ||
          exactTypeSlotMatches(
            argTypes[i],
            param,
            hookCtx?.argumentTypeClasses?.[i],
            candidate.parameterTypeClasses?.[i],
            rank,
          ),
      ),
  );
  const exact = typed.length > 0;
  const matches = selectRankedCandidates(candidates, typed, argTypes, hookCtx);
  if (!matches.candidates.length) return matches;
  const fallback = matches.candidates === candidates;
  if (fallback && !hookCtx?.conversionRankFn) return matches;
  const survivors = new Set(matches.candidates);
  const unresolved = new Set(matches.unresolved);
  const retained = candidates.filter((candidate) => {
    if (!fallback && survivors.has(candidate)) {
      if (candidate.parameterTypes?.some((param, i) => !param && argTypes[i])) {
        unresolved.add(candidate);
      }
      return true;
    }
    // An unranked fallback can also contain a partial signature. Keep the
    // unresolved status attached to that candidate through constraint filtering.
    const match = partialParameterMatch(candidate, argTypes, exact, hookCtx);
    if (match === 'unresolved') unresolved.add(candidate);
    return fallback || match !== 'none';
  });
  return { candidates: retained, unresolved };
}

function hasConversionOnlyArgType(
  argTypes: readonly string[],
  prefixes: readonly string[] | undefined,
): boolean {
  if (prefixes === undefined || prefixes.length === 0) return false;
  return argTypes.some((type) => prefixes.some((prefix) => type.startsWith(prefix)));
}

function singleCandidateHasTypeEvidence(
  candidates: readonly SymbolDefinition[],
  argumentsBySlot: readonly string[],
  hooks: OverloadNarrowingHookCtx,
): boolean {
  const rejects = hooks.conversionRankFn?.rejects;
  if (candidates.length !== 1 || !rejects) return false;
  const parameters = candidates[0].parameterTypeClasses;
  return argumentsBySlot.some((_, index) => {
    const argument = hooks.argumentTypeClasses?.[index];
    const parameter = parameterTypeClassAt(parameters, index);
    return argument && parameter && rejects(argument, parameter);
  });
}

function hasConcreteShape(type?: ParameterTypeClass): boolean {
  return type !== undefined && type.indirection !== 'unknown';
}

// A known argument shape needs conversion ranking even when a candidate's own
// shape is missing. Without argument shape evidence, preserve spelling matches.
function exactTypeSlotMatches(
  argType: string,
  paramType: string,
  argument?: ParameterTypeClass,
  parameter?: ParameterTypeClass,
  rank?: ConversionRankFn,
): boolean {
  if (argType !== paramType) return false;
  if (rank?.ranksDeclaredParameterTypes) return rank(argType, paramType, argument, parameter) === 0;
  return !hasConcreteShape(argument);
}

function conversionSlotRank(
  rank: ConversionRankFn,
  argument: string,
  parameter: string,
  argumentClass?: ParameterTypeClass,
  parameterClass?: ParameterTypeClass,
): number | undefined {
  if (argument === parameter && !rank.ranksDeclaredParameterTypes) {
    if (!hasConcreteShape(argumentClass)) return 0;
    if (!hasConcreteShape(parameterClass)) return Number.NaN;
  }
  return rank(argument, parameter, argumentClass, parameterClass);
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
 */
function rankByConversion(
  candidates: readonly SymbolDefinition[],
  argTypes: readonly string[],
  rankFn: ConversionRankFn,
  argTypeClasses: readonly ParameterTypeClass[] | undefined,
): RankedCandidates {
  const viable: RankedOverload[] = [];
  for (const def of candidates) {
    const params = rankedParameterTypes(def, rankFn);
    if (!params) continue;
    const ranks = conversionRanks(def, params, argTypes, rankFn, argTypeClasses);
    if (ranks) viable.push({ def, params, ranks });
  }
  const winners = undominatedRankedOverloads(viable, rankFn, argTypeClasses);
  // Constraints can leave any of these winners as the sole candidate.
  // Eliminating rivals cannot prove that candidate's conversion.
  return {
    candidates: winners.map((winner) => winner.def),
    unresolved: new Set(
      winners
        .filter(
          ({ ranks }) =>
            ranks.some(Number.isNaN) ||
            (rankFn.unknownArgumentsAreOpaque && ranks.includes(undefined)),
        )
        .map((winner) => winner.def),
    ),
  };
}

function undominatedRankedOverloads(
  viable: readonly RankedOverload[],
  rankFn: ConversionRankFn,
  argTypeClasses?: readonly ParameterTypeClass[],
): readonly RankedOverload[] {
  if (viable.length <= 1) return viable;
  if (rankFn.compareConversionTargets || viable.some((v) => v.ranks.includes(undefined))) {
    const survivors = viable.filter(
      (b) => !viable.some((a) => a !== b && dominatesWithUnranked(a, b, rankFn)),
    );
    if (!rankFn.compareConversionTargets || survivors.length > 1) return survivors;
    // A pairwise preference need not be transitive. A cycle, or a sole
    // survivor tied with a defeated rival, cannot establish a unique winner.
    const [winner] = survivors;
    return winner && viable.every((b) => winner === b || dominatesWithUnranked(winner, b, rankFn))
      ? survivors
      : viable;
  }
  return compareFullyRankedOverloads(viable, rankFn, argTypeClasses);
}

function compareFullyRankedOverloads(
  viable: readonly RankedOverload[],
  rankFn: ConversionRankFn,
  argTypeClasses?: readonly ParameterTypeClass[],
): readonly RankedOverload[] {
  const best = bestOverload(viable, rankFn, argTypeClasses);
  if (best) return [best];
  const dominated = new Set<number>();
  for (let i = 0; i < viable.length; i++) {
    if (dominated.has(i)) continue;
    for (let j = i + 1; j < viable.length; j++) {
      if (dominated.has(j)) continue;
      const cmp = pairwiseCompare(viable[i], viable[j], rankFn, argTypeClasses);
      if (cmp < 0)
        dominated.add(j); // i dominates j
      else if (cmp > 0) dominated.add(i); // j dominates i
    }
  }
  return viable.filter((_, index) => !dominated.has(index));
}

/** The overload that is better than every other one. It replaces each overload it is
 * compared with, so two passes find it without comparing all pairs. */
function bestOverload(
  viable: readonly RankedOverload[],
  rankFn: ConversionRankFn,
  argTypeClasses?: readonly ParameterTypeClass[],
): RankedOverload | undefined {
  const isBetter = (a: RankedOverload, b: RankedOverload) =>
    pairwiseCompare(a, b, rankFn, argTypeClasses) < 0;
  const best = viable.reduce((winner, next) => (isBetter(next, winner) ? next : winner));
  return viable.every((other) => other === best || isBetter(best, other)) ? best : undefined;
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
    const param = parameterTypeAt(params, i);
    if (param === undefined) return undefined;
    // Providers with opaque unknowns take the excludeIncompatible path
    // before either spelling matches or conversion ranking. For other
    // providers a wildcard contributes the same cost to every candidate.
    if (arg === '') {
      ranks.push(0);
      continue;
    }
    const rank = conversionSlotRank(
      rankFn,
      arg,
      param,
      argClasses?.[i],
      parameterTypeClassAt(def.parameterTypeClasses, i),
    );
    if (rank === Infinity) return undefined;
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
  if (left === undefined || Number.isNaN(left) || Number.isNaN(right)) return undefined;
  if (right === undefined) return left === 0 ? -1 : undefined;
  if (left === 0 || right === 0) return left - right;
  if (!rankFn.compareConversionTargets) return left - right;
  const leftType = parameterTypeAt(a.params, i);
  const rightType = parameterTypeAt(b.params, i);
  if (leftType === undefined || rightType === undefined) return undefined;
  return rankFn.compareConversionTargets(leftType, rightType) ?? left - right;
}

function rankedParameterTypes(
  def: SymbolDefinition,
  rankFn?: ConversionRankFn,
): readonly string[] | undefined {
  if (rankFn?.ranksDeclaredParameterTypes === true) {
    return def.declaredParameterTypes ?? def.parameterTypes;
  }
  return def.parameterTypes;
}

function parameterTypeAt(params: readonly string[], argIndex: number): string | undefined {
  if (argIndex < params.length) return params[argIndex];
  const last = params.at(-1);
  return last === '...' ? last : undefined;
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
function pairwiseCompare(
  a: RankedOverload,
  b: RankedOverload,
  rank: ConversionRankFn,
  argumentsBySlot?: readonly ParameterTypeClass[],
): -1 | 0 | 1 {
  let aBetter = false;
  let bBetter = false;
  for (const [i, leftRank] of a.ranks.entries()) {
    const rightRank = b.ranks[i];
    if (leftRank === undefined || rightRank === undefined) return 0;
    const order =
      rank.compare?.(
        leftRank,
        rightRank,
        argumentsBySlot?.[i],
        parameterTypeClassAt(a.def.parameterTypeClasses, i),
        parameterTypeClassAt(b.def.parameterTypeClasses, i),
      ) ?? leftRank - rightRank;
    if (Number.isNaN(order)) return 0;
    if (order < 0) aBetter = true;
    else if (order > 0) bBetter = true;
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
    readonly unresolved?: boolean;
    readonly conversionRankFn?: ConversionRankFn;
    readonly argumentTypes?: readonly string[];
  },
): ResolutionSuppressionReason {
  if (ctx.unresolved) return 'overload-unknown';
  if (!candidates.length) return 'overload-inapplicable';
  const { conversionRankFn, argumentTypes } = ctx;
  if (
    conversionRankFn?.unknownArgumentsAreOpaque &&
    argumentTypes?.length &&
    hasDivergentUnknownSlot(candidates, argumentTypes, conversionRankFn)
  ) {
    return 'overload-unknown';
  }
  if (isOverloadAmbiguousAfterNormalization(candidates, arity)) {
    return 'overload-ambiguous-normalization';
  }
  return conversionRankFn && argumentTypes?.length ? 'conversion-rank-tied' : 'overload-ambiguous';
}
