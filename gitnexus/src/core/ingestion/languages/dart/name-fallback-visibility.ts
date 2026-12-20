import type { ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { dartCandidateIsExportOnly, inSameDartLibrary } from './library-exports.js';

interface DartNameFallbackContext {
  readonly callerParsed: ParsedFile;
  readonly candidate: SymbolDefinition;
  readonly parsedFileOf?: (filePath: string) => ParsedFile | undefined;
  readonly site?: { readonly inScope?: ScopeId; readonly name?: string };
}

interface DartLocalCallables {
  /** The Function or Block scope that binds each local callable, by def id. */
  readonly owners: ReadonlyMap<string, ScopeId>;
  readonly parents: ReadonlyMap<ScopeId, ScopeId | null>;
}

/** Carried on the ParsedFile, not keyed by its identity: disk scope mode
 *  replaces every file by a `{ ...file, scopes: [] }` copy before the name
 *  fallback runs, and a spread keeps a symbol-keyed property. */
const LOCAL_CALLABLES: unique symbol = Symbol('dartLocalCallables');
type WithLocalCallables = ParsedFile & { readonly [LOCAL_CALLABLES]?: DartLocalCallables };

/** Files that never went through `recordDartLocalCallables` (direct callers of
 *  the predicate) still have their scopes; index those once per file. */
const residentLocalCallables = new WeakMap<ParsedFile, DartLocalCallables>();

function buildDartLocalCallables(parsed: ParsedFile): DartLocalCallables {
  const owners = new Map<string, ScopeId>();
  const parents = new Map<ScopeId, ScopeId | null>();
  for (const scope of parsed.scopes) {
    parents.set(scope.id, scope.parent);
    if (scope.kind !== 'Function' && scope.kind !== 'Block') continue;
    for (const bindings of scope.bindings.values()) {
      for (const binding of bindings) {
        if (binding.origin === 'local' && binding.def.type === 'Function') {
          owners.set(binding.def.nodeId, scope.id);
        }
      }
    }
  }
  return { owners, parents };
}

/**
 * Index each file's local callables while its scopes are still resident, and
 * carry the index on the file. Runs in the workspace-reference hook, before
 * scope sealing can strip `scopes` from the files the fallback later sees.
 *
 * A file that declares no local callable is left as it is: the lazy index of
 * such a file answers the same (no owner) with or without its scopes.
 */
export function recordDartLocalCallables(files: ParsedFile[]): void {
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (file === undefined) continue;
    const index = buildDartLocalCallables(file);
    if (index.owners.size === 0) continue;
    const withFacts: WithLocalCallables = { ...file, [LOCAL_CALLABLES]: index };
    files[i] = withFacts;
  }
}

function dartLocalCallables(parsed: ParsedFile): DartLocalCallables {
  const recorded = (parsed as WithLocalCallables)[LOCAL_CALLABLES];
  if (recorded !== undefined) return recorded;
  let index = residentLocalCallables.get(parsed);
  if (index === undefined) {
    index = buildDartLocalCallables(parsed);
    residentLocalCallables.set(parsed, index);
  }
  return index;
}

/**
 * Is the candidate a LOCAL callable — a local function, or a closure bound to a
 * local variable — that the call site cannot see?
 *
 * Such a name is bound in the body or block that declares it and is visible
 * nowhere else: not in another function of the same file, and never in another
 * file. The name-guess tier consults no scope chain, so without this a bare
 * `helper()` whose own declaration was not found (an SDK or package function,
 * an inherited member of an unindexed class) took an edge to whichever
 * function in the workspace happens to declare a local `helper`. A site inside
 * the declaring scope keeps its candidate; a site whose scope is unknown is
 * undecidable and allowed.
 */
function isOutOfScopeLocalCallable(ctx: DartNameFallbackContext): boolean {
  const { callerParsed, candidate } = ctx;
  const sameFile = candidate.filePath === callerParsed.filePath;
  const candidateParsed = sameFile ? callerParsed : ctx.parsedFileOf?.(candidate.filePath);
  if (candidateParsed === undefined) return false;
  const index = dartLocalCallables(candidateParsed);
  const owner = index.owners.get(candidate.nodeId);
  if (owner === undefined) return false;
  if (!sameFile) return true;
  const from = ctx.site?.inScope;
  if (from === undefined) return false;
  for (
    let scope: ScopeId | null | undefined = from;
    scope != null;
    scope = index.parents.get(scope)
  ) {
    if (scope === owner) return false;
  }
  return true;
}

export function dartIsGlobalNameFallbackPlausible(ctx: DartNameFallbackContext): boolean {
  // Explicit imports and verified parts bind lexically. A class named List
  // in an unrelated library cannot displace the implicit dart:core type.
  if (ctx.site?.name === 'List' && ctx.candidate.type === 'Class') {
    return inSameDartLibrary(ctx.callerParsed, ctx.candidate.filePath);
  }
  // Keep the labelled fallback for generated code (including private helpers)
  // when only part of a library is available to the scan.
  return (
    !dartCandidateIsExportOnly(ctx.callerParsed, ctx.candidate) && !isOutOfScopeLocalCallable(ctx)
  );
}
