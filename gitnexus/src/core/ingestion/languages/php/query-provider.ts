import type { QueryLanguageHooks } from '../query-providers.js';

/**
 * A Blade view naming another view or a component class (`@extends`,
 * `@include`, `<x-…>`): rendering order, not module initialization.
 */
export const BLADE_VIEW_REFERENCE_REASON = 'blade-view-reference';

export const phpQueryHooks: QueryLanguageHooks = {
  nonInitializingImportReasons: [BLADE_VIEW_REFERENCE_REASON],
};
