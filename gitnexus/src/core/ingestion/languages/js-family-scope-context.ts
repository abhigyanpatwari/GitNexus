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

import type { ParsedFile, ParsedImport } from 'gitnexus-shared';
import { getLanguageFromFilename, SupportedLanguages } from 'gitnexus-shared';
import { extractParsedFile } from '../scope-extractor-bridge.js';
import type { LanguageProvider } from '../language-provider.js';
import type { ScopeResolver } from '../scope-resolution/contract/scope-resolver.js';

export interface JsFamilyScopeContextOptions {
  /** The resolver used by the current language pass. */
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
  /** Visit project roots first, promoting dependencies as they are discovered. */
  readonly project?: {
    readonly queue: string[];
    readonly deferred: Set<string>;
    follow(from: string, target: string): void;
  };
}

/**
 * Enqueue every sibling-language file reachable from one parsed file's
 * imports. A target is queued only when it is scanned, belongs to the
 * sibling language, and has not been visited yet. Kept separate from
 * `collectJsFamilyScopeContextPaths` so the closure traversal stays
 * under the cognitive-complexity limit (S3776).
 */
function enqueueSiblingTargets(
  parsed: ParsedFile,
  current: string,
  resolveTargets: (
    parsedImport: ParsedImport,
    fromFile: string,
    owner: ParsedFile,
  ) => readonly string[],
  allScannedPaths: ReadonlySet<string>,
  siblingLanguage: SupportedLanguages.TypeScript | SupportedLanguages.JavaScript,
  visited: Set<string>,
  queue: string[],
): void {
  for (const parsedImport of parsed.parsedImports) {
    if (!parsedImport.targetRaw?.trim()) continue;
    for (const targetPath of resolveTargets(parsedImport, current, parsed)) {
      if (!allScannedPaths.has(targetPath)) continue;
      if (getLanguageFromFilename(targetPath) !== siblingLanguage) continue;
      if (visited.has(targetPath)) continue;
      visited.add(targetPath);
      queue.push(targetPath);
    }
  }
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
    project,
  } = options;
  const resolveTargets = (
    parsedImport: ParsedImport,
    fromFile: string,
    owner: ParsedFile,
  ): readonly string[] => {
    const resolved = resolveImportTarget(
      parsedImport.targetRaw,
      fromFile,
      allScannedPaths,
      resolutionConfig,
      {
        parsedFiles: [owner],
        parsedImport,
      },
    );
    if (resolved === null) return [];
    if (typeof resolved !== 'string') return resolved;
    if (project && allScannedPaths.has(resolved)) project.follow(fromFile, resolved);
    return [resolved];
  };

  const getParsed = (filePath: string): ParsedFile | undefined => {
    const cached = preExtractedByPath.get(filePath);
    if (cached !== undefined) return cached;
    const source = entryFileContents.get(filePath);
    if (source === undefined) return undefined;
    // Extract with the file's own language's provider: a sibling file
    // (e.g. a JS barrel reached from the TS pass) must not be parsed
    // with the pass's provider.
    const fileProvider =
      getLanguageFromFilename(filePath) === siblingLanguage ? siblingProvider : provider;
    return extractParsedFile(fileProvider, source, filePath);
  };

  const visited = new Set<string>(primaryFilePaths);
  const queue = project?.queue ?? [...primaryFilePaths];
  const deferred = project?.deferred;
  // Follow selected roots and their dependencies before resolving unrelated
  // files as standalone scripts. Every file is still visited exactly once.
  for (let i = 0; i < queue.length || deferred?.size; i++) {
    if (i === queue.length && deferred) {
      for (const file of deferred) queue.push(file);
      deferred.clear();
    }
    const current = queue[i];
    const parsed = getParsed(current);
    if (parsed === undefined) continue;
    enqueueSiblingTargets(
      parsed,
      current,
      resolveTargets,
      allScannedPaths,
      siblingLanguage,
      visited,
      queue,
    );
  }

  return visited;
}
