/**
 * Strict positive-integer normalization for the `--embedding-dims` flag /
 * `GITNEXUS_EMBEDDING_DIMS` value.
 *
 * Single source of truth shared by two write paths:
 *   1. the `analyze` `preAction` hook (CLI path) — it must set the env var
 *      BEFORE `schema.ts` reads `GITNEXUS_EMBEDDING_DIMS` at module-load time
 *      (the static import chain `analyze.ts → run-analyze.ts → schema.ts`
 *      bakes `FLOAT[dims]` into the vector-table DDL), and
 *   2. `analyzeCommandImpl` (direct / programmatic-call path, which bypasses
 *      the commander hook).
 *
 * Only import dependency-free helpers here. `index.ts` imports this module
 * eagerly; loading `schema.ts` (e.g. through `analyze.ts`) or the logger and
 * i18n (through `cli-message.ts`) would defeat lazy CLI startup. Callers print
 * the error themselves (the hook to stderr, the impl via `cliError`).
 *
 * The dependency-free parser is shared with the schema and both model
 * providers so every consumer agrees on the same positive integer.
 */

import { parseEmbeddingDimensions } from '../lib/embedding-dimensions.js';

/** Shared error message so both call sites surface identical wording. */
export const EMBEDDING_DIMS_ERROR = '--embedding-dims must be a positive integer.';

/**
 * Returns the canonical positive-integer string (e.g. `"007"` → `"7"`), or
 * `null` when the input is not a strict positive integer.
 */
export const normalizeEmbeddingDims = (raw: string): string | null => {
  const dimensions = parseEmbeddingDimensions(raw);
  return dimensions === null ? null : String(dimensions);
};
