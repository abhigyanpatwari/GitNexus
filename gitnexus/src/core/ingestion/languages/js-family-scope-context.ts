/**
 * Shared import-closure expansion for the TypeScript/JavaScript family.
 *
 * TypeScript and JavaScript are one language family in practice: mixed
 * codebases (`allowJs` projects, gradual JS → TS migrations, TS apps
 * consuming untyped JS utilities) import across the `.ts` / `.js`
 * boundary constantly. But the scope-resolution phase partitions scanned
 * files by language, so a TypeScript pass only sees `.ts`/`.tsx` files
 * and a JavaScript pass only sees `.js`/`.jsx` files — a cross-language
 * import can never resolve, and no IMPORTS or CALLS edge is emitted
 * (#4252).
 *
 * Both providers fix this with the same `collectScopeContextPaths` hook
 * (the pattern Vue already uses for its `.vue` → TS/JS closure): trace
 * the import closure from the primary files and pull in files of the
 * sibling language. The pass then resolves cross-language imports
 * against the full family, and the graph's id-based `addRelationship`
 * dedup keeps the sibling pass from double-emitting the same edges.
 *
 * Shared code must not name languages (AGENTS.md), so the sibling
 * language is a parameter — each provider passes its own sibling.
 */

import type { ParsedFile } from 'gitnexus-shared';
import { getLanguageFromFilename, SupportedLanguages } from 'gitnexus-shared';
import { extractParsedFile } from '../scope-extractor-bridge.js';
import type { LanguageProvider } from '../language-provider.js';
import type { ScopeResolver } from '../scope-resolution/contract/scope-resolver.js';

export interface JsFamilyScopeContextOptions {
  /** The provider's own `resolveImportTarget` (memoized per pass). */
  readonly resolveImportTarget: ScopeResolver['resolveImportTarget'];
  /** The pass's own language provider, for fallback extraction of primary-language files. */
  readonly provider: LanguageProvider;
  /**
   * The sibling language's provider, for fallback extraction of sibling
   * files. A queued barrel must be extracted with its own language's
   * provider: the pass's provider parses the primary language, and
   * extracting a sibling file with it misparses typed syntax (or fails
   * outright), so the barrel's re-export targets never surface (#4252).
   */
  readonly siblingProvider: LanguageProvider;
  /** The sibling language to pull in (TypeScript pulls JavaScript and vice versa). */
  readonly siblingLanguage: SupportedLanguages.TypeScript | SupportedLanguages.JavaScript;
  readonly primaryFilePaths: readonly string[];
  readonly preExtractedByPath: ReadonlyMap<string, ParsedFile>;
  readonly entryFileContents: ReadonlyMap<string, string>;
  readonly allScannedPaths: ReadonlySet<string>;
  readonly resolutionConfig: unknown;
}

/**
 * Transitive import closure from `primaryFilePaths`, adding every
 * reachable file whose language is `siblingLanguage`. Files of any
 * other language are never added (their own pass owns them), and files
 * already visited — including all primaries — are skipped.
 */
export function collectJsFamilyScopeContextPaths(
  options: JsFamilyScopeContextOptions,
): Set<string> {
  const {
    resolveImportTarget,
    provider,
    siblingProvider,
    siblingLanguage,
    primaryFilePaths,
    preExtractedByPath,
    entryFileContents,
    allScannedPaths,
    resolutionConfig,
  } = options;

  const resolveTargets = (targetRaw: string, fromFile: string): readonly string[] => {
    const resolved = resolveImportTarget(targetRaw, fromFile, allScannedPaths, resolutionConfig);
    if (resolved === null) return [];
    if (typeof resolved === 'string') return [resolved];
    return resolved;
  };

  const fallbackParsed = new Map<string, ParsedFile>();
  const getParsed = (filePath: string): ParsedFile | undefined => {
    const cached = preExtractedByPath.get(filePath) ?? fallbackParsed.get(filePath);
    if (cached !== undefined) return cached;
    const source = entryFileContents.get(filePath);
    if (source === undefined) return undefined;
    // Extract with the file's own language's provider: a sibling file
    // (e.g. a JS barrel reached from the TS pass) must not be parsed
    // with the pass's provider.
    const fileProvider =
      getLanguageFromFilename(filePath) === siblingLanguage ? siblingProvider : provider;
    const parsed = extractParsedFile(fileProvider, source, filePath);
    if (parsed !== undefined) fallbackParsed.set(filePath, parsed);
    return parsed;
  };

  const visited = new Set<string>(primaryFilePaths);
  const queue = [...primaryFilePaths];
  // Index traversal instead of shift(): the queue only grows, so the head
  // index converges once every reachable file has been visited.
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    if (current === undefined) continue;
    const parsed = getParsed(current);
    if (parsed === undefined) continue;

    for (const parsedImport of parsed.parsedImports) {
      if (parsedImport.targetRaw.trim().length === 0) continue;
      for (const targetPath of resolveTargets(parsedImport.targetRaw, current)) {
        if (!allScannedPaths.has(targetPath)) continue;
        if (getLanguageFromFilename(targetPath) !== siblingLanguage) continue;
        if (visited.has(targetPath)) continue;
        visited.add(targetPath);
        queue.push(targetPath);
      }
    }
  }

  return visited;
}
