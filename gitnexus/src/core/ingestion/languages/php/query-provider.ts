import type { QueryLanguageHooks } from '../query-providers.js';

/**
 * A Blade view naming another view or a component class (`@extends`,
 * `@include`, `<x-…>`): rendering order, not module initialization.
 */
export const BLADE_VIEW_REFERENCE_REASON = 'blade-view-reference';
/**
 * PHP code rendering a Blade view (`view('posts.show')`, `Route::view(...)`),
 * sourced at the rendering callable (or the file, outside any callable):
 * rendering, not module initialization.
 */
export const BLADE_VIEW_RENDER_REASON = 'blade-view-render';

export const phpQueryHooks: QueryLanguageHooks = {
  nonInitializingImportReasons: [BLADE_VIEW_REFERENCE_REASON, BLADE_VIEW_RENDER_REASON],
};
