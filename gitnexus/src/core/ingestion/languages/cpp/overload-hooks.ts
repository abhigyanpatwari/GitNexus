import type { OverloadNarrowingHookCtx } from '../../scope-resolution/passes/overload-narrowing.js';
import { cppConstraintCompatibility } from './constraint-filter.js';
import { CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES, cppConversionRank } from './conversion-rank.js';

/** Free, qualified and member calls use the same conversion ranking and constraint checks. */
export const CPP_NARROWING_HOOKS = {
  conversionRankFn: cppConversionRank,
  constraintCompatibility: cppConstraintCompatibility,
  conversionOnlyArgTypePrefixes: CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES,
} as const satisfies OverloadNarrowingHookCtx;
