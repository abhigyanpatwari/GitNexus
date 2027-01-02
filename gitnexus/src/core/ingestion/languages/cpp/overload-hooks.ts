import type { OverloadNarrowingHookCtx } from '../../scope-resolution/passes/overload-narrowing.js';
import { cppConstraintCompatibility } from './constraint-filter.js';
import { cppTemplateFacts } from './member-lookup.js';
import { CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES, cppConversionRank } from './conversion-rank.js';
import { cppConstraintSite, cppKnownType } from './workspace-types.js';

/** Free, qualified and member calls use the same conversion ranking and constraint checks. */
export const CPP_NARROWING_HOOKS = {
  conversionRankFn: cppConversionRank,
  constraintCompatibility: (callsite, def, ctx) => {
    const site = cppConstraintSite(callsite, ctx);
    return cppConstraintCompatibility(
      callsite,
      def,
      ctx,
      (shape, argument) => cppKnownType(shape, site, argument),
      cppTemplateFacts(def)?.returnGuard,
    );
  },
  conversionOnlyArgTypePrefixes: CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES,
} as const satisfies OverloadNarrowingHookCtx;
