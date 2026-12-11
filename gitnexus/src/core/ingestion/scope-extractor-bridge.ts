/**
 * Bridge between a language provider's `emitScopeCaptures` hook and the
 * `ScopeExtractor` (RFC #909 Ring 2 PKG #920).
 *
 * Extracted into its own module so it can be imported by test code
 * without pulling in `parse-worker.ts` — which has a top-level
 * `parentPort!.on('message', ...)` call that assumes a worker-thread
 * context and throws on direct import.
 *
 * The bridge:
 *
 *   1. Short-circuits when the provider has NOT implemented
 *      `emitScopeCaptures`. Returns `undefined`; zero work done. This is
 *      the state of every language today — `ParsedFile` production stays
 *      dormant until a language migrates.
 *   2. Short-circuits empty / whitespace-only files. There is no scope
 *      content to extract, and some tree-sitter queries do not match an
 *      otherwise valid empty root node.
 *   3. Invokes the hook + feeds its output to `ScopeExtractor.extract`.
 *   4. **Swallows exceptions from either side.** A failure here returns
 *      `undefined` and emits a warning via `onWarn`; legacy parsing on
 *      the same file continues unaffected by the scope-extraction miss.
 *      Scope-based resolution is the new path under construction — it
 *      must not destabilize the legacy DAG.
 */

import type { ParsedFile } from 'gitnexus-shared';
import { extract as extractScope } from './scope-extractor.js';
import type { LanguageProvider } from './language-provider.js';
import type { NotebookLineSegment } from './ipynb-extractor.js';

import { logger } from '../logger.js';
/** Callback used to report scope-extraction warnings to the host (worker or direct). */
export type ScopeBridgeWarn = (message: string) => void;
export type ScopeCaptureSourceKind = 'full-file' | 'pre-extracted-script';

/**
 * Produce a `ParsedFile` for the given file, or `undefined` when the
 * provider hasn't migrated / the extractor throws. Never propagates
 * exceptions.
 */
export function extractParsedFile(
  provider: LanguageProvider,
  sourceText: string,
  filePath: string,
  onWarn?: ScopeBridgeWarn,
  cachedTree?: unknown,
  source:
    | ScopeCaptureSourceKind
    | {
        sourceKind?: ScopeCaptureSourceKind;
        parseContext?: string;
        originalText?: string;
      } = 'full-file',
  notebookSegments?: readonly NotebookLineSegment[],
  lineOffset?: number,
  scriptLanguage?: string,
  sourceLineMap?: readonly number[],
): ParsedFile | undefined {
  if (provider.emitScopeCaptures === undefined) return undefined;
  if (sourceText.trim().length === 0) return undefined;
  try {
    // A provider that rewrites source before parsing must see the same text
    // here that the parse worker fed tree-sitter, or the two halves of the
    // pipeline analyze different programs. Only the cache-miss path re-parses;
    // with a cached tree the emitter parses nothing, though it may still read
    // the text. The transform is length-preserving, so every offset still
    // indexes the original.
    const parseText =
      cachedTree === undefined
        ? (provider.preprocessSource?.(sourceText, filePath) ?? sourceText)
        : sourceText;
    // The emitter reads the text before the rewrite where the rewrite discards
    // something it needs. A caller that already rewrote it passes that text;
    // when nothing was rewritten here the emitter's text is already the original.
    const originalText =
      (typeof source === 'string' ? undefined : source.originalText) ??
      (parseText === sourceText ? undefined : sourceText);
    const captures = provider.emitScopeCaptures(parseText, filePath, cachedTree, {
      ...(typeof source === 'string'
        ? { sourceKind: source }
        : { ...source, sourceKind: source.sourceKind ?? 'full-file' }),
      ...(originalText !== undefined ? { originalText } : {}),
      ...(scriptLanguage !== undefined ? { scriptLanguage } : {}),
      ...(notebookSegments ? { notebookSegments } : {}),
      ...(lineOffset !== undefined ? { lineOffset } : {}),
      ...(sourceLineMap !== undefined ? { sourceLineMap } : {}),
    });
    return extractScope(captures, filePath, provider);
  } catch (err) {
    // Callers drain the capture side channel only for a produced ParsedFile,
    // so discard whatever the capture pass recorded before the failure.
    try {
      provider.collectCaptureSideChannel?.(filePath);
    } catch {
      // The extraction failure below is the one to report.
    }
    const message = `scope extraction failed for ${filePath}: ${
      err instanceof Error ? err.message : String(err)
    }`;
    if (onWarn !== undefined) {
      try {
        onWarn(message);
      } catch (warnErr) {
        logger.warn(
          `scope extraction warning callback failed for ${filePath}: ${
            warnErr instanceof Error ? warnErr.message : String(warnErr)
          }`,
        );
      }
    }
    logger.warn(message);
    return undefined;
  }
}
