import type { OverloadNarrowingHookCtx } from '../../scope-resolution/passes/overload-narrowing.js';
import { cppConstraintCompatibility } from './constraint-filter.js';
import { cppAliasedType, cppNamesClass, cppTemplateFacts } from './member-lookup.js';
import { CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES, cppConversionRank } from './conversion-rank.js';

/** Free, qualified and member calls use the same conversion ranking and constraint checks. */
export const CPP_NARROWING_HOOKS = {
  conversionRankFn: cppConversionRank,
  constraintCompatibility: (callsite, def, ctx) => {
    const expr = cppTemplateFacts(def)?.returnGuard;
    const guard = expr && { expr, isClass: cppNamesClass, aliasedType: cppAliasedType };
    return cppConstraintCompatibility(callsite, def, ctx, guard);
  },
  conversionOnlyArgTypePrefixes: CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES,
} as const satisfies OverloadNarrowingHookCtx;
